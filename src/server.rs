use crate::assets::WebAssets;
use crate::auth::{AuthError, AuthManager, COOKIE_NAME};
use crate::complete::{CompletionEngine, CompletionResponse};
use crate::config::ServeArgs;
use crate::metrics::MobileKeyMetrics;
use crate::protocol::{
    decode_client_frame, encode_json_frame, encode_output, encode_pong, encode_snapshot,
    AuthLockPayload, ClientFrame, ContextPayload, ErrorPayload, RenderModePayload, SessionInfo,
    OP_AUTH_LOCK,
    OP_BLOCK_EVENT, OP_BLOCK_SYNC, OP_COMPLETE_INDEX, OP_COMPLETE_RES, OP_CONTEXT, OP_ERROR, OP_RENDER,
    OP_SESSION,
};
use crate::ringbuf::ReplaySlice;
use crate::session::{normalize_session_name, SessionManager, TerminalSession};
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, Path, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use axum_extra::extract::cookie::{Cookie, CookieJar, SameSite};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{broadcast, mpsc};
use tracing::{debug, info, warn};

const MAX_IN_FLIGHT_BYTES: u64 = 256 * 1024;
const MAX_COALESCE_BYTES: usize = 32 * 1024;
const WS_CLOSE_AUTH_EXPIRED: u16 = 4401;
/// Transport cookie lifetime; actual session idle expiry is strictly enforced in `AuthManager`.
const COOKIE_MAX_AGE_SECS: i64 = 30 * 24 * 60 * 60;

#[derive(Clone)]
pub struct AppState {
    pub auth: Arc<AuthManager>,
    pub sessions: Arc<SessionManager>,
    pub completer: Arc<CompletionEngine>,
    pub mobile_metrics: Arc<MobileKeyMetrics>,
    pub base_path: String,
    pub secure_cookie: bool,
    /// Display label (tab title / UI chip) so several instances are distinguishable.
    pub label: String,
    /// Machine hostname, informational only.
    pub hostname: String,
    /// TOTP account (issuer label), informational only.
    pub account: String,
    /// Optional signed binary upgrade endpoint (disabled without a token).
    pub upgrade: crate::upgrade::UpgradeConfig,
    /// Fan-out of session metadata changes (currently renames) so every open tab
    /// converges immediately instead of re-polling `/api/sessions`.
    pub session_events: broadcast::Sender<SessionInfo>,
    /// Source of connection ids (never 0): identifies the active window that
    /// owns a session grid (see `OP_ACTIVATE`).
    pub next_client_id: Arc<AtomicU64>,
}

pub fn build_router(state: AppState) -> Router {
    let mut inner = Router::new()
        .route("/", get(serve_index))
        .route("/api/health", get(health))
        .route("/api/meta", get(meta))
        .route("/api/auth/status", get(auth_status))
        .route("/api/auth/touch", post(auth_touch))
        .route("/api/auth/verify", post(auth_verify))
        .route("/api/auth/logout", post(auth_logout))
        .route("/api/sessions", get(list_sessions).post(create_session))
        .route("/api/sessions/{id}", patch(rename_session).delete(delete_session))
        .route(
            "/api/metrics/mobile-keys",
            get(get_mobile_key_metrics).post(post_mobile_key_metrics),
        )
        .route("/ws", get(ws_handler));

    // Mounted only when a token is configured: no token, no endpoint at all.
    if state.upgrade.enabled() {
        inner = inner
            .route("/api/upgrade", post(crate::upgrade::push))
            .route("/api/upgrade/status", get(crate::upgrade::status));
    }

    let inner = inner
        .route("/{*file}", get(serve_static))
        .layer(axum::extract::DefaultBodyLimit::max(crate::upgrade::MAX_BYTES))
        .with_state(state.clone());

    if state.base_path.is_empty() {
        inner
    } else {
        let bp = state.base_path.clone();
        let bp_slash = format!("{bp}/");
        let bp_redir = bp_slash.clone();
        Router::new()
            .route(&bp, get(move || async move { Redirect::permanent(&bp_redir) }))
            .nest(&bp_slash, inner)
    }
}

pub async fn run_server(args: ServeArgs) -> anyhow::Result<()> {
    let auth = Arc::new(AuthManager::from_secret_file(
        &args.secret_path,
        &args.issuer,
        &crate::config::resolve_account(&args.account),
        args.auth_ttl,
    )?);

    let tmux_socket = if args.no_tmux {
        None
    } else {
        Some(args.tmux_socket.clone())
    };
    let sessions = Arc::new(SessionManager::new(
        args.resolved_shell(),
        args.resolved_cwd(),
        args.ring_buffer_bytes,
        args.max_sessions,
        tmux_socket,
        Some(args.tmux_config.clone()),
    ));
    let completer = Arc::new(CompletionEngine::new());
    let mobile_metrics = Arc::new(MobileKeyMetrics::load_default());

    let base_path = args.normalized_base_path();
    let label = crate::config::resolve_label(&args.label);
    let hostname = crate::config::hostname();
    let account = crate::config::resolve_account(&args.account);
    info!("oterm backend label: {label} (host={hostname})");
    let (session_events, _) = broadcast::channel(64);
    let upgrade = crate::upgrade::UpgradeConfig {
        token: args.update_token.clone().filter(|t| !t.trim().is_empty()),
        pubkey: crate::upgrade::UpgradeConfig::parse_pubkey(args.update_pubkey.as_deref())
            .map_err(|e| anyhow::anyhow!(e))?,
        dir: args.update_dir.clone(),
        unit: args.update_unit.clone(),
    };
    if upgrade.enabled() {
        info!(
            "upgrade endpoint enabled (signature required: {}, dir={}, unit={})",
            upgrade.pubkey.is_some(),
            upgrade.dir.display(),
            upgrade.unit
        );
    }

    let state = AppState {
        auth,
        sessions,
        completer,
        mobile_metrics,
        base_path: base_path.clone(),
        secure_cookie: args.secure_cookie,
        label,
        hostname,
        account,
        session_events,
        next_client_id: Arc::new(AtomicU64::new(1)),
        upgrade,
    };

    let app = build_router(state);
    let listener = tokio::net::TcpListener::bind(&args.bind).await?;
    info!(
        "oterm listening on http://{}{} (auth_ttl={}s, ring_buf={}B)",
        args.bind,
        if base_path.is_empty() { "/" } else { &base_path },
        args.auth_ttl,
        args.ring_buffer_bytes
    );

    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}

