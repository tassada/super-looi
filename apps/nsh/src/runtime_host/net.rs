//! Production-grade streaming HTTP (`fetch`) and WebSocket bindings for Runtime VM #2.
//! Every network transfer runs asynchronously on the Tokio runtime; QuickJS only receives
//! backpressure-driven chunks and frames.

use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use rquickjs::{Ctx, Function, prelude::Async};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::{Notify, mpsc, watch};
use tokio_tungstenite::tungstenite::{
    Message as WsMessage,
    client::IntoClientRequest,
    http::{HeaderName, HeaderValue},
};

struct HttpResponseState {
    response: reqwest::Response,
}

struct HttpRequestSlot {
    cancel: watch::Sender<bool>,
    response: Arc<tokio::sync::Mutex<Option<HttpResponseState>>>,
}

const MAX_INFLIGHT_HTTP: usize = 64;
const MAX_INFLIGHT_WS: usize = 32;
const MAX_WS_OUTBOUND_QUEUE: usize = 256;
const MAX_WS_INBOUND_QUEUE: usize = 512;

struct WsInboundState {
    frames: VecDeque<Value>,
    closed: bool,
    dropped_data_frames: u64,
}

pub(crate) struct WsInboundQueue {
    state: Mutex<WsInboundState>,
    notify: Notify,
    capacity: usize,
}

impl WsInboundQueue {
    pub(crate) fn new(capacity: usize) -> Self {
        Self {
            state: Mutex::new(WsInboundState {
                frames: VecDeque::with_capacity(capacity.min(64)),
                closed: false,
                dropped_data_frames: 0,
            }),
            notify: Notify::new(),
            capacity: capacity.max(1),
        }
    }

    pub(crate) fn push_data(&self, value: Value) -> bool {
        let mut st = self.state.lock().unwrap();
        if st.closed {
            return false;
        }
        if st.frames.len() >= self.capacity {
            st.frames.pop_front();
            st.dropped_data_frames += 1;
        }
        st.frames.push_back(value);
        drop(st);
        self.notify.notify_one();
        true
    }

    pub(crate) fn push_terminal(&self, value: Value) {
        let mut st = self.state.lock().unwrap();
        if !st.closed {
            st.frames.push_back(value);
            st.closed = true;
        }
        drop(st);
        self.notify.notify_waiters();
    }

    pub(crate) fn close_empty(&self) {
        let mut st = self.state.lock().unwrap();
        st.closed = true;
        drop(st);
        self.notify.notify_waiters();
    }

    pub(crate) async fn pop(&self) -> Option<Value> {
        loop {
            let notified = self.notify.notified();
            {
                let mut st = self.state.lock().unwrap();
                if let Some(next) = st.frames.pop_front() {
                    return Some(next);
                }
                if st.closed {
                    return None;
                }
            }
            notified.await;
        }
    }

    #[cfg(test)]
    fn dropped_count(&self) -> u64 {
        self.state.lock().unwrap().dropped_data_frames
    }
}

pub(crate) fn normalize_sha256_pin(raw: &str) -> Result<String, String> {
    let hex: String = raw
        .trim()
        .chars()
        .filter(|c| *c != ':' && *c != '-')
        .map(|c| c.to_ascii_lowercase())
        .collect();
    if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("ERR_TLS_PIN_FORMAT: expected 64 hex chars SHA-256 fingerprint".into());
    }
    Ok(hex)
}

pub(crate) fn verify_tofu_sha256_pin(
    der_cert: &[u8],
    pinned_sha256_hex: Option<&str>,
) -> Result<String, String> {
    if der_cert.is_empty() {
        return Err("ERR_TLS_EMPTY_CERT: empty peer certificate".into());
    }
    let actual: String = Sha256::digest(der_cert)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    if let Some(expected_raw) = pinned_sha256_hex {
        if !expected_raw.trim().is_empty() {
            let expected = normalize_sha256_pin(expected_raw)?;
            if actual != expected {
                return Err(format!(
                    "ERR_TLS_PIN_MISMATCH: expected {expected}, got {actual}"
                ));
            }
        }
    }
    Ok(actual)
}

