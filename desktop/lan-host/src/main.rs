use std::{
    collections::{HashMap, HashSet},
    env,
    net::{Ipv4Addr, SocketAddr, SocketAddrV4},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    Router,
    body::{Body, Bytes},
    extract::{
        ConnectInfo, Path, Request, State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use futures_util::{SinkExt, StreamExt};
use if_addrs::{IfAddr, get_if_addrs};
use serde::{Deserialize, Serialize};
use tokio::{sync::watch, task::JoinSet};

const DEFAULT_PORT: u16 = 8765;
const BOOTSTRAP_PORT: u16 = 8766;
const DEFAULT_ALLOWED_ORIGIN: &str = "https://eclyrics.web.app";
const MAX_VIEWERS: usize = 2;
const MAX_PROMPT_HTML_LENGTH: usize = 100_000;
const MAX_CONTROLLER_MESSAGE_LENGTH: usize = 512 * 1024;
const MAX_PROMPT_STATE_LENGTH: usize = 128 * 1024;
const MEDIA_CHUNK_LENGTH: usize = 128 * 1024;
const MAX_MEDIA_ASSET_LENGTH: usize = 64 * 1024 * 1024;
const MAX_FONT_ASSET_LENGTH: usize = 10 * 1024 * 1024;
const MAX_SESSION_MEDIA_LENGTH: usize = 128 * 1024 * 1024;
const MAX_SESSION_FONT_LENGTH: usize = 20 * 1024 * 1024;
const MAX_SESSION_TOTAL_ASSET_LENGTH: usize = MAX_SESSION_MEDIA_LENGTH + MAX_FONT_ASSET_LENGTH;
const MAX_ASSETS_PER_ROLE: usize = 2;
const UPLOAD_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
const AUTH_TIMEOUT: Duration = Duration::from_secs(5);
const CONTROLLER_TICKET_LIFETIME: Duration = Duration::from_secs(60);
const MAX_PENDING_CONTROLLER_TICKETS: usize = 64;
const BOOTSTRAP_HOST: &str = "127.0.0.1:8766";
const MAX_BOOTSTRAP_BODY_LENGTH: usize = 2;

#[derive(Clone)]
struct AppState {
    allowed_origins: Arc<HashSet<String>>,
    session: Arc<Mutex<Option<LiveSession>>>,
    controller_tickets: Arc<Mutex<HashMap<String, Instant>>>,
    local_subnet: Ipv4Subnet,
}

#[derive(Clone)]
struct BootstrapState {
    endpoints: Arc<Vec<String>>,
    controller: AppState,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Ipv4Subnet {
    network: Ipv4Addr,
    netmask: Ipv4Addr,
}

impl Ipv4Subnet {
    fn new(address: Ipv4Addr, netmask: Ipv4Addr) -> Self {
        Self {
            network: Ipv4Addr::from(u32::from(address) & u32::from(netmask)),
            netmask,
        }
    }

    fn contains(self, address: Ipv4Addr) -> bool {
        u32::from(address) & u32::from(self.netmask) == u32::from(self.network)
    }

    fn contains_socket(self, address: SocketAddr) -> bool {
        matches!(address, SocketAddr::V4(address) if self.contains(*address.ip()))
    }

    fn display(self) -> String {
        let mask = u32::from(self.netmask);
        let prefix_len = mask.leading_ones();
        let contiguous_mask = if prefix_len == 0 {
            0
        } else {
            u32::MAX << (32 - prefix_len)
        };
        if mask == contiguous_mask {
            format!("{}/{}", self.network, prefix_len)
        } else {
            format!("{}/{}", self.network, self.netmask)
        }
    }
}

#[derive(Clone, Copy)]
struct PrivateInterface {
    address: Ipv4Addr,
    subnet: Ipv4Subnet,
}

#[derive(Clone, Copy)]
struct ListenerConfig {
    address: SocketAddr,
    subnet: Ipv4Subnet,
}

struct HostOptions {
    bind_address: Option<SocketAddr>,
    allowed_origins: HashSet<String>,
}

struct LiveSession {
    token: String,
    current: serde_json::Value,
    active_viewers: usize,
    updates: watch::Sender<ServerEvent>,
    assets: HashMap<String, MediaAsset>,
    pending_upload: Option<PendingUpload>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
enum AssetRole {
    Media,
    Font,
}

impl AssetRole {
    fn as_str(self) -> &'static str {
        match self {
            Self::Media => "media",
            Self::Font => "font",
        }
    }

    fn max_length(self) -> usize {
        match self {
            Self::Media => MAX_MEDIA_ASSET_LENGTH,
            Self::Font => MAX_FONT_ASSET_LENGTH,
        }
    }
}

#[derive(Clone)]
struct MediaAsset {
    role: AssetRole,
    mime_type: String,
    bytes: Bytes,
}

struct PendingUpload {
    upload_id: String,
    owner_id: String,
    role: AssetRole,
    mime_type: String,
    expected_length: usize,
    next_sequence: u32,
    bytes: Vec<u8>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct TextPromptState {
    html: String,
    current_index: u32,
    top: f64,
    fs: f64,
    cw: f64,
    ls: String,
    lh: String,
    speed: f64,
    playing: bool,
    theme: String,
}

impl TextPromptState {
    fn empty() -> Self {
        Self {
            html: String::new(),
            current_index: 0,
            top: 0.0,
            fs: 138.0,
            cw: 1444.0,
            ls: "normal".to_string(),
            lh: "1.2em".to_string(),
            speed: 0.5,
            playing: false,
            theme: "lyrics".to_string(),
        }
    }

    fn is_valid(&self) -> bool {
        self.html.len() <= MAX_PROMPT_HTML_LENGTH
            && self.top.is_finite()
            && (-100_000.0..=2_000.0).contains(&self.top)
            && self.fs.is_finite()
            && (8.0..=500.0).contains(&self.fs)
            && self.cw.is_finite()
            && (100.0..=1_920.0).contains(&self.cw)
            && self.speed.is_finite()
            && (0.1..=6.5).contains(&self.speed)
            && valid_letter_spacing(&self.ls)
            && valid_line_height(&self.lh)
            && matches!(self.theme.as_str(), "lyrics" | "bw")
    }
}

fn valid_letter_spacing(value: &str) -> bool {
    if value == "normal" {
        return true;
    }
    let Some(number) = value.strip_suffix("px") else {
        return false;
    };
    valid_css_number(number, true) && value.len() <= 32
}

fn valid_line_height(value: &str) -> bool {
    ["px", "em", "%"].iter().any(|unit| {
        value
            .strip_suffix(unit)
            .is_some_and(|number| valid_css_number(number, false) && value.len() <= 32)
    })
}

fn valid_css_number(value: &str, allow_negative: bool) -> bool {
    let number = value.strip_prefix('-').unwrap_or(value);
    if (!allow_negative && number != value) || number.is_empty() {
        return false;
    }
    let mut decimal_points = 0;
    if !number.bytes().all(|byte| match byte {
        b'0'..=b'9' => true,
        b'.' => {
            decimal_points += 1;
            decimal_points == 1
        }
        _ => false,
    }) || number.starts_with('.')
        || number.ends_with('.')
    {
        return false;
    }
    value
        .parse::<f64>()
        .is_ok_and(|number| number.is_finite() && (allow_negative || number >= 0.0))
}

#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ServerEvent {
    Prompt { current: serde_json::Value },
    Revoked,
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum ControllerMessage {
    AuthenticateTicket {
        ticket: String,
    },
    Create,
    Update {
        current: serde_json::Value,
    },
    BeginUpload {
        upload_id: String,
        role: AssetRole,
        mime_type: String,
        length: u64,
    },
    CommitUpload {
        upload_id: String,
    },
    AbortUpload {
        upload_id: String,
    },
    Revoke,
}

#[tokio::main]
async fn main() {
    if let Err(error) = run().await {
        eprintln!("LAN share host stopped: {error}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), String> {
    let options = parse_args(env::args().skip(1))?;
    let explicit_bind = options.bind_address.is_some();
    let interfaces = private_interfaces()?;
    let listeners = resolve_listeners(options.bind_address, &interfaces)?;
    let mut allowed_origin_list: Vec<String> = options.allowed_origins.iter().cloned().collect();
    allowed_origin_list.sort();
    let allowed_origins = Arc::new(options.allowed_origins);
    let session = Arc::new(Mutex::new(None));
    let controller_tickets = Arc::new(Mutex::new(HashMap::new()));

    let mut servers = JoinSet::new();
    let mut started_listeners = 0;
    let mut endpoint_candidates = Vec::new();
    for listener_config in listeners {
        let listener = match tokio::net::TcpListener::bind(listener_config.address).await {
            Ok(listener) => listener,
            Err(error) => {
                let message = format!(
                    "could not listen on {} (subnet {}): {error}",
                    listener_config.address,
                    listener_config.subnet.display()
                );
                if explicit_bind {
                    return Err(message);
                }
                eprintln!("Skipped interface: {message}");
                continue;
            }
        };
        if started_listeners == 0 {
            println!("LAN prompt sharing helper is listening on:");
        }
        println!(
            "  {} (subnet {})",
            listener_config.address,
            listener_config.subnet.display()
        );
        started_listeners += 1;
        endpoint_candidates.push(format!("ws://{}", listener_config.address));
        let state = AppState {
            allowed_origins: allowed_origins.clone(),
            session: session.clone(),
            controller_tickets: controller_tickets.clone(),
            local_subnet: listener_config.subnet,
        };
        servers.spawn(async move {
            axum::serve(
                listener,
                app_for_state(state).into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
        });
    }
    if started_listeners == 0 {
        return Err("Could not listen on any detected RFC1918 IPv4 interface.".to_string());
    }

    let bootstrap_address = SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, BOOTSTRAP_PORT));
    let bootstrap_listener = tokio::net::TcpListener::bind(bootstrap_address)
        .await
        .map_err(|error| {
            format!("could not listen for browser connection on {bootstrap_address}: {error}")
        })?;
    let bootstrap_state = BootstrapState {
        endpoints: Arc::new(endpoint_candidates),
        controller: AppState {
            allowed_origins: allowed_origins.clone(),
            session,
            controller_tickets,
            // The bootstrap listener checks loopback directly; this subnet is
            // not used to authorize its controller WebSocket.
            local_subnet: Ipv4Subnet::new(Ipv4Addr::LOCALHOST, Ipv4Addr::new(255, 0, 0, 0)),
        },
    };
    servers.spawn(async move {
        axum::serve(
            bootstrap_listener,
            bootstrap_app(bootstrap_state).into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
    });

    println!(
        "Listening only on those private IPv4 interfaces; do not configure public port forwarding."
    );
    println!("Browser connection is available on this computer.");
    println!(
        "Allowed controller origins: {}",
        allowed_origin_list.join(", ")
    );
    println!("Open EC Lyrics in a browser on this computer to create a share link.");
    println!(
        "Keep this process running while viewers are connected. Ctrl+C stops the in-memory share."
    );

    match servers.join_next().await {
        Some(Ok(Ok(()))) => Err("LAN listener stopped unexpectedly".to_string()),
        Some(Ok(Err(error))) => Err(format!("LAN listener failed: {error}")),
        Some(Err(error)) => Err(format!("LAN listener task failed: {error}")),
        None => Err("no LAN listeners were started".to_string()),
    }
}

fn app_for_state(state: AppState) -> Router {
    Router::new()
        .route("/viewer/{token}/ws", get(viewer_upgrade))
        .route(
            "/viewer/{token}/media/{asset_id}",
            get(get_media).head(head_media).options(media_preflight),
        )
        .with_state(state)
}

fn bootstrap_app(state: BootstrapState) -> Router {
    Router::new()
        .route("/controller", get(bootstrap_controller_upgrade))
        .route(
            "/controller/bootstrap",
            post(issue_controller_ticket).options(bootstrap_preflight),
        )
        .layer(middleware::from_fn(add_no_store_header))
        .with_state(state)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BootstrapResponse {
    endpoints: Vec<String>,
    ticket: String,
    expires_in_ms: u64,
}

async fn issue_controller_ticket(
    ConnectInfo(remote_address): ConnectInfo<SocketAddr>,
    State(state): State<BootstrapState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !remote_address.ip().is_loopback() || !has_expected_bootstrap_host(&headers) {
        return bootstrap_response(
            StatusCode::FORBIDDEN,
            "Browser connection is not allowed.",
            None,
        );
    }
    let Some(origin) = allowed_bootstrap_origin(&headers, &state) else {
        return bootstrap_response(
            StatusCode::FORBIDDEN,
            "Browser origin is not allowed.",
            None,
        );
    };
    if !valid_bootstrap_body(&headers, &body) {
        return bootstrap_response(
            StatusCode::BAD_REQUEST,
            "The browser connection request is invalid.",
            Some(&origin),
        );
    }

    let ticket = match random_token() {
        Ok(ticket) => ticket,
        Err(_) => {
            return bootstrap_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not prepare a browser connection.",
                Some(&origin),
            );
        }
    };
    let now = Instant::now();
    {
        let mut tickets = state
            .controller
            .controller_tickets
            .lock()
            .expect("controller ticket mutex poisoned");
        tickets.retain(|_, expires_at| *expires_at > now);
        if tickets.len() >= MAX_PENDING_CONTROLLER_TICKETS {
            return bootstrap_response(
                StatusCode::TOO_MANY_REQUESTS,
                "Too many browser connections are waiting. Try again shortly.",
                Some(&origin),
            );
        }
        tickets.insert(ticket.clone(), now + CONTROLLER_TICKET_LIFETIME);
    }

    let payload = BootstrapResponse {
        endpoints: state.endpoints.as_ref().clone(),
        ticket,
        expires_in_ms: CONTROLLER_TICKET_LIFETIME.as_millis() as u64,
    };
    let mut response = axum::Json(payload).into_response();
    add_bootstrap_headers(response.headers_mut(), Some(&origin));
    response
}

async fn bootstrap_preflight(
    ConnectInfo(remote_address): ConnectInfo<SocketAddr>,
    State(state): State<BootstrapState>,
    headers: HeaderMap,
) -> Response {
    if !remote_address.ip().is_loopback() || !has_expected_bootstrap_host(&headers) {
        return bootstrap_response(
            StatusCode::FORBIDDEN,
            "Browser connection is not allowed.",
            None,
        );
    }
    let Some(origin) = allowed_bootstrap_origin(&headers, &state) else {
        return bootstrap_response(
            StatusCode::FORBIDDEN,
            "Browser origin is not allowed.",
            None,
        );
    };
    if headers
        .get(header::ACCESS_CONTROL_REQUEST_METHOD)
        .and_then(|value| value.to_str().ok())
        != Some("POST")
        || !requested_bootstrap_headers_are_allowed(&headers)
    {
        return bootstrap_response(
            StatusCode::FORBIDDEN,
            "Browser connection request is not allowed.",
            Some(&origin),
        );
    }

    let mut response = StatusCode::NO_CONTENT.into_response();
    add_bootstrap_headers(response.headers_mut(), Some(&origin));
    response.headers_mut().insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("POST"),
    );
    response.headers_mut().insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("content-type"),
    );
    response.headers_mut().insert(
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static("60"),
    );
    response
}

async fn bootstrap_controller_upgrade(
    ConnectInfo(remote_address): ConnectInfo<SocketAddr>,
    State(state): State<BootstrapState>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    if !remote_address.ip().is_loopback() || !has_expected_bootstrap_host(&headers) {
        return (StatusCode::FORBIDDEN, "Browser connection is not allowed.").into_response();
    }
    if allowed_bootstrap_origin(&headers, &state).is_none() {
        return (StatusCode::FORBIDDEN, "Browser origin is not allowed.").into_response();
    }
    upgrade
        .max_message_size(MAX_CONTROLLER_MESSAGE_LENGTH)
        .on_upgrade(move |socket| controller_socket(socket, state.controller))
        .into_response()
}

fn valid_bootstrap_body(headers: &HeaderMap, body: &Bytes) -> bool {
    body.len() == MAX_BOOTSTRAP_BODY_LENGTH
        && body.as_ref() == b"{}"
        && headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(';').next())
            .is_some_and(|content_type| {
                content_type.trim().eq_ignore_ascii_case("application/json")
            })
}

fn has_expected_bootstrap_host(headers: &HeaderMap) -> bool {
    headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        == Some(BOOTSTRAP_HOST)
}

fn allowed_bootstrap_origin(headers: &HeaderMap, state: &BootstrapState) -> Option<String> {
    let origin = headers.get(header::ORIGIN)?.to_str().ok()?;
    state
        .controller
        .allowed_origins
        .contains(origin)
        .then(|| origin.to_owned())
}

fn requested_bootstrap_headers_are_allowed(headers: &HeaderMap) -> bool {
    headers
        .get(header::ACCESS_CONTROL_REQUEST_HEADERS)
        .and_then(|value| value.to_str().ok())
        .is_none_or(|requested| {
            requested
                .split(',')
                .all(|header| header.trim().eq_ignore_ascii_case("content-type"))
        })
}

fn bootstrap_response(status: StatusCode, message: &str, origin: Option<&str>) -> Response {
    let mut response = (status, message.to_owned()).into_response();
    add_bootstrap_headers(response.headers_mut(), origin);
    response
}

fn add_bootstrap_headers(headers: &mut HeaderMap, origin: Option<&str>) {
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::VARY, HeaderValue::from_static("Origin"));
    if let Some(origin) = origin
        && let Ok(value) = HeaderValue::from_str(origin)
    {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, value);
    }
}

async fn add_no_store_header(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn parse_args(args: impl IntoIterator<Item = String>) -> Result<HostOptions, String> {
    let mut bind_address = None;
    let mut allowed_origins = HashSet::from([DEFAULT_ALLOWED_ORIGIN.to_owned()]);
    let mut args = args.into_iter();

    while let Some(argument) = args.next() {
        match argument.as_str() {
            "--bind" => {
                let value = args.next().ok_or("--bind needs an address")?;
                bind_address = Some(parse_private_bind_address(&value)?);
            }
            "--allow-origin" => {
                let value = args.next().ok_or("--allow-origin needs an exact origin")?;
                if !valid_origin_argument(&value) {
                    return Err(
                        "--allow-origin must be an exact HTTPS origin (or localhost/127.0.0.1 for local testing)".to_string(),
                    );
                }
                allowed_origins.insert(value);
            }
            "--help" | "-h" => {
                println!(
                    "Usage: ecllyrics-lan-share-host [--bind <private-ip>:<port>] [--allow-origin <exact-origin>]...\nWith no arguments, listens on each detected RFC1918 IPv4 interface at port 8765 and allows https://eclyrics.web.app."
                );
                std::process::exit(0);
            }
            other => return Err(format!("unknown argument: {other}")),
        }
    }

    Ok(HostOptions {
        bind_address,
        allowed_origins,
    })
}

fn valid_origin_argument(value: &str) -> bool {
    let Some((scheme, authority)) = value.split_once("://") else {
        return false;
    };
    if authority.is_empty()
        || authority
            .bytes()
            .any(|byte| byte.is_ascii_whitespace() || matches!(byte, b'/' | b'?' | b'#' | b'@'))
    {
        return false;
    }
    scheme == "https"
        || (scheme == "http"
            && (authority.starts_with("localhost:") || authority.starts_with("127.0.0.1:")))
}

fn private_interfaces() -> Result<Vec<PrivateInterface>, String> {
    let interfaces = get_if_addrs()
        .map_err(|error| format!("could not enumerate local network interfaces: {error}"))?;
    let mut private_interfaces = Vec::new();
    let mut seen_addresses = HashSet::new();

    for interface in interfaces {
        if let IfAddr::V4(address) = interface.addr
            && is_rfc1918_ipv4(address.ip)
            && seen_addresses.insert(address.ip)
        {
            private_interfaces.push(PrivateInterface {
                address: address.ip,
                subnet: Ipv4Subnet::new(address.ip, address.netmask),
            });
        }
    }

    if private_interfaces.is_empty() {
        return Err(
            "No RFC1918 IPv4 interface was found. Connect this PC to a private LAN and try again."
                .to_string(),
        );
    }
    Ok(private_interfaces)
}

fn resolve_listeners(
    bind_address: Option<SocketAddr>,
    interfaces: &[PrivateInterface],
) -> Result<Vec<ListenerConfig>, String> {
    match bind_address {
        Some(SocketAddr::V4(address)) => {
            let interface = interfaces
                .iter()
                .find(|interface| interface.address == *address.ip())
                .ok_or_else(|| {
                    format!(
                        "{} is not an RFC1918 IPv4 address assigned to a local interface",
                        address.ip()
                    )
                })?;
            Ok(vec![ListenerConfig {
                address: SocketAddr::V4(address),
                subnet: interface.subnet,
            }])
        }
        Some(SocketAddr::V6(_)) => Err(
            "--bind must use an RFC1918 private IPv4 address; IPv6 is not supported".to_string(),
        ),
        None => Ok(interfaces
            .iter()
            .map(|interface| ListenerConfig {
                address: SocketAddr::V4(SocketAddrV4::new(interface.address, DEFAULT_PORT)),
                subnet: interface.subnet,
            })
            .collect()),
    }
}

fn is_rfc1918_ipv4(address: Ipv4Addr) -> bool {
    let octets = address.octets();
    octets[0] == 10
        || (octets[0] == 172 && (16..=31).contains(&octets[1]))
        || (octets[0] == 192 && octets[1] == 168)
}

fn parse_private_bind_address(value: &str) -> Result<SocketAddr, String> {
    let address: SocketAddr = value
        .parse()
        .map_err(|_| "--bind must be a socket address such as 192.168.1.50:8765")?;
    let SocketAddr::V4(address) = address else {
        return Err(
            "--bind must use an RFC1918 private IPv4 address; IPv6 is not supported".to_string(),
        );
    };
    if !is_rfc1918_ipv4(*address.ip()) {
        return Err(
            "--bind must use an RFC1918 private IPv4 address; 0.0.0.0, loopback, and public addresses are not allowed".to_string(),
        );
    }
    if address.port() == 0 {
        return Err("--bind must use a non-zero port, such as 8765".to_string());
    }
    Ok(SocketAddr::V4(address))
}

fn random_token() -> Result<String, String> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes)
        .map_err(|error| format!("secure random generation failed: {error}"))?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn consume_controller_ticket(
    controller_tickets: &Mutex<HashMap<String, Instant>>,
    ticket: &str,
) -> bool {
    if ticket.len() != 64 || !ticket.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return false;
    }
    let now = Instant::now();
    let mut tickets = controller_tickets
        .lock()
        .expect("controller ticket mutex poisoned");
    tickets.retain(|_, expires_at| *expires_at > now);
    tickets.remove(ticket).is_some()
}

