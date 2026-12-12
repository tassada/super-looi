use nsh_core::prelude::*;

use std::path::{Path, PathBuf};

include!(concat!(env!("OUT_DIR"), "/development-plugins.rs"));

pub(crate) fn has_dev_plugins() -> bool {
    option_env!("LOOI_PLUGIN_DEV_URL").is_some()
}

pub(crate) fn bundled_dev_catalog() -> Option<&'static str> {
    bundled_development_catalog()
}

pub(crate) fn bundled_dev_file(digest: &str) -> Option<&'static [u8]> {
    bundled_development_file(digest)
}

pub(crate) async fn development_file(name: &str) -> Result<Vec<u8>, String> {
    let origin = option_env!("LOOI_PLUGIN_DEV_URL").ok_or("plugin.dev: no development server")?;
    let url = format!("{origin}/{name}");
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?;
    client
        .get(url)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("plugin.dev.fetch: {e:#}"))?
        .bytes()
        .await
        .map(|b| b.to_vec())
        .map_err(|e| format!("plugin.dev.read: {e:#}"))
}

pub(crate) fn stage_file(directory: &Path, name: &str, bytes: &[u8]) -> std::io::Result<()> {
    std::fs::create_dir_all(directory)?;
    let temp = directory.join(format!("{name}.{}.part", uuid::Uuid::new_v4()));
    let result =
        std::fs::write(&temp, bytes).and_then(|()| std::fs::rename(&temp, directory.join(name)));
    if result.is_err() {
        let _ = std::fs::remove_file(temp);
    }
    result
}

/// Node-compatible capabilities confined to this NSH surface's data directory.
#[class]
pub struct NodeCompat {
    bridge: nsh_node_compat::Bridge,
    files: PathBuf,
}

#[class]
impl NodeCompat {
    /// Open the host-chosen app directory. JavaScript never supplies a host path.
    pub fn new(sys: System) -> Result<Self, String> {
        let data = sys
            .data_dir
            .as_ref()
            .ok_or("ERR_ACCESS_DENIED: host has no app data directory")?;
        sys.access
            .authorize_file_with_paths(data, data, &sys.paths, true)
            .map_err(|e| format!("ERR_ACCESS_DENIED: {e:?}"))?;
        sys.access
            .authorize_file_with_paths(data, data, &sys.paths, false)
            .map_err(|e| format!("ERR_ACCESS_DENIED: {e:?}"))?;
        let data = data.join("node-compat");
        #[cfg(all(any(target_os = "android", target_os = "ios"), target_arch = "aarch64"))]
        let runner = Some(
            std::sync::Arc::new(crate::linux_shell::LinuxShell::new(&data)?)
                as std::sync::Arc<dyn nsh_node_compat::shell_runner::ShellRunner>,
        );
        #[cfg(not(all(any(target_os = "android", target_os = "ios"), target_arch = "aarch64")))]
        let runner = None;
        Ok(Self {
            files: data.join("files"),
            bridge: nsh_node_compat::Bridge::with_shell_runner(&data, runner)?,
        })
    }
    pub fn has_development_plugins(&self) -> bool {
        option_env!("LOOI_PLUGIN_DEV_URL").is_some()
    }

    /// Read the initial signed plugin catalog carried by the development host.
    pub fn bundled_development_plugin_catalog(&self) -> Option<String> {
        bundled_development_catalog().map(str::to_owned)
    }

    pub async fn development_plugin_catalog(this: Instance<Self>) -> Result<String, String> {
        let _ = this;
        background(async {
            String::from_utf8(development_file("catalog").await?)
                .map_err(|e| format!("plugin.dev.catalog: {e}"))
        })
        .await
        .map_err(|e| format!("plugin.dev.catalog: {e:?}"))?
    }