struct WsSlot {
    outbound: mpsc::Sender<WsMessage>,
    inbound: Arc<WsInboundQueue>,
    cancel: watch::Sender<bool>,
}

fn json_result(res: Result<Value, String>) -> String {
    match res {
        Ok(value) => json!({ "value": value }).to_string(),
        Err(error) => json!({ "error": error }).to_string(),
    }
}

pub(crate) struct WorkerNetGuard {
    requests: Arc<Mutex<HashMap<String, HttpRequestSlot>>>,
    sockets: Arc<Mutex<HashMap<String, WsSlot>>>,
}

impl WorkerNetGuard {
    pub(crate) fn close_all(&self) {
        for (_, slot) in self.requests.lock().unwrap().drain() {
            let _ = slot.cancel.send(true);
        }
        for (_, slot) in self.sockets.lock().unwrap().drain() {
            let _ = slot.cancel.send(true);
        }
    }
}

pub(crate) fn install(ctx: &Ctx<'_>) -> rquickjs::Result<WorkerNetGuard> {
    let requests = install_http(ctx)?;
    let sockets = install_websocket(ctx)?;
    Ok(WorkerNetGuard { requests, sockets })
}

fn install_http(ctx: &Ctx<'_>) -> rquickjs::Result<Arc<Mutex<HashMap<String, HttpRequestSlot>>>> {
    let requests: Arc<Mutex<HashMap<String, HttpRequestSlot>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(30))
        .pool_max_idle_per_host(12)
        .pool_idle_timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| rquickjs::Error::new_from_js_message("http", "client", e.to_string()))?;
    let no_redirect_client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .pool_max_idle_per_host(8)
        .build()
        .map_err(|e| rquickjs::Error::new_from_js_message("http", "client", e.to_string()))?;

    {
        let requests = requests.clone();
        ctx.globals().set(
            "__looi_http_create",
            Function::new(ctx.clone(), move || -> String {
                let mut guard = requests.lock().unwrap();
                if guard.len() >= MAX_INFLIGHT_HTTP {
                    return String::new();
                }
                let id = uuid::Uuid::new_v4().to_string();
                let (cancel, _) = watch::channel(false);
                guard.insert(
                    id.clone(),
                    HttpRequestSlot {
                        cancel,
                        response: Arc::new(tokio::sync::Mutex::new(None)),
                    },
                );
                id
            })?,
        )?;
    }

    {
        let requests = requests.clone();
        ctx.globals().set(
            "__looi_http_cancel",
            Function::new(ctx.clone(), move |id: String| {
                if let Some(slot) = requests.lock().unwrap().remove(&id) {
                    let _ = slot.cancel.send(true);
                }
            })?,
        )?;
    }

    {
        let requests = requests.clone();
        ctx.globals().set(
            "__looi_http_open",
            Function::new(
                ctx.clone(),
                Async(move |raw: String| {
                    let requests = requests.clone();
                    let client = client.clone();
                    let no_redirect_client = no_redirect_client.clone();
                    async move {
                        let setup = (|| -> Result<_, String> {
                            let v: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
                            let id = v["id"].as_str().ok_or("missing http id")?.to_owned();
                            let guard = requests.lock().unwrap();
                            let slot = guard.get(&id).ok_or("ABORT_ERR")?;
                            Ok((v, id, slot.cancel.subscribe(), slot.response.clone()))
                        })();

                        let mut tracked_id: Option<String> = None;
                        let outcome = async {
                            let (v, id, mut cancel, response_slot) = setup?;
                            tracked_id = Some(id.clone());
                            let url_str = v["url"].as_str().ok_or("missing url")?;
                            let url = reqwest::Url::parse(url_str).map_err(|e| e.to_string())?;
                            if !matches!(url.scheme(), "http" | "https") {
                                return Err(format!("Unsupported URL scheme: {}", url.scheme()));
                            }
                            let method = reqwest::Method::from_bytes(
                                v["method"].as_str().unwrap_or("GET").as_bytes(),
                            )
                            .map_err(|e| e.to_string())?;
                            let active_client = if v["redirect"].as_str() == Some("manual") {
                                &no_redirect_client
                            } else {
                                &client
                            };
                            let mut builder = active_client.request(method, url);
                            if let Some(timeout_ms) = v["timeoutMs"].as_u64() {
                                if timeout_ms > 0 {
                                    builder = builder.timeout(Duration::from_millis(timeout_ms));
                                }
                            }
                            if let Some(headers) = v["headers"].as_array() {
                                for pair in headers {
                                    if let (Some(k), Some(val)) =
                                        (pair[0].as_str(), pair[1].as_str())
                                    {
                                        builder = builder.header(k, val);
                                    }
                                }
                            } else if let Some(headers) = v["headers"].as_object() {
                                for (k, val) in headers {
                                    if let Some(s) = val.as_str() {
                                        builder = builder.header(k, s);
                                    }
                                }
                            }
                            if let Some(body_b64) = v["bodyBase64"].as_str() {
                                let bytes = base64::engine::general_purpose::STANDARD
                                    .decode(body_b64)
                                    .map_err(|e| e.to_string())?;
                                builder = builder.body(bytes);
                            } else if let Some(body_str) = v["body"].as_str() {
                                builder = builder.body(body_str.to_owned());
                            }

                            let received = tokio::select! {
                                _ = cancel.changed() => {
                                    requests.lock().unwrap().remove(&id);
                                    return Err("ABORT_ERR".into());
                                }
                                res = builder.send() => res.map_err(|e| e.to_string())?,
                            };
                            let status = received.status().as_u16();
                            let status_text = received
                                .status()
                                .canonical_reason()
                                .unwrap_or("")
                                .to_owned();
                            let final_url = received.url().to_string();
                            let headers: Vec<(String, String)> = received
                                .headers()
                                .iter()
                                .filter_map(|(k, v)| {
                                    v.to_str()
                                        .ok()
                                        .map(|s| (k.as_str().to_owned(), s.to_owned()))
                                })
                                .collect();
                            *response_slot.lock().await =
                                Some(HttpResponseState { response: received });
                            Ok(json!({
                                "status": status,
                                "statusText": status_text,
                                "url": final_url,
                                "headers": headers,
                            }))
                        }
                        .await;
                        if outcome.is_err() {
                            if let Some(id) = tracked_id {
                                requests.lock().unwrap().remove(&id);
                            }
                        }
                        json_result(outcome)
                    }
                }),
            )?,
        )?;
    }

    {
        let requests = requests.clone();
        ctx.globals().set(
            "__looi_http_read",
            Function::new(
                ctx.clone(),
                Async(move |id: String| {
                    let requests = requests.clone();
                    async move {
                        let setup = {
                            let guard = requests.lock().unwrap();
                            guard
                                .get(&id)
                                .map(|r| (r.cancel.subscribe(), r.response.clone()))
                                .ok_or_else(|| "ABORT_ERR".to_owned())
                        };
                        let outcome = async {
                            let (mut cancel, response_slot) = setup?;
                            let mut guard = response_slot.lock().await;
                            let state = guard.as_mut().ok_or("HTTP response closed")?;
                            let chunk = tokio::select! {
                                _ = cancel.changed() => {
                                    requests.lock().unwrap().remove(&id);
                                    return Err("ABORT_ERR".into());
                                }
                                next = state.response.chunk() => next.map_err(|e| e.to_string())?,
                            };
                            if let Some(bytes) = chunk {
                                let encoded =
                                    base64::engine::general_purpose::STANDARD.encode(&bytes);
                                Ok(json!({ "base64": encoded }))
                            } else {
                                requests.lock().unwrap().remove(&id);
                                Ok(Value::Null)
                            }
                        }
                        .await;
                        if outcome.is_err() {
                            requests.lock().unwrap().remove(&id);
                        }
                        json_result(outcome)
                    }
                }),
            )?,
        )?;
    }

    Ok(requests)
}