fn origin_is_allowed(headers: &HeaderMap, state: &AppState) -> bool {
    headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|origin| state.allowed_origins.contains(origin))
}

async fn controller_socket(mut socket: WebSocket, state: AppState) {
    let authentication_message = tokio::time::timeout(AUTH_TIMEOUT, socket.recv()).await;
    let authenticated = match authentication_message {
        Ok(Some(Ok(Message::Text(text)))) => {
            match serde_json::from_str::<ControllerMessage>(text.as_str()) {
                Ok(ControllerMessage::AuthenticateTicket { ticket }) => {
                    consume_controller_ticket(&state.controller_tickets, &ticket)
                }
                _ => false,
            }
        }
        _ => false,
    };
    if !authenticated {
        let _ = socket.send(Message::Close(None)).await;
        return;
    }
    let connection_id = match random_token() {
        Ok(value) => value,
        Err(_) => {
            let _ = socket.send(Message::Close(None)).await;
            return;
        }
    };
    let restored_session = {
        let session = state.session.lock().expect("session mutex poisoned");
        session
            .as_ref()
            .map(|session| (session.token.clone(), session.current.clone()))
    };
    let authenticated_message = match restored_session {
        Some((token, current)) => serde_json::json!({
            "type": "authenticated",
            "active": true,
            "token": token,
            "current": current
        }),
        None => serde_json::json!({ "type": "authenticated", "active": false }),
    };
    if socket
        .send(json_message(authenticated_message))
        .await
        .is_err()
    {
        return;
    }

    loop {
        let pending_upload = pending_upload_for_owner(&state, &connection_id);
        let incoming = if let Some(upload_id) = pending_upload {
            match tokio::time::timeout(UPLOAD_IDLE_TIMEOUT, socket.recv()).await {
                Ok(incoming) => incoming,
                Err(_) => {
                    discard_pending_upload(&state, &connection_id);
                    send_upload_error(
                        &mut socket,
                        &upload_id,
                        "Media upload timed out. Start the upload again.",
                    )
                    .await;
                    continue;
                }
            }
        } else {
            socket.recv().await
        };
        let Some(message) = incoming else { break };
        let text = match message {
            Ok(Message::Text(text)) => text,
            Ok(Message::Binary(bytes)) => {
                if let Err((upload_id, reason)) =
                    append_upload_chunk(&state, &connection_id, &bytes)
                {
                    send_upload_error(&mut socket, &upload_id, reason).await;
                }
                continue;
            }
            Ok(Message::Close(_)) | Err(_) => break,
            _ => continue,
        };
        if text.len() > MAX_CONTROLLER_MESSAGE_LENGTH {
            send_error(&mut socket, "Prompt state is too large to share.").await;
            continue;
        }
        let Ok(command) = serde_json::from_str::<ControllerMessage>(text.as_str()) else {
            let _ = socket
                .send(json_message(serde_json::json!({
                    "type": "error",
                    "message": "Invalid command."
                })))
                .await;
            continue;
        };

        match command {
            ControllerMessage::AuthenticateTicket { .. } => {
                let _ = socket.send(Message::Close(None)).await;
                break;
            }
            ControllerMessage::Create => create_session(&mut socket, &state).await,
            ControllerMessage::Update { current } => {
                update_session(&mut socket, &state, current).await
            }
            ControllerMessage::BeginUpload {
                upload_id,
                role,
                mime_type,
                length,
            } => {
                begin_upload(
                    &mut socket,
                    &state,
                    &connection_id,
                    upload_id,
                    role,
                    mime_type,
                    length,
                )
                .await;
            }
            ControllerMessage::CommitUpload { upload_id } => {
                commit_upload(&mut socket, &state, &connection_id, upload_id).await;
            }
            ControllerMessage::AbortUpload { upload_id } => {
                abort_upload(&mut socket, &state, &connection_id, upload_id).await;
            }
            ControllerMessage::Revoke => revoke_session(&mut socket, &state).await,
        }
    }
    discard_pending_upload(&state, &connection_id);
}

