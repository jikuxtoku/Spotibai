use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, UdpSocket};
use std::sync::Arc;
use axum::{
    extract::{Path as AxumPath, State},
    http::{HeaderMap, StatusCode},
    response::{Html, IntoResponse},
    routing::{get, post},
    Json, Router,
};
use base64::Engine;
use image::Luma;
use parking_lot::Mutex;
use qrcode::QrCode;
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use uuid::Uuid;
use spotibai_core::{RemoteAction, RemoteCommandPayload, RemoteStatus};
use crate::local_music::LocalMusicService;

pub type RemoteCommandCallback = Arc<dyn Fn(RemoteCommandPayload) + Send + Sync>;

struct InnerServerState {
    pair_code: String,
    sessions: HashSet<String>,
    local_music: LocalMusicService,
    on_command: RemoteCommandCallback,
    get_state_json: Arc<dyn Fn() -> serde_json::Value + Send + Sync>,
}

/// Optional LAN Mobile Remote (`axum`): spawns ZERO sockets & ZERO tasks until enabled!
#[derive(Clone)]
pub struct LanRemoteService {
    local_music: LocalMusicService,
    state: Arc<Mutex<Option<RunningHandle>>>,
}

struct RunningHandle {
    lan_ip: String,
    port: u16,
    pair_code: String,
    qr_data_url: Option<String>,
    shared: Arc<Mutex<InnerServerState>>,
    shutdown: Option<oneshot::Sender<()>>,
}

impl LanRemoteService {
    pub fn new(local_music: LocalMusicService) -> Self {
        Self {
            local_music,
            state: Arc::new(Mutex::new(None)),
        }
    }

    pub fn status(&self) -> RemoteStatus {
        let g = self.state.lock();
        let Some(ref h) = *g else {
            return RemoteStatus::default();
        };
        let lan_url = format!("http://{}:{}/remote", h.lan_ip, h.port);
        let pair_url = format!("{lan_url}?code={}", h.pair_code);
        let clients = h.shared.lock().sessions.len() as u64;
        RemoteStatus {
            enabled: true,
            lan_ip: Some(h.lan_ip.clone()),
            lan_url: Some(lan_url),
            pair_code: Some(h.pair_code.clone()),
            pair_url: Some(pair_url),
            qr_data_url: h.qr_data_url.clone(),
            connected_clients: clients,
        }
    }

    pub async fn start(
        &self,
        preferred_port: u16,
        on_command: RemoteCommandCallback,
        get_state_json: Arc<dyn Fn() -> serde_json::Value + Send + Sync>,
    ) -> RemoteStatus {
        if self.state.lock().is_some() {
            return self.status();
        }
        let lan_ip = detect_lan_ipv4().unwrap_or_else(|| "127.0.0.1".to_string());
        let bind_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), preferred_port);
        let listener = match TcpListener::bind(bind_addr).await {
            Ok(l) => l,
            Err(_) => {
                // Fall back to ephemeral port (never hardcode port 0 in QR code!)
                match TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), 0)).await {
                    Ok(l) => l,
                    Err(_) => return RemoteStatus::default(),
                }
            }
        };
        let actual_port = listener.local_addr().map(|a| a.port()).unwrap_or(4789);
        let pair_code = Uuid::new_v4().simple().to_string()[..6].to_ascii_uppercase();
        let pair_url = format!("http://{lan_ip}:{actual_port}/remote?code={pair_code}");
        let qr_data_url = generate_qr_data_url(&pair_url);

        let shared = Arc::new(Mutex::new(InnerServerState {
            pair_code: pair_code.clone(),
            sessions: HashSet::new(),
            local_music: self.local_music.clone(),
            on_command,
            get_state_json,
        }));

        let app = Router::new()
            .route("/", get(remote_html))
            .route("/remote", get(remote_html))
            .route("/remote/api/pair", post(pair_handler))
            .route("/remote/api/state", get(state_handler))
            .route("/remote/api/toggle", post(action_handler(RemoteAction::Toggle)))
            .route("/remote/api/skip", post(action_handler(RemoteAction::Skip)))
            .route("/remote/api/previous", post(action_handler(RemoteAction::Previous)))
            .route("/remote/api/stop", post(action_handler(RemoteAction::Stop)))
            .route("/remote/api/loop", post(action_handler(RemoteAction::Loop)))
            .route("/remote/api/shuffle", post(action_handler(RemoteAction::Shuffle)))
            .route("/remote/api/volume", post(volume_handler))
            .route("/api/local/artwork/{file_id}", get(local_artwork_handler))
            .with_state(shared.clone());

        let (tx, rx) = oneshot::channel::<()>();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app)
                .with_graceful_shutdown(async { let _ = rx.await; })
                .await;
        });

        *self.state.lock() = Some(RunningHandle {
            lan_ip,
            port: actual_port,
            pair_code,
            qr_data_url,
            shared,
            shutdown: Some(tx),
        });
        self.status()
    }

    pub fn stop(&self) -> RemoteStatus {
        if let Some(mut handle) = self.state.lock().take() {
            if let Some(tx) = handle.shutdown.take() {
                let _ = tx.send(());
            }
        }
        RemoteStatus::default()
    }

    pub fn regenerate_pair_code(&self) -> RemoteStatus {
        if let Some(ref mut h) = *self.state.lock() {
            let new_code = Uuid::new_v4().simple().to_string()[..6].to_ascii_uppercase();
            let pair_url = format!("http://{}:{}/remote?code={new_code}", h.lan_ip, h.port);
            h.pair_code = new_code.clone();
            h.qr_data_url = generate_qr_data_url(&pair_url);
            let mut st = h.shared.lock();
            st.pair_code = new_code;
            st.sessions.clear();
        }
        self.status()
    }
}