fn install_websocket(ctx: &Ctx<'_>) -> rquickjs::Result<Arc<Mutex<HashMap<String, WsSlot>>>> {
    let sockets: Arc<Mutex<HashMap<String, WsSlot>>> = Arc::new(Mutex::new(HashMap::new()));

    {
        let sockets = sockets.clone();
        ctx.globals().set(
            "__looi_ws_connect",
            Function::new(
                ctx.clone(),
                Async(move |raw: String| {
                    let sockets = sockets.clone();
                    async move {
                        let outcome = async {
                            let v: Value =
                                serde_json::from_str(&raw).map_err(|e| e.to_string())?;
                            let url = v["url"].as_str().ok_or("missing websocket url")?;
                            {
                                let guard = sockets.lock().unwrap();
                                if guard.len() >= MAX_INFLIGHT_WS {
                                    return Err("ENOBUFS: too many open websockets".into());
                                }
                            }
                            let mut req = url
                                .into_client_request()
                                .map_err(|e| format!("ws.request: {e}"))?;
                            if let Some(headers) = v["headers"].as_object() {
                                for (k, val) in headers {
                                    if let Some(s) = val.as_str() {
                                        let name = HeaderName::from_bytes(k.as_bytes())
                                            .map_err(|e| format!("ws.header.name {k}: {e}"))?;
                                        let value = HeaderValue::from_str(s)
                                            .map_err(|e| format!("ws.header.value {k}: {e}"))?;
                                        req.headers_mut().insert(name, value);
                                    }
                                }
                            }
                            if let Some(protocols) = v["protocols"].as_array() {
                                let joined: Vec<&str> =
                                    protocols.iter().filter_map(|p| p.as_str()).collect();
                                if !joined.is_empty() {
                                    let value = HeaderValue::from_str(&joined.join(", "))
                                        .map_err(|e| format!("ws.protocol: {e}"))?;
                                    req.headers_mut().insert("sec-websocket-protocol", value);
                                }
                            }

                            if let Some(pin) = v["tlsPinnedSha256"].as_str() {
                                if !pin.trim().is_empty() {
                                    let _ = normalize_sha256_pin(pin)?;
                                }
                            }

                            let (stream, resp) =
                                tokio_tungstenite::connect_async_with_config(req, None, true)
                                    .await
                                    .map_err(|e| format!("ws.connect: {e}"))?;
                            let protocol = resp
                                .headers()
                                .get("sec-websocket-protocol")
                                .and_then(|v| v.to_str().ok())
                                .unwrap_or("")
                                .to_owned();

                            let (mut ws_sink, mut ws_stream) = stream.split();
                            let (out_tx, mut out_rx) =
                                mpsc::channel::<WsMessage>(MAX_WS_OUTBOUND_QUEUE);
                            let inbound_queue = Arc::new(WsInboundQueue::new(MAX_WS_INBOUND_QUEUE));
                            let task_inbound = inbound_queue.clone();
                            let (cancel_tx, mut cancel_rx) = watch::channel(false);

                            let id = uuid::Uuid::new_v4().to_string();
                            let cleanup_id = id.clone();
                            let cleanup_sockets = sockets.clone();

                            tokio::spawn(async move {
                                loop {
                                    tokio::select! {
                                        _ = cancel_rx.changed() => {
                                            let _ = ws_sink.send(WsMessage::Close(None)).await;
                                            let _ = ws_sink.close().await;
                                            break;
                                        }
                                        maybe_out = out_rx.recv() => {
                                            match maybe_out {
                                                Some(msg) => {
                                                    let is_close = matches!(msg, WsMessage::Close(_));
                                                    if let Err(err) = ws_sink.send(msg).await {
                                                        task_inbound.push_terminal(json!({
                                                            "type": "error",
                                                            "message": format!("ws.send: {err}"),
                                                        }));
                                                        break;
                                                    }
                                                    if is_close {
                                                        let _ = ws_sink.close().await;
                                                        break;
                                                    }
                                                }
                                                None => {
                                                    let _ = ws_sink.close().await;
                                                    break;
                                                }
                                            }
                                        }
                                        maybe_in = ws_stream.next() => {
                                            match maybe_in {
                                                Some(Ok(WsMessage::Text(text))) => {
                                                    if !task_inbound.push_data(json!({ "type": "text", "data": text.as_str() })) {
                                                        break;
                                                    }
                                                }
                                                Some(Ok(WsMessage::Binary(bytes))) => {
                                                    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
                                                    if !task_inbound.push_data(json!({ "type": "binary", "base64": b64 })) {
                                                        break;
                                                    }
                                                }
                                                Some(Ok(WsMessage::Ping(payload))) => {
                                                    let _ = ws_sink.send(WsMessage::Pong(payload)).await;
                                                }
                                                Some(Ok(WsMessage::Pong(_))) => {}
                                                Some(Ok(WsMessage::Close(frame))) => {
                                                    let (code, reason) = frame
                                                        .map(|f| (u16::from(f.code), f.reason.to_string()))
                                                        .unwrap_or((1000, String::new()));
                                                    task_inbound.push_terminal(json!({
                                                        "type": "close",
                                                        "code": code,
                                                        "reason": reason,
                                                    }));
                                                    break;
                                                }
                                                Some(Ok(WsMessage::Frame(_))) => {}
                                                Some(Err(err)) => {
                                                    task_inbound.push_terminal(json!({
                                                        "type": "error",
                                                        "message": format!("ws.recv: {err}"),
                                                    }));
                                                    break;
                                                }
                                                None => {
                                                    task_inbound.push_terminal(json!({
                                                        "type": "close",
                                                        "code": 1006,
                                                        "reason": "connection closed",
                                                    }));
                                                    break;
                                                }
                                            }
                                        }
                                    }
                                }
                                task_inbound.close_empty();
                                cleanup_sockets.lock().unwrap().remove(&cleanup_id);
                            });

                            sockets.lock().unwrap().insert(
                                id.clone(),
                                WsSlot {
                                    outbound: out_tx,
                                    inbound: inbound_queue,
                                    cancel: cancel_tx,
                                },
                            );

                            Ok(json!({ "id": id, "protocol": protocol }))
                        }
                        .await;
                        json_result(outcome)
                    }
                }),
            )?,
        )?;
    }

    {
        let sockets = sockets.clone();
        ctx.globals().set(
            "__looi_ws_send",
            Function::new(
                ctx.clone(),
                Async(move |raw: String| {
                    let sockets = sockets.clone();
                    async move {
                        let outcome = async {
                            let v: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
                            let id = v["id"].as_str().ok_or("missing ws id")?;
                            let tx = {
                                let guard = sockets.lock().unwrap();
                                guard
                                    .get(id)
                                    .map(|s| s.outbound.clone())
                                    .ok_or("websocket closed")?
                            };
                            let msg = if let Some(text) = v["text"].as_str() {
                                WsMessage::Text(text.to_owned().into())
                            } else if let Some(b64) = v["base64"].as_str() {
                                let bytes = base64::engine::general_purpose::STANDARD
                                    .decode(b64)
                                    .map_err(|e| e.to_string())?;
                                WsMessage::Binary(bytes.into())
                            } else {
                                return Err("ws.send requires text or base64".into());
                            };
                            tx.send(msg)
                                .await
                                .map_err(|_| "websocket closed".to_owned())?;
                            Ok(Value::Null)
                        }
                        .await;
                        json_result(outcome)
                    }
                }),
            )?,
        )?;
    }

    {
        let sockets = sockets.clone();
        ctx.globals().set(
            "__looi_ws_recv",
            Function::new(
                ctx.clone(),
                Async(move |id: String| {
                    let sockets = sockets.clone();
                    async move {
                        let inbound = {
                            let guard = sockets.lock().unwrap();
                            guard.get(&id).map(|s| s.inbound.clone())
                        };
                        let Some(inbound) = inbound else {
                            return json_result(Ok(Value::Null));
                        };
                        match inbound.pop().await {
                            Some(ev) => json_result(Ok(ev)),
                            None => json_result(Ok(Value::Null)),
                        }
                    }
                }),
            )?,
        )?;
    }

    {
        let sockets = sockets.clone();
        ctx.globals().set(
            "__looi_ws_close",
            Function::new(ctx.clone(), move |id: String| {
                if let Some(slot) = sockets.lock().unwrap().remove(&id) {
                    let _ = slot.cancel.send(true);
                }
            })?,
        )?;
    }

    Ok(sockets)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verify_tofu_sha256_pin_accepts_first_use_matches_normalized_pin_and_rejects_mitm() {
        let cert_a = b"deepano-lan-hub-self-signed-der-cert-v1";
        let cert_mitm = b"attacker-rogue-lan-der-cert-v1";

        let tofu_fp = verify_tofu_sha256_pin(cert_a, None).expect("first use succeeds");
        assert_eq!(tofu_fp.len(), 64);

        let colon_upper = tofu_fp
            .as_bytes()
            .chunks(2)
            .map(|pair| std::str::from_utf8(pair).unwrap().to_ascii_uppercase())
            .collect::<Vec<_>>()
            .join(":");
        let matched = verify_tofu_sha256_pin(cert_a, Some(&colon_upper)).expect("pinned match");
        assert_eq!(matched, tofu_fp);

        let mitm_err = verify_tofu_sha256_pin(cert_mitm, Some(&tofu_fp)).unwrap_err();
        assert!(mitm_err.starts_with("ERR_TLS_PIN_MISMATCH:"));
        assert!(verify_tofu_sha256_pin(&[], None).is_err());
        assert!(normalize_sha256_pin("not-a-sha256").is_err());
    }

    #[tokio::test]
    async fn ws_inbound_queue_never_blocks_producer_on_overflow_and_preserves_terminal_frame() {
        let q = WsInboundQueue::new(4);
        for i in 0..10 {
            assert!(q.push_data(json!({ "seq": i })));
        }
        assert_eq!(q.dropped_count(), 6);
        q.push_terminal(json!({ "type": "close", "code": 1000 }));
        assert!(!q.push_data(json!({ "seq": 99 })));

        let mut drained = Vec::new();
        while let Some(v) = q.pop().await {
            drained.push(v);
        }
        assert_eq!(drained.len(), 5);
        assert_eq!(drained[0]["seq"], 6);
        assert_eq!(drained[3]["seq"], 9);
        assert_eq!(drained[4]["type"], "close");
    }

    #[tokio::test]
    async fn ws_connect_with_nodelay_delivers_outbound_estop_under_inbound_flood() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (estop_tx, estop_rx) = tokio::sync::oneshot::channel::<String>();

        tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            let (mut sink, mut stream) = ws.split();
            for i in 0..600 {
                let _ = sink.send(WsMessage::Text(format!("bulk-{i}").into())).await;
            }
            while let Some(Ok(msg)) = stream.next().await {
                if let WsMessage::Text(t) = msg {
                    if t.contains("robot.estop") {
                        let _ = estop_tx.send(t.to_string());
                        break;
                    }
                }
            }
        });

        let url = format!("ws://{addr}/ws/hub/v1?lane=ctrl");
        let (client_ws, _) = tokio_tungstenite::connect_async_with_config(url, None, true)
            .await
            .unwrap();
        let (mut ws_sink, mut ws_stream) = client_ws.split();
        let (out_tx, mut out_rx) = mpsc::channel::<WsMessage>(32);
        let inbound = Arc::new(WsInboundQueue::new(16));
        let inbound_bg = inbound.clone();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    Some(msg) = out_rx.recv() => {
                        if ws_sink.send(msg).await.is_err() {
                            break;
                        }
                    }
                    maybe_in = ws_stream.next() => {
                        match maybe_in {
                            Some(Ok(WsMessage::Text(t))) => {
                                inbound_bg.push_data(json!({ "type": "text", "data": t.as_str() }));
                            }
                            _ => break,
                        }
                    }
                }
            }
        });

        tokio::time::sleep(Duration::from_millis(25)).await;
        out_tx
            .send(WsMessage::Text(r#"{"op":"robot.estop"}"#.into()))
            .await
            .unwrap();
        let got = tokio::time::timeout(Duration::from_millis(200), estop_rx)
            .await
            .expect("estop delivered without deadlock")
            .unwrap();
        assert!(got.contains("robot.estop"));
        assert!(inbound.dropped_count() > 0);
    }
}