async fn create_session(socket: &mut WebSocket, state: &AppState) {
    let token = match random_token() {
        Ok(token) => token,
        Err(_) => {
            send_error(socket, "Could not create a secure share link.").await;
            return;
        }
    };
    let initial_state = serde_json::to_value(TextPromptState::empty())
        .expect("serializing the empty text state cannot fail");
    let (updates, _) = watch::channel(ServerEvent::Prompt {
        current: initial_state.clone(),
    });
    let created = {
        let mut session = state.session.lock().expect("session mutex poisoned");
        if session.is_some() {
            false
        } else {
            *session = Some(LiveSession {
                token: token.clone(),
                current: initial_state,
                active_viewers: 0,
                updates,
                assets: HashMap::new(),
                pending_upload: None,
            });
            true
        }
    };
    if !created {
        send_error(
            socket,
            "A share is already active. Revoke it before creating another.",
        )
        .await;
        return;
    }
    let _ = socket
        .send(json_message(serde_json::json!({
            "type": "created",
            "token": token
        })))
        .await;
}

async fn update_session(socket: &mut WebSocket, state: &AppState, current: serde_json::Value) {
    let updated = {
        let mut session = state.session.lock().expect("session mutex poisoned");
        if let Some(session) = session.as_mut() {
            if !valid_prompt_state(&current, &session.assets) {
                Some(false)
            } else {
                let referenced_assets = referenced_asset_ids(&current);
                session.current = current.clone();
                session
                    .assets
                    .retain(|asset_id, _| referenced_assets.contains(asset_id));
                session
                    .updates
                    .send_replace(ServerEvent::Prompt { current });
                Some(true)
            }
        } else {
            None
        }
    };
    match updated {
        Some(true) => {}
        Some(false) => {
            send_error(
                socket,
                "Prompt state is invalid, too large, or references missing media.",
            )
            .await;
        }
        None => send_error(socket, "Create a share before sending prompt state.").await,
    };
}