async fn health(State(state): State<AppState>) -> impl IntoResponse {
    Json(serde_json::json!({
        "ok": true,
        "service": "oterm",
        "label": state.label,
        "version": env!("CARGO_PKG_VERSION"),
    }))
}

#[derive(Serialize)]
struct MetaResp {
    label: String,
    hostname: String,
    account: String,
    base_path: String,
    version: &'static str,
}

/// Backend identity for the browser tab / UI. Requires an unlocked session so
/// hostnames are not exposed to unauthenticated clients.
async fn meta(State(state): State<AppState>, jar: CookieJar) -> Response {
    let unlocked = jar
        .get(COOKIE_NAME)
        .and_then(|c| state.auth.validate(c.value()))
        .is_some();
    if !unlocked {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "error": "auth_required" })),
        )
            .into_response();
    }
    Json(MetaResp {
        label: state.label.clone(),
        hostname: state.hostname.clone(),
        account: state.account.clone(),
        base_path: state.base_path.clone(),
        version: env!("CARGO_PKG_VERSION"),
    })
    .into_response()
}

#[derive(Deserialize)]
struct MobileKeyMetricsPost {
    taps: std::collections::HashMap<String, u32>,
}

async fn get_mobile_key_metrics(State(state): State<AppState>, jar: CookieJar) -> Response {
    let unlocked = jar
        .get(COOKIE_NAME)
        .and_then(|c| state.auth.validate(c.value()))
        .is_some();
    if !unlocked {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "error": "auth_required" })),
        )
            .into_response();
    }
    Json(state.mobile_metrics.snapshot()).into_response()
}

async fn post_mobile_key_metrics(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(req): Json<MobileKeyMetricsPost>,
) -> Response {
    let unlocked = jar
        .get(COOKIE_NAME)
        .and_then(|c| state.auth.validate(c.value()))
        .is_some();
    if !unlocked {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "error": "auth_required" })),
        )
            .into_response();
    }
    let total_taps = state.mobile_metrics.record_taps(&req.taps);
    Json(serde_json::json!({ "ok": true, "total_taps": total_taps })).into_response()
}

async fn serve_index() -> Response {
    serve_embedded_file("index.html")
}

async fn serve_static(Path(file): Path<String>) -> Response {
    let clean = file.trim_start_matches('/');
    if clean.is_empty() {
        return serve_embedded_file("index.html");
    }
    serve_embedded_file(clean)
}

fn serve_embedded_file(path: &str) -> Response {
    match WebAssets::get(path) {
        Some(content) => {
            let mime = mime_guess::from_path(path).first_or_octet_stream();
            (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, mime.as_ref().to_string()),
                    (
                        header::CACHE_CONTROL,
                        if path == "index.html" || path == "sw.js" {
                            "no-store".to_string()
                        } else {
                            "no-cache".to_string()
                        },
                    ),
                ],
                content.data.into_owned(),
            )
                .into_response()
        }
        None => (StatusCode::NOT_FOUND, "not found").into_response(),
    }
}

fn extract_client_ip(headers: &HeaderMap, addr: SocketAddr) -> String {
    if let Some(cf) = headers.get("cf-connecting-ip").and_then(|v| v.to_str().ok()) {
        if !cf.trim().is_empty() {
            return cf.trim().to_string();
        }
    }
    if let Some(xff) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
        if let Some(first) = xff.split(',').next() {
            if !first.trim().is_empty() {
                return first.trim().to_string();
            }
        }
    }
    addr.ip().to_string()
}

fn is_https_request(headers: &HeaderMap, force_secure: bool) -> bool {
    if force_secure {
        return true;
    }
    if let Some(proto) = headers.get("x-forwarded-proto").and_then(|v| v.to_str().ok()) {
        if proto.eq_ignore_ascii_case("https") {
            return true;
        }
    }
    if let Some(cf) = headers.get("cf-visitor").and_then(|v| v.to_str().ok()) {
        if cf.contains("https") {
            return true;
        }
    }
    false
}

fn cookie_path(base_path: &str) -> String {
    if base_path.is_empty() {
        "/".to_string()
    } else {
        base_path.to_string()
    }
}

fn build_session_cookie(token: String, base_path: &str, secure: bool, auth_ttl_secs: u64) -> Cookie<'static> {
    let mut cookie = Cookie::new(COOKIE_NAME, token);
    cookie.set_http_only(true);
    cookie.set_same_site(SameSite::Strict);
    cookie.set_path(cookie_path(base_path));
    cookie.set_secure(secure);
    let max_age = (auth_ttl_secs as i64).max(COOKIE_MAX_AGE_SECS);
    cookie.set_max_age(time::Duration::seconds(max_age));
    cookie
}

#[derive(Serialize)]
struct AuthStatusResp {
    authenticated: bool,
    ttl_secs: u64,
    auth_ttl_max: u64,
}

async fn auth_status(State(state): State<AppState>, jar: CookieJar) -> Json<AuthStatusResp> {
    let rem = jar
        .get(COOKIE_NAME)
        .and_then(|c| state.auth.validate(c.value()));
    let ttl_secs = rem.map(|d| d.as_secs().max(1)).unwrap_or(0);
    Json(AuthStatusResp {
        authenticated: rem.is_some(),
        ttl_secs,
        auth_ttl_max: state.auth.auth_ttl_secs(),
    })
}

async fn auth_touch(
    State(state): State<AppState>,
    headers: HeaderMap,
    jar: CookieJar,
) -> Response {
    let Some(token) = jar.get(COOKIE_NAME).map(|c| c.value().to_string()) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "error": "auth_required" })),
        )
            .into_response();
    };
    let Some(rem) = state.auth.touch(&token) else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "error": "auth_expired" })),
        )
            .into_response();
    };
    let secure = is_https_request(&headers, state.secure_cookie);
    let cookie = build_session_cookie(token, &state.base_path, secure, state.auth.auth_ttl_secs());
    (
        jar.add(cookie),
        Json(AuthStatusResp {
            authenticated: true,
            ttl_secs: rem.as_secs().max(1),
            auth_ttl_max: state.auth.auth_ttl_secs(),
        }),
    )
        .into_response()
}