fn check_session(headers: &HeaderMap, st: &InnerServerState) -> bool {
    headers
        .get("x-remote-session")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|tok| st.sessions.contains(tok))
}

async fn pair_handler(
    State(state): State<Arc<Mutex<InnerServerState>>>,
    Json(body): Json<serde_json::Value>,
) -> impl IntoResponse {
    let code = body.get("code").and_then(|v| v.as_str()).unwrap_or("").trim().to_ascii_uppercase();
    let mut g = state.lock();
    if code == g.pair_code {
        let token = format!("{}{}", Uuid::new_v4().simple(), &Uuid::new_v4().simple().to_string()[..16]);
        g.sessions.insert(token.clone());
        (StatusCode::OK, Json(serde_json::json!({ "ok": true, "sessionToken": token })))
    } else {
        (StatusCode::UNAUTHORIZED, Json(serde_json::json!({ "ok": false, "error": "Invalid pairing code" })))
    }
}

async fn state_handler(
    State(state): State<Arc<Mutex<InnerServerState>>>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let (auth, getter) = {
        let g = state.lock();
        (check_session(&headers, &g), g.get_state_json.clone())
    };
    if !auth {
        return (StatusCode::UNAUTHORIZED, Json(serde_json::json!({ "error": "UNAUTHORIZED" })));
    }
    (StatusCode::OK, Json(getter()))
}

fn action_handler(action: RemoteAction) -> impl Fn(State<Arc<Mutex<InnerServerState>>>, HeaderMap) -> std::pin::Pin<Box<dyn std::future::Future<Output = StatusCode> + Send>> + Clone + Send + 'static {
    move |State(state): State<Arc<Mutex<InnerServerState>>>, headers: HeaderMap| {
        let action = action;
        Box::pin(async move {
            let cb = {
                let g = state.lock();
                if !check_session(&headers, &g) {
                    return StatusCode::UNAUTHORIZED;
                }
                g.on_command.clone()
            };
            cb(RemoteCommandPayload { action, volume: None, position_ms: None, track: None, tracks: None, mode: None });
            StatusCode::OK
        })
    }
}

async fn volume_handler(
    State(state): State<Arc<Mutex<InnerServerState>>>,
    headers: HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> StatusCode {
    let cb = {
        let g = state.lock();
        if !check_session(&headers, &g) {
            return StatusCode::UNAUTHORIZED;
        }
        g.on_command.clone()
    };
    let vol = body.get("volume").and_then(|v| v.as_u64()).unwrap_or(80).min(150) as u32;
    cb(RemoteCommandPayload { action: RemoteAction::Volume, volume: Some(vol), position_ms: None, track: None, tracks: None, mode: None });
    StatusCode::OK
}

async fn local_artwork_handler(
    State(state): State<Arc<Mutex<InnerServerState>>>,
    AxumPath(file_id): AxumPath<String>,
) -> impl IntoResponse {
    let local = state.lock().local_music.clone();
    match local.get_artwork(&file_id) {
        Some((bytes, mime)) => (StatusCode::OK, [("content-type", mime)], bytes).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn remote_html() -> Html<&'static str> {
    Html(r#"<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Spotibai Remote</title><style>body{font-family:system-ui,sans-serif;background:#101014;color:#f5f5f7;margin:0;padding:24px;text-align:center}.btn{background:#22d3ee;color:#08080b;border:0;border-radius:12px;padding:12px 20px;font-weight:600;margin:6px;font-size:16px}input{padding:10px;border-radius:10px;border:1px solid #333;background:#1c1c22;color:#fff;width:160px;text-align:center}</style></head><body><h2>Spotibai Remote</h2><div id="pair"><input id="code" placeholder="Pair code"><button class="btn" onclick="pair()">Connect</button></div><div id="ctrl" style="display:none"><p id="title">Idle</p><button class="btn" onclick="cmd('previous')">Prev</button><button class="btn" onclick="cmd('toggle')">Play/Pause</button><button class="btn" onclick="cmd('skip')">Next</button></div><script>let tok='';const u=new URLSearchParams(location.search).get('code');if(u)document.getElementById('code').value=u;async function pair(){const r=await fetch('/remote/api/pair',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code:document.getElementById('code').value})});const d=await r.json();if(d.ok){tok=d.sessionToken;document.getElementById('pair').style.display='none';document.getElementById('ctrl').style.display='block';poll();setInterval(poll,3000)}}async function cmd(a){await fetch('/remote/api/'+a,{method:'POST',headers:{'x-remote-session':tok}})}async function poll(){const r=await fetch('/remote/api/state',{headers:{'x-remote-session':tok}});if(r.ok){const s=await r.json();document.getElementById('title').textContent=s.track?s.track.title+' — '+s.track.author:'Idle'}}</script></body></html>"#)
}

fn detect_lan_ipv4() -> Option<String> {
    let sock = UdpSocket::bind("0.0.0.0:0").ok()?;
    let _ = sock.connect("8.8.8.8:80");
    match sock.local_addr().ok()?.ip() {
        IpAddr::V4(ip) if !ip.is_loopback() => Some(ip.to_string()),
        _ => None,
    }
}

fn generate_qr_data_url(text: &str) -> Option<String> {
    let code = QrCode::new(text.as_bytes()).ok()?;
    let img = code.render::<Luma<u8>>().min_dimensions(200, 200).build();
    let mut png_bytes = Vec::new();
    let mut cursor = std::io::Cursor::new(&mut png_bytes);
    image::DynamicImage::ImageLuma8(img)
        .write_to(&mut cursor, image::ImageFormat::Png)
        .ok()?;
    Some(format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(png_bytes)
    ))
}