async fn begin_upload(
    socket: &mut WebSocket,
    state: &AppState,
    owner_id: &str,
    upload_id: String,
    role: AssetRole,
    mime_type: String,
    length: u64,
) {
    if !is_token(&upload_id) {
        send_error(socket, "Media upload identifier is invalid.").await;
        return;
    }
    let Ok(length) = usize::try_from(length) else {
        send_upload_error(socket, &upload_id, "Media file is too large to share.").await;
        return;
    };
    if length == 0 || length > role.max_length() {
        send_upload_error(
            socket,
            &upload_id,
            if role == AssetRole::Font {
                "Custom fonts must be between 1 byte and 10 MiB."
            } else {
                "Shared media must be between 1 byte and 64 MiB."
            },
        )
        .await;
        return;
    }
    if !allowed_asset_mime(role, &mime_type) {
        send_upload_error(socket, &upload_id, "This media type cannot be shared.").await;
        return;
    }

    let result = {
        let mut session = state.session.lock().expect("session mutex poisoned");
        match session.as_mut() {
            None => Err("Create a share before uploading media."),
            Some(session) if session.pending_upload.is_some() => {
                Err("Another media upload is already in progress.")
            }
            Some(session) => {
                let role_assets: Vec<&MediaAsset> = session
                    .assets
                    .values()
                    .filter(|asset| asset.role == role)
                    .collect();
                let current_role_bytes: usize =
                    role_assets.iter().map(|asset| asset.bytes.len()).sum();
                let current_count = role_assets.len();
                let current_total_bytes: usize =
                    session.assets.values().map(|asset| asset.bytes.len()).sum();
                let role_memory_limit = match role {
                    AssetRole::Media => MAX_SESSION_MEDIA_LENGTH,
                    AssetRole::Font => MAX_SESSION_FONT_LENGTH,
                };
                if current_count >= MAX_ASSETS_PER_ROLE {
                    Err("Finish the current prompt update before uploading replacement media.")
                } else if current_role_bytes.saturating_add(length) > role_memory_limit {
                    Err(
                        "There is not enough in-memory space for this replacement. Clear the current prompt media and try again.",
                    )
                } else if current_total_bytes.saturating_add(length)
                    > MAX_SESSION_TOTAL_ASSET_LENGTH
                {
                    Err(
                        "There is not enough in-memory space for this media update. Send the current prompt state, then try again.",
                    )
                } else {
                    let mut bytes = Vec::new();
                    if bytes.try_reserve_exact(length).is_err() {
                        Err("The helper could not allocate memory for this media upload.")
                    } else {
                        session.pending_upload = Some(PendingUpload {
                            upload_id: upload_id.clone(),
                            owner_id: owner_id.to_owned(),
                            role,
                            mime_type: mime_type.clone(),
                            expected_length: length,
                            next_sequence: 0,
                            bytes,
                        });
                        Ok(())
                    }
                }
            }
        }
    };
    if let Err(reason) = result {
        send_upload_error(socket, &upload_id, reason).await;
        return;
    }
    let _ = socket
        .send(json_message(serde_json::json!({
            "type": "asset_ready",
            "uploadId": upload_id,
            "chunkLength": MEDIA_CHUNK_LENGTH
        })))
        .await;
}