#[derive(Deserialize)]
struct VerifyReq {
    code: String,
}

async fn auth_verify(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    jar: CookieJar,
    Json(req): Json<VerifyReq>,
) -> Response {
    let ip = extract_client_ip(&headers, addr);
    match state.auth.authenticate(&req.code, &ip) {
        Ok(session) => {
            let secure = is_https_request(&headers, state.secure_cookie);
            let cookie = build_session_cookie(
                session.token,
                &state.base_path,
                secure,
                state.auth.auth_ttl_secs(),
            );

            info!("OTP authentication succeeded for {ip}");
            (
                jar.add(cookie),
                Json(AuthStatusResp {
                    authenticated: true,
                    ttl_secs: state.auth.auth_ttl_secs(),
                    auth_ttl_max: state.auth.auth_ttl_secs(),
                }),
            )
                .into_response()
        }
        Err(AuthError::RateLimited { retry_after_secs }) => {
            warn!("OTP rate limited for {ip} ({retry_after_secs}s)");
            (
                StatusCode::TOO_MANY_REQUESTS,
                Json(serde_json::json!({
                    "error": "rate_limited",
                    "message": format!("Too many failed attempts. Retry in {retry_after_secs}s."),
                    "retry_after_secs": retry_after_secs,
                })),
            )
                .into_response()
        }
        Err(AuthError::InvalidCode) => {
            warn!("Invalid OTP attempt from {ip}");
            (
                StatusCode::UNAUTHORIZED,
                Json(serde_json::json!({
                    "error": "invalid_otp",
                    "message": "Invalid or already-used 6-digit OTP code.",
                })),
            )
                .into_response()
        }
    }
}

async fn auth_logout(
    State(state): State<AppState>,
    headers: HeaderMap,
    jar: CookieJar,
) -> impl IntoResponse {
    if let Some(c) = jar.get(COOKIE_NAME) {
        state.auth.revoke(c.value());
    }
    let mut removal = Cookie::new(COOKIE_NAME, "");
    removal.set_http_only(true);
    removal.set_same_site(SameSite::Strict);
    removal.set_path(cookie_path(&state.base_path));
    removal.set_secure(is_https_request(&headers, state.secure_cookie));
    removal.set_max_age(time::Duration::seconds(0));
    (
        jar.add(removal),
        Json(AuthStatusResp {
            authenticated: false,
            ttl_secs: 0,
            auth_ttl_max: state.auth.auth_ttl_secs(),
        }),
    )
}

fn require_auth(state: &AppState, jar: &CookieJar) -> Result<String, Response> {
    let token = jar
        .get(COOKIE_NAME)
        .map(|c| c.value().to_string())
        .ok_or_else(|| {
            (
                StatusCode::UNAUTHORIZED,
                Json(serde_json::json!({ "error": "auth_required" })),
            )
                .into_response()
        })?;
    if state.auth.validate(&token).is_none() {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "error": "auth_expired" })),
        )
            .into_response());
    }
    Ok(token)
}

fn require_auth_touch(state: &AppState, jar: &CookieJar) -> Result<String, Response> {
    let token = jar
        .get(COOKIE_NAME)
        .map(|c| c.value().to_string())
        .ok_or_else(|| {
            (
                StatusCode::UNAUTHORIZED,
                Json(serde_json::json!({ "error": "auth_required" })),
            )
                .into_response()
        })?;
    if state.auth.touch(&token).is_none() {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(serde_json::json!({ "error": "auth_expired" })),
        )
            .into_response());
    }
    Ok(token)
}

async fn list_sessions(State(state): State<AppState>, jar: CookieJar) -> Response {
    if let Err(resp) = require_auth(&state, &jar) {
        return resp;
    }
    match state.sessions.ensure_default() {
        Ok(list) => Json(serde_json::json!({ "sessions": list })).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
struct CreateSessionReq {
    name: Option<String>,
    cols: Option<u16>,
    rows: Option<u16>,
}

async fn create_session(
    State(state): State<AppState>,
    jar: CookieJar,
    Json(req): Json<CreateSessionReq>,
) -> Response {
    if let Err(resp) = require_auth_touch(&state, &jar) {
        return resp;
    }
    match state
        .sessions
        .create(req.name, req.cols.unwrap_or(120), req.rows.unwrap_or(36))
    {
        Ok(sess) => (StatusCode::CREATED, Json(sess.info())).into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
struct RenameSessionReq {
    name: String,
}

async fn rename_session(
    State(state): State<AppState>,
    jar: CookieJar,
    Path(id): Path<String>,
    Json(req): Json<RenameSessionReq>,
) -> Response {
    if let Err(resp) = require_auth_touch(&state, &jar) {
        return resp;
    }
    let Some(sess) = state.sessions.get(&id) else {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "session_not_found" })),
        )
            .into_response();
    };

    // Server-authoritative normalization: the canonical name (trimmed, control
    // chars stripped, capped) is what the client must display, not its input.
    let Some(clean) = normalize_session_name(&req.name) else {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "error": "invalid_name",
                "message": "Session name must contain at least one printable character.",
            })),
        )
            .into_response();
    };

    // The rename is a two-store transaction (tmux user option + memory) that
    // shells out to tmux, so it must not run on a tokio worker thread.
    match tokio::task::spawn_blocking(move || sess.rename_durable(clean)).await {
        Ok(Ok(info)) => {
            // Cache invalidation by event, not by polling: every connected tab
            // gets the canonical SessionInfo (with the new name_rev).
            let _ = state.session_events.send(info.clone());
            Json(info).into_response()
        }
        Ok(Err(e)) => {
            warn!("rename failed for session {id}: {e}");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({
                    "error": "rename_not_persisted",
                    "message": format!("Rename was not persisted: {e}"),
                })),
            )
                .into_response()
        }
        Err(e) => {
            warn!("rename task failed for session {id}: {e}");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({
                    "error": "rename_task_failed",
                    "message": "Rename task aborted; nothing was changed.",
                })),
            )
                .into_response()
        }
    }
}

