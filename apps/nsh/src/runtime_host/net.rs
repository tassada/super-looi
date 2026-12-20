//! Production-grade streaming HTTP (`fetch`) and WebSocket bindings for Runtime VM #2.
//! Every network transfer runs asynchronously on the Tokio runtime; QuickJS only receives
//! backpressure-driven chunks and frames.

use base64::Engine as _;
use futures_util::{SinkExt, StreamExt};
use rquickjs::{Ctx, Function, prelude::Async};
use rustls::{
    ClientConfig, DigitallySignedStruct, Error as TlsError, SignatureScheme,
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    crypto::{WebPkiSupportedAlgorithms, verify_tls12_signature, verify_tls13_signature},
};
use rustls_pki_types::{CertificateDer, ServerName, UnixTime};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    net::TcpStream,
    sync::{Notify, mpsc, watch},
};
use tokio_tungstenite::{
    Connector, MaybeTlsStream, WebSocketStream,
    tungstenite::{
        Message as WsMessage,
        client::IntoClientRequest,
        http::{HeaderName, HeaderValue, Request, Response},
    },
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

fn is_control_inbound_frame(value: &Value) -> bool {
    let Some(kind) = value.get("type").and_then(Value::as_str) else {
        return false;
    };
    if kind == "close" || kind == "error" {
        return true;
    }
    if kind != "text" {
        return false;
    }
    let Some(data) = value.get("data").and_then(Value::as_str) else {
        return false;
    };
    data.contains("\"type\":\"rpc.res\"")
        || data.contains("\"type\": \"rpc.res\"")
        || data.contains("\"topic\":\"lease.preempted\"")
        || data.contains("\"topic\": \"lease.preempted\"")
        || data.contains("\"topic\":\"lease.rejected\"")
        || data.contains("\"topic\": \"lease.rejected\"")
        || data.contains("\"type\":\"sys.pong\"")
        || data.contains("\"type\": \"sys.pong\"")
        || data.contains("\"type\":\"welcome\"")
        || data.contains("\"type\": \"welcome\"")
        || data.contains("\"type\":\"hello\"")
        || data.contains("\"type\": \"hello\"")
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
            let evict_idx = st
                .frames
                .iter()
                .position(|frame| !is_control_inbound_frame(frame))
                .unwrap_or(0);
            st.frames.remove(evict_idx);
            st.dropped_data_frames += 1;
        }
        st.frames.push_back(value);
        drop(st);
        self.notify.notify_one();
        true
    }

    pub(crate) fn push_terminal(&self, mut value: Value) {
        let mut st = self.state.lock().unwrap();
        if !st.closed {
            if st.dropped_data_frames > 0
                && let Some(obj) = value.as_object_mut()
            {
                obj.insert("droppedDataFrames".into(), json!(st.dropped_data_frames));
            }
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
            tokio::pin!(notified);
            notified.as_mut().enable();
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
    pub(crate) fn dropped_count(&self) -> u64 {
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
    if let Some(expected_raw) = pinned_sha256_hex
        && !expected_raw.trim().is_empty()
    {
        let expected = normalize_sha256_pin(expected_raw)?;
        if actual != expected {
            return Err(format!(
                "ERR_TLS_PIN_MISMATCH: expected {expected}, got {actual}"
            ));
        }
    }
    Ok(actual)
}

#[derive(Debug)]
struct TofuPinCertVerifier {
    pinned_sha256: Option<String>,
    observed_sha256: Arc<Mutex<Option<String>>>,
    supported: WebPkiSupportedAlgorithms,
}

impl ServerCertVerifier for TofuPinCertVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, TlsError> {
        let actual = verify_tofu_sha256_pin(end_entity.as_ref(), self.pinned_sha256.as_deref())
            .map_err(TlsError::General)?;
        *self.observed_sha256.lock().unwrap() = Some(actual);
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        verify_tls12_signature(message, cert, dss, &self.supported)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        verify_tls13_signature(message, cert, dss, &self.supported)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.supported.supported_schemes()
    }
}

pub(crate) async fn connect_ws_stream(
    req: Request<()>,
    tls_pinned_sha256: Option<&str>,
    tls_tofu: bool,
) -> Result<
    (
        WebSocketStream<MaybeTlsStream<TcpStream>>,
        Response<Option<Vec<u8>>>,
        Option<String>,
    ),
    String,
> {
    let normalized_pin = match tls_pinned_sha256.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(normalize_sha256_pin(raw)?),
        None => None,
    };
    let is_wss = req
        .uri()
        .scheme_str()
        .map(|s| s.eq_ignore_ascii_case("wss"))
        .unwrap_or(false);
    if !is_wss && normalized_pin.is_some() {
        return Err("ERR_TLS_PIN_REQUIRES_WSS: tlsPinnedSha256 requires wss:// URL".into());
    }
    if is_wss && (normalized_pin.is_some() || tls_tofu) {
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let observed = Arc::new(Mutex::new(None));
        let verifier = TofuPinCertVerifier {
            pinned_sha256: normalized_pin,
            observed_sha256: observed.clone(),
            supported: provider.signature_verification_algorithms,
        };
        let tls_cfg = ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(|e| format!("ws.tls.config: {e}"))?
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(verifier))
            .with_no_client_auth();
        let (stream, resp) = tokio_tungstenite::connect_async_tls_with_config(
            req,
            None,
            true,
            Some(Connector::Rustls(Arc::new(tls_cfg))),
        )
        .await
        .map_err(|e| format!("ws.connect: {e}"))?;
        let peer_sha256 = observed.lock().unwrap().clone();
        if peer_sha256.is_none() {
            return Err("ERR_TLS_EMPTY_CERT: missing verified peer certificate".into());
        }
        return Ok((stream, resp, peer_sha256));
    }
    let (stream, resp) = tokio_tungstenite::connect_async_with_config(req, None, true)
        .await
        .map_err(|e| format!("ws.connect: {e}"))?;
    Ok((stream, resp, None))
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

                            let pin_opt = v["tlsPinnedSha256"].as_str();
                            let tls_tofu = v["tlsTofu"].as_bool().unwrap_or(false);
                            let (stream, resp, tls_peer_sha256) =
                                connect_ws_stream(req, pin_opt, tls_tofu).await?;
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

                            Ok(json!({
                                "id": id,
                                "protocol": protocol,
                                "tlsPeerSha256": tls_peer_sha256,
                            }))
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
        assert_eq!(drained[4]["droppedDataFrames"], 6);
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
        let req = url.into_client_request().unwrap();
        let (client_ws, _, peer_pin) = connect_ws_stream(req, None, false).await.unwrap();
        assert!(peer_pin.is_none());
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

    #[tokio::test]
    async fn inbound_queue_preserves_control_frames_and_wakes_on_close() {
        let q = Arc::new(WsInboundQueue::new(3));
        q.push_data(
            json!({ "type": "text", "data": "{\"type\":\"evt\",\"topic\":\"slam.grid\"}" }),
        );
        q.push_data(json!({ "type": "text", "data": "{\"type\":\"rpc.res\",\"id\":\"r1\"}" }));
        q.push_data(
            json!({ "type": "text", "data": "{\"type\":\"evt\",\"topic\":\"robot.state\"}" }),
        );
        q.push_data(
            json!({ "type": "text", "data": "{\"type\":\"evt\",\"topic\":\"lease.preempted\"}" }),
        );
        assert_eq!(q.dropped_count(), 1);
        let first = q.pop().await.unwrap();
        let second = q.pop().await.unwrap();
        let third = q.pop().await.unwrap();
        assert!(first["data"].as_str().unwrap().contains("rpc.res"));
        assert!(second["data"].as_str().unwrap().contains("robot.state"));
        assert!(third["data"].as_str().unwrap().contains("lease.preempted"));

        let q2 = Arc::new(WsInboundQueue::new(4));
        for _ in 0..100 {
            let qa = Arc::new(WsInboundQueue::new(4));
            let qb = qa.clone();
            let waiter = tokio::spawn(async move { qa.pop().await });
            tokio::task::yield_now().await;
            qb.push_terminal(json!({ "type": "close", "code": 1000 }));
            let res = tokio::time::timeout(Duration::from_millis(200), waiter)
                .await
                .expect("pop must not lose terminal wakeup")
                .unwrap();
            assert_eq!(res.unwrap()["type"], "close");
        }
        q2.close_empty();
        assert!(q2.pop().await.is_none());
    }

    #[tokio::test]
    async fn ws_connect_tofu_pin_verifies_match_mismatch_and_first_use() {
        let tmp = tempfile::tempdir().unwrap();
        let cert_path = tmp.path().join("cert.der");
        let key_path = tmp.path().join("key.der");
        let status = std::process::Command::new("openssl")
            .args([
                "req",
                "-x509",
                "-newkey",
                "ec",
                "-pkeyopt",
                "ec_paramgen_curve:prime256v1",
                "-nodes",
                "-days",
                "1",
                "-subj",
                "/CN=127.0.0.1",
                "-addext",
                "subjectAltName=IP:127.0.0.1",
                "-keyout",
                key_path.to_str().unwrap(),
                "-out",
                cert_path.to_str().unwrap(),
                "-outform",
                "DER",
            ])
            .output()
            .expect("openssl required for TLS TOFU test");
        assert!(
            status.status.success(),
            "openssl req failed: {}",
            String::from_utf8_lossy(&status.stderr)
        );
        let key_der_out = std::process::Command::new("openssl")
            .args([
                "pkcs8",
                "-topk8",
                "-nocrypt",
                "-in",
                key_path.to_str().unwrap(),
                "-outform",
                "DER",
            ])
            .output()
            .expect("openssl pkcs8 failed");
        assert!(key_der_out.status.success());

        let cert_bytes = std::fs::read(&cert_path).unwrap();
        let expected_sha256: String = Sha256::digest(&cert_bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let wrong_sha256 = "0".repeat(64);

        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let server_cfg = rustls::ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(
                vec![CertificateDer::from(cert_bytes)],
                rustls_pki_types::PrivateKeyDer::Pkcs8(rustls_pki_types::PrivatePkcs8KeyDer::from(
                    key_der_out.stdout,
                )),
            )
            .unwrap();
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(server_cfg));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        tokio::spawn(async move {
            for _ in 0..3 {
                if let Ok((tcp, _)) = listener.accept().await {
                    let acc = acceptor.clone();
                    tokio::spawn(async move {
                        if let Ok(tls) = acc.accept(tcp).await {
                            let _ = tokio_tungstenite::accept_async(tls).await;
                        }
                    });
                }
            }
        });

        let wss_url = format!("wss://{addr}/ws/hub/v1?lane=ctrl");
        let (_, _, tofu_pin) =
            connect_ws_stream(wss_url.clone().into_client_request().unwrap(), None, true)
                .await
                .expect("TOFU first connect should succeed on self-signed cert");
        assert_eq!(tofu_pin.as_deref(), Some(expected_sha256.as_str()));

        let (_, _, match_pin) = connect_ws_stream(
            wss_url.clone().into_client_request().unwrap(),
            Some(&expected_sha256),
            false,
        )
        .await
        .expect("matching SHA-256 pin should succeed");
        assert_eq!(match_pin.as_deref(), Some(expected_sha256.as_str()));

        let mismatch_err = connect_ws_stream(
            wss_url.into_client_request().unwrap(),
            Some(&wrong_sha256),
            false,
        )
        .await
        .unwrap_err();
        assert!(
            mismatch_err.contains("ERR_TLS_PIN_MISMATCH"),
            "unexpected mismatch error: {mismatch_err}"
        );

        let ws_pin_err = connect_ws_stream(
            format!("ws://{addr}/ws/hub/v1")
                .into_client_request()
                .unwrap(),
            Some(&expected_sha256),
            false,
        )
        .await
        .unwrap_err();
        assert!(ws_pin_err.contains("ERR_TLS_PIN_REQUIRES_WSS"));
    }
}