fn append_upload_chunk(
    state: &AppState,
    owner_id: &str,
    message: &Bytes,
) -> Result<(), (String, &'static str)> {
    let mut session = state.session.lock().expect("session mutex poisoned");
    let Some(session) = session.as_mut() else {
        return Err((String::new(), "The share ended during media upload."));
    };
    let Some(pending) = session.pending_upload.as_mut() else {
        return Err((String::new(), "No media upload is waiting for data."));
    };
    let upload_id = pending.upload_id.clone();
    if pending.owner_id != owner_id {
        return Err((
            String::new(),
            "Another controller owns the current media upload.",
        ));
    }
    let failure = if message.len() < 5 || message.len() > MEDIA_CHUNK_LENGTH + 4 {
        Some("A media chunk has an invalid size.")
    } else {
        let sequence = u32::from_be_bytes(message[..4].try_into().expect("four-byte prefix"));
        let chunk = &message[4..];
        if sequence != pending.next_sequence {
            Some("Media chunks arrived out of order. Start the upload again.")
        } else if pending.bytes.len().saturating_add(chunk.len()) > pending.expected_length {
            Some("Media upload exceeded its declared length.")
        } else if let Some(next_sequence) = pending.next_sequence.checked_add(1) {
            pending.bytes.extend_from_slice(chunk);
            pending.next_sequence = next_sequence;
            None
        } else {
            Some("Media upload contains too many chunks.")
        }
    };
    if let Some(reason) = failure {
        session.pending_upload = None;
        Err((upload_id, reason))
    } else {
        Ok(())
    }
}