async fn delete_session(
    State(state): State<AppState>,
    jar: CookieJar,
    Path(id): Path<String>,
) -> Response {
    if let Err(resp) = require_auth_touch(&state, &jar) {
        return resp;
    }
    if state.sessions.delete(&id) {
        Json(serde_json::json!({ "deleted": true })).into_response()
    } else {
        (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "session_not_found" })),
        )
            .into_response()
    }
}

async fn ws_handler(
    State(state): State<AppState>,
    jar: CookieJar,
    ws: WebSocketUpgrade,
) -> Response {
    let token = match require_auth(&state, &jar) {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    ws.on_upgrade(move |socket| handle_ws(socket, state, token))
}

/// Per-connection "mirror" renderer state.
///
/// A mirror client does not consume the pane's byte stream at all: the server
/// re-renders the pane for the client's own grid (see `render.rs`) and streams
/// only the rows that changed. `sent` is a synthetic, per-connection byte offset
/// so the client's existing seq/ack/dedup machinery keeps working untouched.
struct MirrorState {
    frame: crate::render::FrameRenderer,
    sent: u64,
    dirty: bool,
    /// Next frame must be a full screen (first frame, or the grid changed).
    full: bool,
}

struct ClientGuard {
    session: Arc<TerminalSession>,
    events: broadcast::Sender<SessionInfo>,
    /// This connection's id: the session's grid owner when `OP_ACTIVATE` named it.
    client_id: u64,
    /// Set when this connection re-attaches to the SAME session it owns: the
    /// active-window role survives a re-attach on the same socket (no transient
    /// `active_client = 0` broadcast that would look like the owner left).
    keep_active: bool,
}

impl ClientGuard {
    fn new(session: Arc<TerminalSession>, events: broadcast::Sender<SessionInfo>, client_id: u64) -> Self {
        session.inc_clients();
        Self { session, events, client_id, keep_active: false }
    }
}

impl Drop for ClientGuard {
    fn drop(&mut self) {
        // A closed connection must not keep owning a grid nobody is driving:
        // release only if it still owns it (a newer active window keeps its own).
        if !self.keep_active {
            self.session.clear_active_client(self.client_id);
        }
        self.session.dec_clients();
        // Viewer count (and possibly active owner) changed: remaining clients
        // learn it via OP_SESSION (their passive/follow state depends on it).
        let _ = self.events.send(self.session.info());
    }
}

/// The one copy of `info` that may carry `active = true`: the copy sent to the
/// active connection itself. Shared structs stay unpersonalized, so a broadcast
/// cannot tell another viewer that it owns the grid.
fn personalize(mut info: SessionInfo, client_id: u64) -> SessionInfo {
    info.active = client_id != 0 && info.active_client == client_id;
    info
}

enum BgMsg {
    Frame(Bytes),
    Context(String, ContextPayload),
}

async fn handle_ws(socket: WebSocket, state: AppState, auth_token: String) {
    let (mut ws_tx, mut ws_rx) = socket.split();

    let mut attached: Option<ClientGuard> = None;
    // One identity per WebSocket connection (never 0). Re-attaching to a session
    // on the same socket (mirror exit, reconnect of a session switch) keeps the
    // active-window role; ownership follows the device, not the attach.
    let client_id: u64 = state.next_client_id.fetch_add(1, Ordering::Relaxed);
    let mut pty_rx: Option<broadcast::Receiver<crate::session::OutputChunk>> = None;
    let mut block_rx: Option<broadcast::Receiver<crate::blocks::BlockEvent>> = None;
    let mut sent_seq: u64 = 0;
    let mut acked_seq: u64 = 0;
    let mut backpressure_paused = false;
    let mut mirror: Option<MirrorState> = None;
    let mut last_context: Option<ContextPayload> = None;
    // Metadata fan-out: a rename in any tab/device reaches every open socket.
    let mut session_events_rx = state.session_events.subscribe();
    let mut session_events_open = true;

    // Non-blocking channel for background autocomplete & context probe results so
    // the WS input/output loop is NEVER stalled by tmux subprocesses or disk scans.
    let (bg_tx, mut bg_rx) = mpsc::unbounded_channel::<BgMsg>();
    let latest_complete_seq = Arc::new(AtomicU32::new(0));
    let ctx_in_flight = Arc::new(AtomicBool::new(false));

    let mut auth_tick = tokio::time::interval(Duration::from_secs(1));
    auth_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut ctx_tick = tokio::time::interval(Duration::from_secs(2));
    ctx_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    // Mirror clients are re-rendered at most ~11/s: measured 79-137 ms from
    // keystroke to paint (local echo covers the rest), 3.8 KiB/s while a TUI
    // repaints 5x/s, and ZERO bytes when nothing changes.
    let mut mirror_tick = tokio::time::interval(Duration::from_millis(90));
    mirror_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        // Check if we can resume pumping after ACK freed flow-control window
        if backpressure_paused
            && mirror.is_none()
            && sent_seq.saturating_sub(acked_seq) < MAX_IN_FLIGHT_BYTES / 2
        {
            if let Some(guard) = &attached {
                let slice = guard.session.slice_from(sent_seq);
                match slice {
                    ReplaySlice::UpToDate { end_seq } => {
                        sent_seq = end_seq;
                    }
                    ReplaySlice::Delta { end_seq, data } => {
                        let frame = encode_output(end_seq, &data);
                        if ws_tx.send(Message::Binary(frame)).await.is_err() {
                            break;
                        }
                        sent_seq = end_seq;
                    }
                    ReplaySlice::FullSnapshot { end_seq, data } => {
                        let sess_snap = Arc::clone(&guard.session);
                        let snap_bytes = tokio::task::spawn_blocking(move || {
                            sess_snap.capture_full_snapshot()
                        })
                        .await
                        .ok()
                        .flatten()
                        .unwrap_or(data);
                        let frame = encode_snapshot(end_seq, true, &snap_bytes);
                        if ws_tx.send(Message::Binary(frame)).await.is_err() {
                            break;
                        }
                        sent_seq = end_seq;
                        acked_seq = end_seq.saturating_sub(snap_bytes.len() as u64);
                    }
                }
            }
            backpressure_paused = false;
        }

        tokio::select! {
            biased;

            // Priority 1: Client input & control frames (lowest possible typing latency)
            incoming = ws_rx.next() => {
                let Some(msg_res) = incoming else {
                    break;
                };
                let Ok(msg) = msg_res else {
                    break;
                };

                // Re-check auth on every client message
                let Some(rem_ttl) = state.auth.validate(&auth_token) else {
                    let lock_frame = encode_json_frame(OP_AUTH_LOCK, &AuthLockPayload {
                        reason: "expired".to_string(),
                        ttl: 0,
                    });
                    let _ = ws_tx.send(Message::Binary(lock_frame)).await;
                    let _ = ws_tx.send(Message::Close(Some(CloseFrame {
                        code: WS_CLOSE_AUTH_EXPIRED,
                        reason: "auth_expired".into(),
                    }))).await;
                    break;
                };

                match msg {
                    Message::Binary(data) => {
                        match decode_client_frame(data) {
                            Ok(ClientFrame::Attach(req)) => {
                                let Some(sess) = state.sessions.get(&req.session_id) else {
                                    let err = encode_json_frame(OP_ERROR, &ErrorPayload {
                                        code: "session_not_found".into(),
                                        message: format!("Session {} not found", req.session_id),
                                    });
                                    let _ = ws_tx.send(Message::Binary(err)).await;
                                    continue;
                                };

                                // Detach previous if switching tabs on same socket.
                                // Re-attaching to the SAME session keeps the
                                // active-window role: dropping the old guard must
                                // not look like "the owner left".
                                if let Some(prev) = attached.as_mut() {
                                    prev.keep_active =
                                        prev.session.id == req.session_id
                                            && prev.session.active_client() == client_id;
                                }
                                drop(attached.take());
                                // The grid belongs to the session: decided at
                                // creation, changed only by explicit RESIZE.
                                // Attaching must NEVER resize the pane — opening
                                // the phone while the desktop is mid-session used
                                // to shrink/reflow the desktop's screen (tmux
                                // reflow is lossy) and destroy its scroll state.
                                // The info frame below advertises the real grid;
                                // the attacher adopts it passively (font scale)
                                // and may claim explicitly via its size badge.
                                // (Restores the pre-1909fc5 invariant.)
                                //
                                // Push cwd/fg-process/alt-screen state immediately instead of
                                // waiting up to 2s: the client gates predictive local echo and
                                // the context bar on this frame.
                                ctx_tick.reset();
                                let (rx, slice) = sess.subscribe_and_slice(req.last_seq);
                                let (brx, block_snap) = sess.subscribe_blocks();
                                let guard = ClientGuard::new(
                                    Arc::clone(&sess),
                                    state.session_events.clone(),
                                    client_id,
                                );

                                // Mirror mode: this client cannot show the pane's
                                // grid, so it gets the pane re-rendered at its own
                                // size instead of the shared byte stream. The pane
                                // is NOT resized — the other devices are untouched.
                                //
                                // Sent BEFORE the session frame: the client must
                                // know which rendering it is in when it processes
                                // the geometry (a mirror never adopts the pane's
                                // grid, a follower does).
                                let wants_render =
                                    req.render == Some(true) && guard.session.can_render_per_client();
                                // Always answer, so the client's optimistic mirror
                                // flag is corrected (a non-tmux session cannot be
                                // re-rendered and falls back to the byte stream).
                                // `nonce` echoes the attach that asked, so a late
                                // answer from a superseded attach is ignored.
                                let mode = encode_json_frame(
                                    OP_RENDER,
                                    &RenderModePayload {
                                        enabled: wants_render,
                                        cols: req.cols.max(2),
                                        rows: req.rows.max(1),
                                        nonce: req.nonce,
                                    },
                                );
                                if ws_tx.send(Message::Binary(mode)).await.is_err() {
                                    break;
                                }
                                let info = sess.info();
                                let info_frame = encode_json_frame(OP_SESSION, &personalize(info.clone(), client_id));
                                if ws_tx.send(Message::Binary(info_frame)).await.is_err() {
                                    break;
                                }
                                let block_sync_frame = encode_json_frame(OP_BLOCK_SYNC, &block_snap);
                                if ws_tx.send(Message::Binary(block_sync_frame)).await.is_err() {
                                    break;
                                }
                                block_rx = Some(brx);
                                // Viewer count changed: broadcast so every client
                                // learns the new count.
                                let _ = state.session_events.send(info.clone());

                                if wants_render {
                                    let cols = req.cols.max(2);
                                    let rows = req.rows.max(1);
                                    mirror = Some(MirrorState {
                                        frame: crate::render::FrameRenderer::new(
                                            cols as usize,
                                            rows as usize,
                                        ),
                                        sent: 0,
                                        dirty: true,
                                        full: true,
                                    });
                                    // No ring replay, no seq bookkeeping: the
                                    // mirror's stream is produced by the renderer.
                                    sent_seq = 0;
                                    acked_seq = 0;
                                    attached = Some(guard);
                                    pty_rx = Some(rx);
                                    backpressure_paused = false;
                                    continue;
                                }
                                mirror = None;

                                match slice {
                                    ReplaySlice::UpToDate { end_seq } => {
                                        sent_seq = end_seq;
                                        acked_seq = end_seq;
                                    }
                                    ReplaySlice::Delta { end_seq, data } => {
                                        let frame = encode_snapshot(end_seq, false, &data);
                                        if ws_tx.send(Message::Binary(frame)).await.is_err() {
                                            break;
                                        }
                                        sent_seq = end_seq;
                                        acked_seq = end_seq.saturating_sub(data.len() as u64);
                                    }
                                    ReplaySlice::FullSnapshot { end_seq, data } => {
                                        // Instant collapsed current-state snapshot (~15-35 KiB):
                                        // collapses megabytes of background TUI/spinner frames into
                                        // the exact current screen + recent scrollback.
                                        let sess_snap = Arc::clone(&sess);
                                        let snap_bytes = tokio::task::spawn_blocking(move || {
                                            sess_snap.capture_full_snapshot()
                                        })
                                        .await
                                        .ok()
                                        .flatten()
                                        .unwrap_or(data);
                                        let frame = encode_snapshot(end_seq, true, &snap_bytes);
                                        if ws_tx.send(Message::Binary(frame)).await.is_err() {
                                            break;
                                        }
                                        sent_seq = end_seq;
                                        acked_seq = end_seq.saturating_sub(snap_bytes.len() as u64);
                                    }
                                }

                                // Push initial Warp-style context asynchronously without blocking attach
                                last_context = None;
                                let sess_ctx = Arc::clone(&sess);
                                let tx_ctx = bg_tx.clone();
                                tokio::spawn(async move {
                                    let sid = sess_ctx.id.clone();
                                    if let Ok(ctx) = tokio::task::spawn_blocking(move || sess_ctx.inspect_context()).await {
                                        let _ = tx_ctx.send(BgMsg::Context(sid, ContextPayload {
                                            cwd: ctx.cwd.to_string_lossy().to_string(),
                                            git_branch: ctx.git_branch,
                                            fg_command: ctx.fg_command,
                                            alt_screen: ctx.alt_screen,
                                            echo_enabled: ctx.echo_enabled,
                                            mouse_active: ctx.mouse_active,
                                            in_copy_mode: ctx.in_copy_mode,
                                        }));
                                    }
                                });

                                attached = Some(guard);
                                pty_rx = Some(rx);
                                backpressure_paused = false;
                            }
                            Ok(ClientFrame::Input(bytes)) => {
                                let _ = state.auth.touch(&auth_token);
                                if let Some(guard) = &attached {
                                    // Typing IS operating this device: the device
                                    // that just sent input owns the grid baseline.
                                    if guard.session.set_active_client(client_id) {
                                        let _ = state.session_events.send(guard.session.info());
                                    }
                                    if bytes.iter().any(|&b| b == b'\r' || b == b'\n' || b == 0x03) {
                                        guard.session.invalidate_context_cache();
                                    }
                                    let _ = guard.session.write_input(&bytes);
                                }
                            }
                            Ok(ClientFrame::Activity) => {
                                let _ = state.auth.touch(&auth_token);
                            }
                            Ok(ClientFrame::Activate) => {
                                let _ = state.auth.touch(&auth_token);
                                if let Some(guard) = &attached {
                                    // Explicit claim by the device the human just
                                    // operated: it becomes the grid baseline and
                                    // every peer is told its role immediately.
                                    if guard.session.set_active_client(client_id) {
                                        let _ = state.session_events.send(guard.session.info());
                                    }
                                }
                            }
                            Ok(ClientFrame::Resize { cols, rows }) => {
                                if let Some(m) = mirror.as_mut() {
                                    // Mirror geometry changed (rotation, keyboard):
                                    // re-render at the new size, leave the pane alone.
                                    m.frame.set_grid(cols as usize, rows as usize);
                                    m.full = true;
                                    m.dirty = true;
                                    if let Some(guard) = &attached {
                                        let info = personalize(guard.session.info(), client_id);
                                        let _ = ws_tx
                                            .send(Message::Binary(encode_json_frame(OP_SESSION, &info)))
                                            .await;
                                    }
                                    continue;
                                }
                                if let Some(guard) = &attached {
                                    // The grid belongs to the active window. A
                                    // passive follower must never reflow the
                                    // session under it, so a stray RESIZE is
                                    // answered with the authoritative geometry
                                    // instead of being applied.
                                    let owner = guard.session.active_client();
                                    if owner != 0 && owner != client_id {
                                        let info = personalize(guard.session.info(), client_id);
                                        let frame = encode_json_frame(OP_SESSION, &info);
                                        if ws_tx.send(Message::Binary(frame)).await.is_err() {
                                            break;
                                        }
                                        continue;
                                    }
                                    let sess_r = Arc::clone(&guard.session);
                                    let changed = tokio::task::spawn_blocking(move || {
                                        sess_r.resize(cols, rows).unwrap_or(false)
                                    })
                                    .await
                                    .unwrap_or(false);
                                    let info = guard.session.info();
                                    let frame = encode_json_frame(OP_SESSION, &personalize(info.clone(), client_id));
                                    if ws_tx.send(Message::Binary(frame)).await.is_err() {
                                        break;
                                    }
                                    if changed {
                                        let _ = state.session_events.send(info);
                                    }
                                }
                            }
                            Ok(ClientFrame::Ack { seq }) => {
                                if mirror.is_none() && seq > acked_seq {
                                    acked_seq = seq;
                                }
                            }
                            Ok(ClientFrame::Ping { client_ts_ms }) => {
                                // Report the LIVE remaining TTL: rem_ttl from the
                                // upgrade handshake is a stale snapshot that never
                                // reflects touch() renewals during the connection.
                                let rem_now = state
                                    .auth
                                    .validate(&auth_token)
                                    .unwrap_or(rem_ttl);
                                let pong = encode_pong(client_ts_ms, rem_now.as_secs().max(1) as u32);
                                if ws_tx.send(Message::Binary(pong)).await.is_err() {
                                    break;
                                }
                            }
                            Ok(ClientFrame::CompleteReq(req)) => {
                                if let Some(guard) = &attached {
                                    let seq = req.seq;
                                    latest_complete_seq.store(seq, Ordering::Release);
                                    let sess = Arc::clone(&guard.session);
                                    let engine = Arc::clone(&state.completer);
                                    let latest = Arc::clone(&latest_complete_seq);
                                    let tx = bg_tx.clone();
                                    let line = req.line;
                                    tokio::spawn(async move {
                                        let latest_inner = Arc::clone(&latest);
                                        let resp = tokio::task::spawn_blocking(move || {
                                            if latest_inner.load(Ordering::Acquire) != seq {
                                                return None;
                                            }
                                            let ctx = sess.inspect_context_cached();
                                            if !ctx.is_safe_for_completion() {
                                                return Some(CompletionResponse {
                                                    seq,
                                                    items: Vec::new(),
                                                });
                                            }
                                            if latest_inner.load(Ordering::Acquire) != seq {
                                                return None;
                                            }
                                            Some(engine.complete(&sess.id, &line, &ctx.cwd, seq))
                                        })
                                        .await
                                        .ok()
                                        .flatten();
                                        if let Some(resp) = resp {
                                            if latest.load(Ordering::Acquire) == seq {
                                                let frame = encode_json_frame(OP_COMPLETE_RES, &resp);
                                                let _ = tx.send(BgMsg::Frame(frame));
                                            }
                                        }
                                    });
                                }
                            }
                            Ok(ClientFrame::CmdRecord(req)) => {
                                if let Some(guard) = &attached {
                                    let sess = Arc::clone(&guard.session);
                                    let engine = Arc::clone(&state.completer);
                                    let cmd = req.cmd;
                                    tokio::task::spawn_blocking(move || {
                                        let ctx = sess.inspect_context_cached();
                                        if ctx.is_safe_for_completion() {
                                            engine.record_command(&sess.id, &cmd, &ctx.cwd);
                                        }
                                    });
                                }
                            }
                            Err(e) => {
                                debug!("bad client frame: {e}");
                            }
                        }
                    }
                    Message::Ping(payload) => {
                        let _ = ws_tx.send(Message::Pong(payload)).await;
                    }
                    Message::Close(_) => break,
                    _ => {}
                }
            }

            // Priority 2: Live PTY output echo to client (with burst coalescing for harsh networks)
            chunk_res = recv_pty_opt(&mut pty_rx), if pty_rx.is_some() && !backpressure_paused => {
                match chunk_res {
                    Ok(chunk) => {
                        // Mirror: the raw stream is authored for the pane's grid,
                        // so it is not forwarded — the renderer produces the bytes.
                        if mirror.is_some() {
                            if let Some(m) = mirror.as_mut() {
                                m.dirty = true;
                            }
                            continue;
                        }
                        if chunk.end_seq <= sent_seq {
                            continue;
                        }
                        let mut end_seq = chunk.end_seq;
                        let mut coalesced: Option<bytes::BytesMut> = None;
                        let first_data = chunk.data;

                        // Drain immediately-queued burst chunks up to MAX_COALESCE_BYTES
                        if let Some(rx) = pty_rx.as_mut() {
                            while coalesced.as_ref().map_or(first_data.len(), |b| b.len()) < MAX_COALESCE_BYTES {
                                match rx.try_recv() {
                                    Ok(next) => {
                                        if next.end_seq <= end_seq {
                                            continue;
                                        }
                                        let buf = coalesced.get_or_insert_with(|| {
                                            let mut b = bytes::BytesMut::with_capacity(
                                                (first_data.len() + next.data.len()).min(MAX_COALESCE_BYTES)
                                            );
                                            b.extend_from_slice(&first_data);
                                            b
                                        });
                                        buf.extend_from_slice(&next.data);
                                        end_seq = next.end_seq;
                                    }
                                    Err(_) => break,
                                }
                            }
                        }

                        let frame = match coalesced {
                            Some(buf) => encode_output(end_seq, &buf),
                            None => encode_output(end_seq, &first_data),
                        };
                        if ws_tx.send(Message::Binary(frame)).await.is_err() {
                            break;
                        }
                        sent_seq = end_seq;
                        if sent_seq.saturating_sub(acked_seq) >= MAX_IN_FLIGHT_BYTES {
                            backpressure_paused = true;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        if let Some(m) = mirror.as_mut() {
                            m.dirty = true;
                            m.full = true;
                            continue;
                        }
                        // Resync seamlessly using collapsed current-state snapshot if far behind
                        if let Some(guard) = &attached {
                            match guard.session.slice_from(sent_seq) {
                                ReplaySlice::UpToDate { end_seq } => sent_seq = end_seq,
                                ReplaySlice::Delta { end_seq, data } => {
                                    let frame = encode_output(end_seq, &data);
                                    if ws_tx.send(Message::Binary(frame)).await.is_err() {
                                        break;
                                    }
                                    sent_seq = end_seq;
                                }
                                ReplaySlice::FullSnapshot { end_seq, data } => {
                                    let sess_snap = Arc::clone(&guard.session);
                                    let snap_bytes = tokio::task::spawn_blocking(move || {
                                        sess_snap.capture_full_snapshot()
                                    })
                                    .await
                                    .ok()
                                    .flatten()
                                    .unwrap_or(data);
                                    let frame = encode_snapshot(end_seq, true, &snap_bytes);
                                    if ws_tx.send(Message::Binary(frame)).await.is_err() {
                                        break;
                                    }
                                    sent_seq = end_seq;
                                    acked_seq = end_seq.saturating_sub(snap_bytes.len() as u64);
                                }
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => {
                        pty_rx = None;
                    }
                }
            }

            // Priority 2.2: mirror frame production. Debounced to one render per
            // tick no matter how many output chunks arrived, so a repainting TUI
            // costs a handful of rows instead of a full re-capture per frame.
            _ = mirror_tick.tick(), if mirror.is_some() => {
                let Some(sess) = attached.as_ref().map(|g| Arc::clone(&g.session)) else {
                    continue;
                };
                let (dirty, full, rows) = match mirror.as_ref() {
                    Some(m) => {
                        let (_, r) = m.frame.grid();
                        (m.dirty, m.full, r)
                    }
                    None => continue,
                };
                if !dirty {
                    continue;
                }
                // A full frame carries scrollback (400 logical lines). Later
                // frames need enough window for the line count to grow
                // monotonically across a tick, otherwise "content scrolled up"
                // is undetectable and the mirror client keeps no history.
                let history = if full { 400 } else { 700 };
                let lines = tokio::task::spawn_blocking(move || sess.capture_logical_lines(history))
                    .await
                    .ok()
                    .flatten();
                let Some(lines) = lines else {
                    continue;
                };
                let Some(m) = mirror.as_mut() else {
                    continue;
                };
                m.dirty = false;
                m.frame.set_capture_cap(history);
                let bytes = if full {
                    m.full = false;
                    m.frame.full_frame(&lines)
                } else {
                    m.frame.diff_frame(&lines).unwrap_or_default()
                };
                if bytes.is_empty() {
                    continue;
                }
                let end = m.sent + bytes.len() as u64;
                m.sent = end;
                let frame = if full {
                    encode_snapshot(end, true, &bytes)
                } else {
                    encode_output(end, &bytes)
                };
                if ws_tx.send(Message::Binary(frame)).await.is_err() {
                    break;
                }
            }

            // Priority 2.5: structured Warp-style Block events (OSC 133)
            bev = recv_block_opt(&mut block_rx) => {
                match bev {
                    Ok(ev) => {
                        let frame = encode_json_frame(OP_BLOCK_EVENT, &ev);
                        if ws_tx.send(Message::Binary(frame)).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        if let Some(guard) = &attached {
                            let snap = guard.session.block_snapshot();
                            let frame = encode_json_frame(OP_BLOCK_SYNC, &snap);
                            if ws_tx.send(Message::Binary(frame)).await.is_err() {
                                break;
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => {
                        block_rx = None;
                    }
                }
            }

            // Priority 3: Background autocomplete & context results
            Some(bg) = bg_rx.recv() => {
                match bg {
                    BgMsg::Frame(frame) => {
                        if ws_tx.send(Message::Binary(frame)).await.is_err() {
                            break;
                        }
                    }
                    BgMsg::Context(sid, payload) => {
                        let same_session = attached
                            .as_ref()
                            .map_or(false, |g| g.session.id == sid);
                        if same_session && last_context.as_ref() != Some(&payload) {
                            let need_index = last_context
                                .as_ref()
                                .map_or(true, |prev| {
                                    prev.cwd != payload.cwd || prev.git_branch != payload.git_branch
                                });
                            let frame = encode_json_frame(OP_CONTEXT, &payload);
                            if ws_tx.send(Message::Binary(frame)).await.is_err() {
                                break;
                            }
                            if need_index {
                                let engine = Arc::clone(&state.completer);
                                let tx = bg_tx.clone();
                                let cwd_path = std::path::PathBuf::from(&payload.cwd);
                                tokio::spawn(async move {
                                    if let Ok(idx) = tokio::task::spawn_blocking(move || {
                                        engine.build_index(&cwd_path)
                                    })
                                    .await
                                    {
                                        let idx_frame = encode_json_frame(OP_COMPLETE_INDEX, &idx);
                                        let _ = tx.send(BgMsg::Frame(idx_frame));
                                    }
                                });
                            }
                            last_context = Some(payload);
                        }
                    }
                }
            }

            // Priority 4: Auth idle expiry check
            _ = auth_tick.tick() => {
                if state.auth.validate(&auth_token).is_none() {
                    debug!("auth session expired during active WS; locking client without killing PTY");
                    let lock_frame = encode_json_frame(OP_AUTH_LOCK, &AuthLockPayload {
                        reason: "expired".to_string(),
                        ttl: 0,
                    });
                    let _ = ws_tx.send(Message::Binary(lock_frame)).await;
                    let _ = ws_tx.send(Message::Close(Some(CloseFrame {
                        code: WS_CLOSE_AUTH_EXPIRED,
                        reason: "auth_expired".into(),
                    }))).await;
                    break;
                }
            }

            // Priority 5: Non-blocking periodic context refresh (never stalls WS loop)
            _ = ctx_tick.tick(), if attached.is_some() => {
                if let Some(guard) = &attached {
                    if ctx_in_flight
                        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                        .is_ok()
                    {
                        let sess = Arc::clone(&guard.session);
                        let tx = bg_tx.clone();
                        let flag = Arc::clone(&ctx_in_flight);
                        tokio::spawn(async move {
                            let sid = sess.id.clone();
                            let res = tokio::task::spawn_blocking(move || sess.inspect_context()).await;
                            flag.store(false, Ordering::Release);
                            if let Ok(ctx) = res {
                                let _ = tx.send(BgMsg::Context(sid, ContextPayload {
                                    cwd: ctx.cwd.to_string_lossy().to_string(),
                                    git_branch: ctx.git_branch,
                                    fg_command: ctx.fg_command,
                                    alt_screen: ctx.alt_screen,
                                    echo_enabled: ctx.echo_enabled,
                                    mouse_active: ctx.mouse_active,
                                            in_copy_mode: ctx.in_copy_mode,
                                }));
                            }
                        });
                    }
                }
            }
            // Priority 6: session metadata fan-out (rename from any tab/device).
            // A rename is low-rate, so this never competes with PTY output.
            ev = session_events_rx.recv(), if session_events_open => {
                match ev {
                    Ok(info) => {
                        // Personalize: only the active connection sees `active`.
                        let info = personalize(info, client_id);
                        let frame = encode_json_frame(OP_SESSION, &info);
                        if ws_tx.send(Message::Binary(frame)).await.is_err() {
                            break;
                        }
                    }
                    // Lagged means we dropped a burst of renames; the client
                    // re-syncs from its own PATCH response or the next attach.
                    Err(broadcast::error::RecvError::Lagged(n)) => {
                        debug!("session event stream lagged by {n}; client will re-sync");
                    }
                    Err(broadcast::error::RecvError::Closed) => {
                        // Sender lives for the whole process; disable the branch so
                        // a closed channel cannot spin the select loop.
                        session_events_open = false;
                    }
                }
            }
        }
    }
}

async fn recv_pty_opt(
    rx: &mut Option<broadcast::Receiver<crate::session::OutputChunk>>,
) -> Result<crate::session::OutputChunk, broadcast::error::RecvError> {
    match rx {
        Some(r) => r.recv().await,
        None => std::future::pending().await,
    }
}

async fn recv_block_opt(
    rx: &mut Option<broadcast::Receiver<crate::blocks::BlockEvent>>,
) -> Result<crate::blocks::BlockEvent, broadcast::error::RecvError> {
    match rx {
        Some(r) => r.recv().await,
        None => std::future::pending().await,
    }
}