    pub async fn stage_development_plugin(
        this: Instance<Self>,
        digest: String,
        tool: bool,
    ) -> Result<(), String> {
        if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(format!("plugin.dev.digest: {digest}"));
        }
        let files = this.with(|host| host.files.clone());
        background(async move {
            let bytes = match bundled_development_file(&digest) {
                Some(bytes) => std::borrow::Cow::Borrowed(bytes),
                None => std::borrow::Cow::Owned(development_file(&digest).await?),
            };
            let (directory, name) = if tool {
                (files.join("workspace/.looi-plugin-tools"), digest)
            } else {
                (
                    files.join("home/plugin-packages"),
                    format!("{digest}.nshpkg"),
                )
            };
            stage_file(&directory, &name, &bytes)
                .map_err(|e| format!("plugin.dev.stage {name}: {e}"))
        })
        .await
        .map_err(|e| format!("plugin.dev.stage: {e:?}"))?
    }
    /// Execute a bounded synchronous filesystem, database or utility request.
    pub fn request(&self, request: String) -> String {
        self.bridge.request(&request)
    }
    /// Reserve a native operation before the engine creates an async task.
    pub fn begin(&self, kind: String, request: String) -> Result<String, String> {
        self.bridge.begin(&kind, request)
    }
    /// Await a single-use task ticket on NSH's engine executor.
    pub async fn wait(this: Instance<Self>, ticket: String) -> String {
        let task = this.with(|host| host.bridge.wait(&ticket));
        task.await
    }
    /// Cancel actors and close file, watch and database handles for app teardown.
    pub fn close(&self) {
        self.bridge.close();
    }
    /// Concurrently scan active LAN `/24` subnets and X5 AP hotspots (`10.42.0.1`, `192.168.43.100`)
    /// for PetRobot X5 EBC-v1 endpoints without requiring Apple's restricted multicast entitlement.
    pub async fn discover_x5_robots(
        this: Instance<Self>,
        port: u32,
        hint_host: String,
        timeout_ms: u32,
    ) -> Result<String, String> {
        let _ = this;
        let target_port = if port == 0 || port > 65535 {
            18095u16
        } else {
            port as u16
        };
        let deadline_ms = (timeout_ms as u64).clamp(2000, 7500);
        background(async move { discover_x5_lan(target_port, &hint_host, deadline_ms).await })
            .await
            .map_err(|e| format!("x5.discover: {e:?}"))?
    }
}

fn parse_content_length(head: &str) -> Option<usize> {
    for line in head.lines().skip(1) {
        if let Some((k, v)) = line.split_once(':')
            && k.trim().eq_ignore_ascii_case("content-length")
        {
            return v.trim().parse::<usize>().ok();
        }
    }
    None
}