async fn commit_upload(
    socket: &mut WebSocket,
    state: &AppState,
    owner_id: &str,
    upload_id: String,
) {
    let asset_id = match random_token() {
        Ok(value) => value,
        Err(_) => {
            send_upload_error(
                socket,
                &upload_id,
                "Could not create a secure media address.",
            )
            .await;
            discard_pending_upload(state, owner_id);
            return;
        }
    };
    let committed = {
        let mut session = state.session.lock().expect("session mutex poisoned");
        match session.as_mut() {
            None => Err("The share ended during media upload.".to_owned()),
            Some(session) => {
                let pending_status = session.pending_upload.as_ref().map(|pending| {
                    (
                        pending.owner_id == owner_id && pending.upload_id == upload_id,
                        pending.bytes.len(),
                        pending.expected_length,
                    )
                });
                match pending_status {
                    None => Err("No media upload is waiting to commit.".to_owned()),
                    Some((false, _, _)) => {
                        Err("This controller does not own that upload.".to_owned())
                    }
                    Some((true, actual, expected)) if actual != expected => {
                        session.pending_upload = None;
                        Err(format!(
                            "Media upload ended early ({actual} of {expected} bytes). Start it again."
                        ))
                    }
                    Some((true, _, _)) => {
                        let pending = session.pending_upload.take().expect("checked above");
                        let role = pending.role;
                        let mime_type = pending.mime_type;
                        let length = pending.bytes.len();
                        session.assets.insert(
                            asset_id.clone(),
                            MediaAsset {
                                role,
                                mime_type: mime_type.clone(),
                                bytes: Bytes::from(pending.bytes),
                            },
                        );
                        Ok((role, mime_type, length))
                    }
                }
            }
        }
    };
    match committed {
        Ok((role, mime_type, length)) => {
            let _ = socket
                .send(json_message(serde_json::json!({
                    "type": "asset_committed",
                    "uploadId": upload_id,
                    "assetId": asset_id,
                    "role": role.as_str(),
                    "mimeType": mime_type,
                    "length": length
                })))
                .await;
        }
        Err(reason) => send_upload_error(socket, &upload_id, &reason).await,
    }
}

async fn abort_upload(socket: &mut WebSocket, state: &AppState, owner_id: &str, upload_id: String) {
    let aborted = {
        let mut session = state.session.lock().expect("session mutex poisoned");
        session.as_mut().is_some_and(|session| {
            if session.pending_upload.as_ref().is_some_and(|pending| {
                pending.owner_id == owner_id && pending.upload_id == upload_id
            }) {
                session.pending_upload = None;
                true
            } else {
                false
            }
        })
    };
    if aborted {
        let _ = socket
            .send(json_message(serde_json::json!({
                "type": "upload_aborted",
                "uploadId": upload_id
            })))
            .await;
    } else {
        send_upload_error(socket, &upload_id, "That media upload is no longer active.").await;
    }
}

fn pending_upload_for_owner(state: &AppState, owner_id: &str) -> Option<String> {
    state
        .session
        .lock()
        .expect("session mutex poisoned")
        .as_ref()
        .and_then(|session| session.pending_upload.as_ref())
        .filter(|pending| pending.owner_id == owner_id)
        .map(|pending| pending.upload_id.clone())
}

fn discard_pending_upload(state: &AppState, owner_id: &str) {
    let mut session = state.session.lock().expect("session mutex poisoned");
    if let Some(session) = session.as_mut()
        && session
            .pending_upload
            .as_ref()
            .is_some_and(|pending| pending.owner_id == owner_id)
    {
        session.pending_upload = None;
    }
}