async fn probe_http_json(
    stream: &mut tokio::net::TcpStream,
    host: &str,
    port: u16,
    path: &str,
    io_timeout: std::time::Duration,
) -> Option<(u16, serde_json::Value)> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let req = format!(
        "GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nAccept: application/json\r\nConnection: close\r\n\r\n"
    );
    tokio::time::timeout(io_timeout, stream.write_all(req.as_bytes()))
        .await
        .ok()?
        .ok()?;
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 2048];
    let mut expected_total: Option<usize> = None;
    let read_res = tokio::time::timeout(io_timeout, async {
        while buf.len() < 16384 {
            match stream.read(&mut chunk).await {
                Ok(0) => break,
                Ok(n) => {
                    buf.extend_from_slice(&chunk[..n]);
                    if expected_total.is_none()
                        && let Some(sep) = buf.windows(4).position(|w| w == b"\r\n\r\n")
                        && let Ok(head) = std::str::from_utf8(&buf[..sep])
                        && let Some(cl) = parse_content_length(head)
                    {
                        expected_total = Some(sep + 4 + cl);
                    }
                    if let Some(total) = expected_total
                        && buf.len() >= total
                    {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    })
    .await;
    if read_res.is_err() && buf.is_empty() {
        return None;
    }
    let sep = buf.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = std::str::from_utf8(&buf[..sep]).ok()?;
    let status = head
        .lines()
        .next()?
        .split_whitespace()
        .nth(1)?
        .parse::<u16>()
        .ok()?;
    let body = &buf[sep + 4..];
    let json = serde_json::from_slice::<serde_json::Value>(body).ok()?;
    Some((status, json))
}

#[cfg(unix)]
fn detect_x5_scan_local_ipv4s() -> Vec<std::net::Ipv4Addr> {
    use std::ffi::CStr;
    use std::net::Ipv4Addr;

    let mut scored: Vec<(u32, Ipv4Addr)> = Vec::new();
    let mut ifap: *mut libc::ifaddrs = std::ptr::null_mut();
    if unsafe { libc::getifaddrs(&mut ifap) } == 0 && !ifap.is_null() {
        let mut cur = ifap;
        while !cur.is_null() {
            let ifa = unsafe { &*cur };
            cur = ifa.ifa_next;
            let flags = ifa.ifa_flags as u32;
            if (flags & (libc::IFF_UP as u32)) == 0 || (flags & (libc::IFF_LOOPBACK as u32)) != 0 {
                continue;
            }
            if ifa.ifa_addr.is_null() || ifa.ifa_name.is_null() {
                continue;
            }
            let family = unsafe { (*ifa.ifa_addr).sa_family as i32 };
            if family != libc::AF_INET {
                continue;
            }
            let sin = unsafe { &*(ifa.ifa_addr as *const libc::sockaddr_in) };
            let ip = Ipv4Addr::from(sin.sin_addr.s_addr.to_ne_bytes());
            if !ip.is_private() || ip.is_loopback() || ip.is_link_local() || ip.is_unspecified() {
                continue;
            }
            let name = unsafe { CStr::from_ptr(ifa.ifa_name) }
                .to_string_lossy()
                .to_ascii_lowercase();
            let ignored = [
                "lo", "utun", "ipsec", "ppp", "tun", "tap", "pdp_ip", "rmnet", "ccmni", "llw",
                "awdl", "anpi", "clat", "dummy", "docker", "veth",
            ];
            if ignored.iter().any(|p| name.starts_with(p)) {
                continue;
            }
            // Prioritize Wi-Fi (en0 / wlan0) ahead of Personal Hotspot (bridge100) so hotspot never shadows home LAN.
            let score = if name == "en0" || name == "wlan0" {
                100
            } else if name.starts_with("en") || name.starts_with("wlan") || name.starts_with("eth")
            {
                85
            } else if name == "bridge100" || name.starts_with("bridge") || name == "ap0" {
                70
            } else {
                40
            };
            scored.push((score, ip));
        }
        unsafe {
            libc::freeifaddrs(ifap);
        }
    }
    scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let mut out = Vec::new();
    for (_, ip) in scored {
        if !out.contains(&ip) {
            out.push(ip);
        }
    }
    if out.is_empty()
        && let Ok(fallback) = crate::lan_room::detect_lan_ipv4().parse::<Ipv4Addr>()
        && fallback.is_private()
    {
        out.push(fallback);
    }
    out
}

#[cfg(not(unix))]
fn detect_x5_scan_local_ipv4s() -> Vec<std::net::Ipv4Addr> {
    match crate::lan_room::detect_lan_ipv4().parse::<std::net::Ipv4Addr>() {
        Ok(ip) if ip.is_private() => vec![ip],
        _ => Vec::new(),
    }
}

async fn probe_single_x5(
    ip: std::net::Ipv4Addr,
    port: u16,
    connect_timeout: std::time::Duration,
    io_timeout: std::time::Duration,
) -> Option<serde_json::Value> {
    let host = ip.to_string();
    let addr = std::net::SocketAddr::new(std::net::IpAddr::V4(ip), port);
    let started = std::time::Instant::now();
    let mut stream = tokio::time::timeout(connect_timeout, tokio::net::TcpStream::connect(addr))
        .await
        .ok()?
        .ok()?;
    let _ = stream.set_nodelay(true);
    let (status, mut doc) = match probe_http_json(
        &mut stream,
        &host,
        port,
        "/api/ebc/v1/discovery",
        io_timeout,
    )
    .await
    {
        Some((200, v)) => (200, v),
        Some((404, _)) => {
            // Backward-compatible alignment with older X5 boards that only expose /api/ebc/v1/health.
            let mut stream2 =
                tokio::time::timeout(connect_timeout, tokio::net::TcpStream::connect(addr))
                    .await
                    .ok()?
                    .ok()?;
            let _ = stream2.set_nodelay(true);
            let (st2, v2) =
                probe_http_json(&mut stream2, &host, port, "/api/ebc/v1/health", io_timeout)
                    .await?;
            if st2 != 200 {
                return None;
            }
            let synthetic = serde_json::json!({
                "ok": v2.get("ok").and_then(|x| x.as_bool()).unwrap_or(false),
                "service": v2.get("service").and_then(|x| x.as_str()).unwrap_or(""),
                "protocol": v2.get("protocol").and_then(|x| x.as_str()).unwrap_or("ebc/1"),
                "protocol_version": v2.get("protocol_version").and_then(|x| x.as_u64()).unwrap_or(1),
                "robot_id": format!("x5-{}", host.replace('.', "-")),
                "hostname": host,
                "display_name": format!("PetRobot X5 ({host})"),
                "model": "PetRobot-X5",
                "port": port,
                "ws_path": v2.get("ws").and_then(|x| x.as_str()).unwrap_or("/ws/ebc/v1"),
                "mcp_path": v2.get("mcp").and_then(|x| x.as_str()).unwrap_or("/mcp"),
                "auth_required": false,
                "calibrated": true,
                "deadzone": 0,
                "stack_running": true,
                "active_mode": "UNKNOWN",
                "guard_state": "UNKNOWN",
                "battery_pct": -1,
                "chassis_online": true,
                "companion_permitted": false,
                "capabilities_hash": "",
                "legacy_health_only": true,
            });
            (200, synthetic)
        }
        _ => return None,
    };
    if status != 200 {
        return None;
    }
    let service = doc.get("service").and_then(|v| v.as_str()).unwrap_or("");
    let ok = doc.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    if !ok || service != "pet_robot_embodied_service" {
        return None;
    }
    let rtt_ms = started.elapsed().as_millis() as u64;
    if let Some(map) = doc.as_object_mut() {
        map.insert("host".to_string(), serde_json::Value::String(host));
        map.insert("port".to_string(), serde_json::Value::from(port));
        map.insert("rtt_ms".to_string(), serde_json::Value::from(rtt_ms));
    }
    Some(doc)
}

pub(crate) async fn discover_x5_lan(
    port: u16,
    hint_host: &str,
    deadline_ms: u64,
) -> Result<String, String> {
    use std::collections::HashSet;
    use std::net::Ipv4Addr;

    let local_ips = detect_x5_scan_local_ipv4s();
    let local_ip_set: HashSet<Ipv4Addr> = local_ips.iter().copied().collect();
    let local_ip_str = local_ips
        .first()
        .map(|ip| ip.to_string())
        .unwrap_or_else(|| "127.0.0.1".to_string());
    let mut seen = HashSet::<Ipv4Addr>::new();
    let mut candidates = Vec::<Ipv4Addr>::with_capacity(280);
    let mut push_candidate = |ip: Ipv4Addr| {
        if ip.is_loopback() || ip.is_unspecified() || ip.is_broadcast() || ip.is_multicast() {
            return;
        }
        if local_ip_set.contains(&ip) {
            return;
        }
        if seen.insert(ip) {
            candidates.push(ip);
        }
    };

    if let Ok(hint_ip) = hint_host.trim().parse::<Ipv4Addr>() {
        push_candidate(hint_ip);
    }
    // Always probe both X5 AP hotspot gateways (current ap0 10.42.0.1 and legacy 192.168.43.100).
    push_candidate(Ipv4Addr::new(10, 42, 0, 1));
    push_candidate(Ipv4Addr::new(192, 168, 43, 100));

    let mut subnets = Vec::<String>::new();
    let mut seen_prefixes = HashSet::<(u8, u8, u8)>::new();
    for ip in &local_ips {
        if !ip.is_private() {
            continue;
        }
        let [a, b, c, _] = ip.octets();
        if !seen_prefixes.insert((a, b, c)) {
            continue;
        }
        if subnets.len() >= 2 {
            break;
        }
        subnets.push(format!("{a}.{b}.{c}.0/24"));
        for host_octet in 1u8..=254u8 {
            push_candidate(Ipv4Addr::new(a, b, c, host_octet));
        }
    }

    let scanned = candidates.len();
    let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(64));
    let connect_timeout = std::time::Duration::from_millis(550);
    let io_timeout = std::time::Duration::from_millis(1600);
    let found = std::sync::Arc::new(tokio::sync::Mutex::new(Vec::<serde_json::Value>::new()));
    let mut handles = Vec::with_capacity(candidates.len());

    for ip in candidates {
        let permit_sem = sem.clone();
        let found_out = found.clone();
        handles.push(tokio::spawn(async move {
            let Ok(_permit) = permit_sem.acquire_owned().await else {
                return;
            };
            if let Some(robot) = probe_single_x5(ip, port, connect_timeout, io_timeout).await {
                found_out.lock().await.push(robot);
            }
        }));
    }

    let _ = tokio::time::timeout(std::time::Duration::from_millis(deadline_ms), async {
        for h in handles {
            let _ = h.await;
        }
    })
    .await;

    let mut robots = found.lock().await.clone();
    robots.sort_by(|a, b| {
        let a_perm = a
            .get("companion_permitted")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let b_perm = b
            .get("companion_permitted")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let a_rtt = a.get("rtt_ms").and_then(|v| v.as_u64()).unwrap_or(9999);
        let b_rtt = b.get("rtt_ms").and_then(|v| v.as_u64()).unwrap_or(9999);
        let a_host = a.get("host").and_then(|v| v.as_str()).unwrap_or("");
        let b_host = b.get("host").and_then(|v| v.as_str()).unwrap_or("");
        b_perm
            .cmp(&a_perm)
            .then_with(|| a_rtt.cmp(&b_rtt))
            .then_with(|| a_host.cmp(b_host))
    });

    Ok(serde_json::json!({
        "ok": true,
        "local_ip": local_ip_str,
        "subnets": subnets,
        "port": port,
        "scanned": scanned,
        "robots": robots,
    })
    .to_string())
}