fn is_token(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn allowed_asset_mime(role: AssetRole, mime_type: &str) -> bool {
    match role {
        AssetRole::Media => matches!(
            mime_type,
            "image/avif"
                | "image/bmp"
                | "image/gif"
                | "image/jpeg"
                | "image/png"
                | "image/webp"
                | "video/mp4"
                | "video/ogg"
                | "video/quicktime"
                | "video/webm"
        ),
        AssetRole::Font => matches!(
            mime_type,
            "font/otf"
                | "font/ttf"
                | "font/woff"
                | "font/woff2"
                | "application/font-woff"
                | "application/vnd.ms-opentype"
                | "application/x-font-opentype"
                | "application/x-font-ttf"
                | "application/octet-stream"
        ),
    }
}

fn valid_prompt_state(current: &serde_json::Value, assets: &HashMap<String, MediaAsset>) -> bool {
    if current.get("html").is_some() {
        return serde_json::from_value::<TextPromptState>(current.clone())
            .is_ok_and(|state| state.is_valid());
    }
    let Ok(encoded) = serde_json::to_vec(current) else {
        return false;
    };
    if encoded.len() > MAX_PROMPT_STATE_LENGTH {
        return false;
    }
    match current.get("kind").and_then(serde_json::Value::as_str) {
        Some("image") => {
            media_reference_is_valid(current, "mediaAssetId", AssetRole::Media, assets)
        }
        Some("video") => {
            optional_media_reference_is_valid(current, "mediaAssetId", AssetRole::Media, assets)
                && optional_media_reference_is_valid(
                    current,
                    "fontAssetId",
                    AssetRole::Font,
                    assets,
                )
        }
        _ => false,
    }
}

fn media_reference_is_valid(
    current: &serde_json::Value,
    field: &str,
    role: AssetRole,
    assets: &HashMap<String, MediaAsset>,
) -> bool {
    current
        .get(field)
        .and_then(serde_json::Value::as_str)
        .filter(|asset_id| is_token(asset_id))
        .and_then(|asset_id| assets.get(asset_id))
        .is_some_and(|asset| asset.role == role)
}

fn optional_media_reference_is_valid(
    current: &serde_json::Value,
    field: &str,
    role: AssetRole,
    assets: &HashMap<String, MediaAsset>,
) -> bool {
    match current.get(field) {
        None | Some(serde_json::Value::Null) => true,
        Some(_) => media_reference_is_valid(current, field, role, assets),
    }
}

fn referenced_asset_ids(current: &serde_json::Value) -> HashSet<String> {
    if current.get("html").is_some() {
        return HashSet::new();
    }
    ["mediaAssetId", "fontAssetId"]
        .into_iter()
        .filter_map(|field| current.get(field).and_then(serde_json::Value::as_str))
        .filter(|asset_id| is_token(asset_id))
        .map(str::to_owned)
        .collect()
}

async fn send_upload_error(socket: &mut WebSocket, upload_id: &str, message: &str) {
    let _ = socket
        .send(json_message(serde_json::json!({
            "type": "error",
            "uploadId": upload_id,
            "message": message
        })))
        .await;
}

async fn revoke_session(socket: &mut WebSocket, state: &AppState) {
    let revoked_session = {
        let mut session = state.session.lock().expect("session mutex poisoned");
        session.take()
    };
    let Some(mut revoked_session) = revoked_session else {
        send_error(socket, "There is no active share to revoke.").await;
        return;
    };
    revoked_session.current = serde_json::Value::Null;
    revoked_session.assets.clear();
    revoked_session.pending_upload = None;
    let _ = revoked_session.updates.send(ServerEvent::Revoked);
    let _ = socket
        .send(json_message(serde_json::json!({ "type": "revoked" })))
        .await;
}

async fn send_error(socket: &mut WebSocket, message: &str) {
    let _ = socket
        .send(json_message(serde_json::json!({
            "type": "error",
            "message": message
        })))
        .await;
}

async fn get_media(
    Path((token, asset_id)): Path<(String, String)>,
    ConnectInfo(remote_address): ConnectInfo<SocketAddr>,
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Response {
    serve_media(&state, &token, &asset_id, remote_address, &headers, false)
}

async fn head_media(
    Path((token, asset_id)): Path<(String, String)>,
    ConnectInfo(remote_address): ConnectInfo<SocketAddr>,
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Response {
    serve_media(&state, &token, &asset_id, remote_address, &headers, true)
}

async fn media_preflight(
    Path((token, asset_id)): Path<(String, String)>,
    ConnectInfo(remote_address): ConnectInfo<SocketAddr>,
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Response {
    let Ok(origin) = authorized_media_origin(&state, remote_address, &headers) else {
        return (
            StatusCode::FORBIDDEN,
            "Media origin or subnet is not allowed.",
        )
            .into_response();
    };
    if !is_token(&token) || !is_token(&asset_id) {
        return (StatusCode::NOT_FOUND, "Media not found.").into_response();
    }
    let asset_exists = state
        .session
        .lock()
        .expect("session mutex poisoned")
        .as_ref()
        .filter(|session| session.token == token)
        .is_some_and(|session| session.assets.contains_key(&asset_id));
    if !asset_exists {
        return (StatusCode::NOT_FOUND, "Media not found.").into_response();
    }
    let requested_method = headers
        .get("access-control-request-method")
        .and_then(|value| value.to_str().ok());
    if !matches!(requested_method, Some("GET" | "HEAD")) {
        return (
            StatusCode::METHOD_NOT_ALLOWED,
            "Only GET and HEAD are allowed.",
        )
            .into_response();
    }
    let requested_headers = headers
        .get("access-control-request-headers")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    if !requested_headers
        .split(',')
        .map(str::trim)
        .all(|name| name.is_empty() || name.eq_ignore_ascii_case("range"))
    {
        return (
            StatusCode::FORBIDDEN,
            "Requested media headers are not allowed.",
        )
            .into_response();
    }
    let mut response = StatusCode::NO_CONTENT.into_response();
    add_media_cors_headers(&mut response, &origin);
    set_response_header(&mut response, "cache-control", "no-store");
    set_response_header(
        &mut response,
        "access-control-allow-methods",
        "GET, HEAD, OPTIONS",
    );
    if !requested_headers.is_empty() {
        set_response_header(&mut response, "access-control-allow-headers", "Range");
    }
    set_response_header(&mut response, "access-control-max-age", "600");
    set_response_header(
        &mut response,
        "vary",
        "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
    );
    response
}

fn serve_media(
    state: &AppState,
    token: &str,
    asset_id: &str,
    remote_address: SocketAddr,
    headers: &HeaderMap,
    is_head: bool,
) -> Response {
    let Ok(origin) = authorized_media_origin(state, remote_address, headers) else {
        return (
            StatusCode::FORBIDDEN,
            "Media origin or subnet is not allowed.",
        )
            .into_response();
    };
    if !is_token(token) || !is_token(asset_id) {
        return (StatusCode::NOT_FOUND, "Media not found.").into_response();
    }
    let asset = {
        let session = state.session.lock().expect("session mutex poisoned");
        session
            .as_ref()
            .filter(|session| session.token == token)
            .and_then(|session| session.assets.get(asset_id))
            .cloned()
    };
    let Some(asset) = asset else {
        let mut response = (StatusCode::NOT_FOUND, "Media not found.").into_response();
        add_media_cors_headers(&mut response, &origin);
        return response;
    };
    let length = asset.bytes.len();
    let range = match parse_byte_range(headers, length) {
        Ok(range) => range,
        Err(()) => {
            let mut response = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
            add_media_response_headers(&mut response, &origin, &asset, length, None);
            set_response_header(&mut response, "content-length", "0");
            set_response_header(&mut response, "content-range", &format!("bytes */{length}"));
            return response;
        }
    };
    let content_range = range
        .as_ref()
        .map(|range| (range.start, range.end - 1, length));
    let (status, body_range, response_length) = match range.clone() {
        Some(range) => (
            StatusCode::PARTIAL_CONTENT,
            range.clone(),
            range.end - range.start,
        ),
        None => (StatusCode::OK, 0..length, length),
    };
    let mut response = Response::new(if is_head {
        Body::empty()
    } else {
        Body::from(asset.bytes.slice(body_range.clone()))
    });
    *response.status_mut() = status;
    add_media_response_headers(
        &mut response,
        &origin,
        &asset,
        response_length,
        content_range,
    );
    response
}

fn authorized_media_origin(
    state: &AppState,
    remote_address: SocketAddr,
    headers: &HeaderMap,
) -> Result<String, ()> {
    if !state.local_subnet.contains_socket(remote_address) {
        return Err(());
    }
    let origin = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .filter(|origin| state.allowed_origins.contains(*origin))
        .ok_or(())?;
    Ok(origin.to_owned())
}

fn add_media_response_headers(
    response: &mut Response,
    origin: &str,
    asset: &MediaAsset,
    content_length: usize,
    content_range: Option<(usize, usize, usize)>,
) {
    add_media_cors_headers(response, origin);
    set_response_header(response, "cache-control", "no-store");
    set_response_header(response, "x-content-type-options", "nosniff");
    set_response_header(response, "accept-ranges", "bytes");
    set_response_header(response, "content-type", &asset.mime_type);
    set_response_header(response, "content-length", &content_length.to_string());
    if let Some((start, end, total)) = content_range {
        set_response_header(
            response,
            "content-range",
            &format!("bytes {start}-{end}/{total}"),
        );
    }
}

fn add_media_cors_headers(response: &mut Response, origin: &str) {
    set_response_header(response, "access-control-allow-origin", origin);
    set_response_header(
        response,
        "access-control-expose-headers",
        "Accept-Ranges, Content-Length, Content-Range, Content-Type",
    );
    set_response_header(response, "vary", "Origin");
}

fn set_response_header(response: &mut Response, name: &'static str, value: &str) {
    if let Ok(value) = HeaderValue::from_str(value) {
        response
            .headers_mut()
            .insert(header::HeaderName::from_static(name), value);
    }
}

fn parse_byte_range(
    headers: &HeaderMap,
    length: usize,
) -> Result<Option<std::ops::Range<usize>>, ()> {
    let Some(value) = headers.get(header::RANGE) else {
        return Ok(None);
    };
    let value = value.to_str().map_err(|_| ())?;
    let range = value.strip_prefix("bytes=").ok_or(())?;
    if range.contains(',') {
        return Err(());
    }
    let (start, end) = range.split_once('-').ok_or(())?;
    if start.is_empty() {
        let suffix = end.parse::<usize>().map_err(|_| ())?;
        if suffix == 0 || length == 0 {
            return Err(());
        }
        let selected = suffix.min(length);
        return Ok(Some(length - selected..length));
    }
    let start = start.parse::<usize>().map_err(|_| ())?;
    if start >= length {
        return Err(());
    }
    let end = if end.is_empty() {
        length - 1
    } else {
        end.parse::<usize>().map_err(|_| ())?.min(length - 1)
    };
    if end < start {
        return Err(());
    }
    Ok(Some(start..end + 1))
}

async fn viewer_upgrade(
    Path(token): Path<String>,
    ConnectInfo(remote_address): ConnectInfo<SocketAddr>,
    State(state): State<AppState>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Response {
    if !state.local_subnet.contains_socket(remote_address) {
        return (
            StatusCode::FORBIDDEN,
            "Viewer must be on this private subnet.",
        )
            .into_response();
    }
    if !origin_is_allowed(&headers, &state) {
        return (StatusCode::FORBIDDEN, "Viewer origin is not allowed.").into_response();
    }
    if token.len() != 64 || !token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return (StatusCode::NOT_FOUND, "Share link not found.").into_response();
    }
    upgrade
        .max_message_size(1024)
        .on_upgrade(move |socket| viewer_socket(socket, state, token))
        .into_response()
}

async fn viewer_socket(mut socket: WebSocket, state: AppState, token: String) {
    enum Admission {
        Accepted(serde_json::Value, watch::Receiver<ServerEvent>),
        Denied(&'static str),
    }

    let admission = {
        let mut session_guard = state.session.lock().expect("session mutex poisoned");
        match session_guard.as_mut() {
            None => Admission::Denied("unavailable"),
            Some(session) if session.token != token => Admission::Denied("unavailable"),
            Some(session) if session.active_viewers >= MAX_VIEWERS => Admission::Denied("full"),
            Some(session) => {
                session.active_viewers += 1;
                Admission::Accepted(session.current.clone(), session.updates.subscribe())
            }
        }
    };
    let (initial_state, mut updates) = match admission {
        Admission::Accepted(current, updates) => (current, updates),
        Admission::Denied(event) => {
            let _ = socket
                .send(json_message(serde_json::json!({ "type": event })))
                .await;
            let _ = socket.send(Message::Close(None)).await;
            return;
        }
    };

    let (mut sender, mut receiver) = socket.split();
    if sender
        .send(json_message(serde_json::json!({
            "type": "prompt",
            "current": initial_state
        })))
        .await
        .is_err()
    {
        release_viewer(&state, &token);
        return;
    }

    let (outbound_tx, mut outbound_rx) = tokio::sync::mpsc::channel::<Message>(8);
    let send_task = tokio::spawn(async move {
        while let Some(message) = outbound_rx.recv().await {
            let is_close = matches!(message, Message::Close(_));
            if sender.send(message).await.is_err() {
                break;
            }
            if is_close {
                break;
            }
        }
    });
    let event_tx = outbound_tx.clone();
    let event_task = tokio::spawn(async move {
        while updates.changed().await.is_ok() {
            let event = updates.borrow_and_update().clone();
            let is_revoked = matches!(event, ServerEvent::Revoked);
            let Ok(encoded) = serde_json::to_string(&event) else {
                continue;
            };
            if event_tx.send(Message::Text(encoded.into())).await.is_err() {
                break;
            }
            if is_revoked {
                let _ = event_tx.send(Message::Close(None)).await;
                break;
            }
        }
    });

    let mut last_pong = Instant::now();
    let mut heartbeat = tokio::time::interval_at(
        tokio::time::Instant::now() + Duration::from_secs(15),
        Duration::from_secs(15),
    );
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            message = receiver.next() => match message {
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                Some(Ok(Message::Pong(_))) => last_pong = Instant::now(),
                Some(Ok(Message::Ping(payload))) => {
                    if outbound_tx.send(Message::Pong(payload)).await.is_err() {
                        break;
                    }
                }
                _ => {}
            },
            _ = heartbeat.tick() => {
                if last_pong.elapsed() > Duration::from_secs(45) {
                    break;
                }
                if outbound_tx.send(Message::Ping(Vec::new().into())).await.is_err() {
                    break;
                }
            }
        }
    }

    event_task.abort();
    send_task.abort();
    release_viewer(&state, &token);
}

fn release_viewer(state: &AppState, token: &str) {
    let mut session = state.session.lock().expect("session mutex poisoned");
    if let Some(session) = session.as_mut()
        && session.token == token
    {
        session.active_viewers = session.active_viewers.saturating_sub(1);
    }
}

fn json_message(value: serde_json::Value) -> Message {
    Message::Text(value.to_string().into())
}

#[cfg(test)]
mod tests;
