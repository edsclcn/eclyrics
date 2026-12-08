use std::{
    collections::{HashMap, HashSet},
    net::{Ipv4Addr, SocketAddr},
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    body::{Bytes, to_bytes},
    extract::{ConnectInfo, State},
    http::{HeaderMap, HeaderValue, header},
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::io::{Read, Write};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{
        client::IntoClientRequest,
        http::{StatusCode, header::ORIGIN},
        protocol::Message,
    },
};

use super::{
    AppState, AssetRole, BOOTSTRAP_HOST, BootstrapState, CONTROLLER_TICKET_LIFETIME,
    DEFAULT_ALLOWED_ORIGIN, DEFAULT_PORT, Ipv4Subnet, MAX_BOOTSTRAP_BODY_LENGTH,
    MAX_FONT_ASSET_LENGTH, MAX_MEDIA_ASSET_LENGTH, MAX_PENDING_CONTROLLER_TICKETS,
    MAX_PROMPT_HTML_LENGTH, MEDIA_CHUNK_LENGTH, MediaAsset, PrivateInterface, app_for_state,
    bootstrap_app, bootstrap_preflight, consume_controller_ticket, issue_controller_ticket,
    parse_args, parse_private_bind_address, random_token, resolve_listeners,
};

const TEST_ORIGIN: &str = "https://lyrics.example";
const TIMEOUT: Duration = Duration::from_secs(3);

type TestSocket = WebSocketStream<MaybeTlsStream<TcpStream>>;

struct HttpResponse {
    status: StatusCode,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

#[test]
fn private_bind_parser_accepts_rfc1918_ipv4() {
    for value in [
        "10.0.0.5:8765",
        "172.16.0.5:8765",
        "172.31.255.250:8765",
        "192.168.1.50:8765",
    ] {
        assert_eq!(
            parse_private_bind_address(value).unwrap().to_string(),
            value,
            "should accept {value}"
        );
    }
}

#[test]
fn private_bind_parser_rejects_non_private_or_invalid_addresses() {
    for value in [
        "0.0.0.0:8765",
        "8.8.8.8:8765",
        "127.0.0.1:8765",
        "192.168.1.50:0",
        "[fd00::1]:8765",
        "192.168.1.50",
    ] {
        assert!(
            parse_private_bind_address(value).is_err(),
            "should reject {value}"
        );
    }
}

#[test]
fn no_arguments_keep_default_origin_and_select_each_private_interface() {
    let options = parse_args(Vec::<String>::new()).expect("no arguments use defaults");
    assert!(options.bind_address.is_none());
    assert_eq!(
        options.allowed_origins,
        HashSet::from([DEFAULT_ALLOWED_ORIGIN.to_owned()])
    );

    let interfaces = [
        private_interface("192.168.20.14", "255.255.255.0"),
        private_interface("10.24.8.6", "255.255.0.0"),
    ];
    let listeners = resolve_listeners(options.bind_address, &interfaces)
        .expect("the helper should select each private interface");
    assert_eq!(listeners.len(), interfaces.len());
    assert_eq!(
        listeners[0].address,
        "192.168.20.14:8765".parse::<SocketAddr>().unwrap()
    );
    assert_eq!(listeners[0].subnet.display(), "192.168.20.0/24");
    assert_eq!(
        listeners[1].address,
        "10.24.8.6:8765".parse::<SocketAddr>().unwrap()
    );
    assert_eq!(listeners[1].subnet.display(), "10.24.0.0/16");
    assert!(
        listeners
            .iter()
            .all(|listener| listener.address.port() == DEFAULT_PORT)
    );
}

#[test]
fn explicit_bind_selects_only_an_address_assigned_to_a_private_interface() {
    let options = parse_args(
        [
            "--bind",
            "10.24.8.6:9000",
            "--allow-origin",
            "https://lyrics.example",
        ]
        .into_iter()
        .map(str::to_owned),
    )
    .expect("a valid interface and origin should parse");
    assert_eq!(
        options.allowed_origins,
        HashSet::from([DEFAULT_ALLOWED_ORIGIN.to_owned(), TEST_ORIGIN.to_owned(),])
    );
    let interfaces = [
        private_interface("192.168.20.14", "255.255.255.0"),
        private_interface("10.24.8.6", "255.255.0.0"),
    ];
    let listeners = resolve_listeners(options.bind_address, &interfaces).unwrap();
    assert_eq!(listeners.len(), 1);
    assert_eq!(
        listeners[0].address,
        "10.24.8.6:9000".parse::<SocketAddr>().unwrap()
    );
    assert_eq!(listeners[0].subnet.display(), "10.24.0.0/16");
    assert!(resolve_listeners(Some("10.24.8.99:9000".parse().unwrap()), &interfaces).is_err());
}

#[test]
fn ipv4_subnet_membership_uses_the_actual_netmask() {
    let subnet = Ipv4Subnet::new(
        "192.168.20.14".parse().unwrap(),
        "255.255.255.0".parse().unwrap(),
    );
    assert_eq!(subnet.display(), "192.168.20.0/24");
    assert!(subnet.contains("192.168.20.1".parse().unwrap()));
    assert!(subnet.contains("192.168.20.254".parse().unwrap()));
    assert!(!subnet.contains("192.168.21.1".parse().unwrap()));
    assert!(!subnet.contains_socket("127.0.0.1:52340".parse().unwrap()));
}

fn private_interface(address: &str, netmask: &str) -> PrivateInterface {
    let address: Ipv4Addr = address.parse().unwrap();
    let netmask: Ipv4Addr = netmask.parse().unwrap();
    PrivateInterface {
        address,
        subnet: Ipv4Subnet::new(address, netmask),
    }
}

#[test]
fn random_token_is_64_lowercase_hex_characters() {
    let token = random_token().expect("secure random token should be generated");
    assert_eq!(token.len(), 64);
    assert!(
        token
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    );
}

fn test_state(local_subnet: Ipv4Subnet) -> AppState {
    AppState {
        allowed_origins: Arc::new(HashSet::from([TEST_ORIGIN.to_owned()])),
        session: Arc::new(Mutex::new(None)),
        controller_tickets: Arc::new(Mutex::new(HashMap::new())),
        local_subnet,
    }
}

fn bootstrap_test_state() -> BootstrapState {
    BootstrapState {
        endpoints: Arc::new(vec!["ws://192.168.1.50:8765".to_owned()]),
        controller: test_state(loopback_test_subnet()),
    }
}

fn bootstrap_headers(origin: Option<&str>) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(header::HOST, HeaderValue::from_static("127.0.0.1:8766"));
    if let Some(origin) = origin {
        headers.insert(header::ORIGIN, HeaderValue::from_str(origin).unwrap());
    }
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    headers
}

fn bootstrap_preflight_headers(origin: Option<&str>) -> HeaderMap {
    let mut headers = bootstrap_headers(origin);
    headers.insert(
        header::ACCESS_CONTROL_REQUEST_METHOD,
        HeaderValue::from_static("POST"),
    );
    headers.insert(
        header::ACCESS_CONTROL_REQUEST_HEADERS,
        HeaderValue::from_static("content-type"),
    );
    headers
}

fn loopback_peer() -> ConnectInfo<SocketAddr> {
    ConnectInfo("127.0.0.1:54321".parse().unwrap())
}

async fn bootstrap_request(
    peer: SocketAddr,
    state: BootstrapState,
    headers: HeaderMap,
    body: Bytes,
) -> axum::response::Response {
    issue_controller_ticket(ConnectInfo(peer), State(state), headers, body).await
}

async fn bootstrap_preflight_request(
    peer: SocketAddr,
    state: BootstrapState,
    headers: HeaderMap,
) -> axum::response::Response {
    bootstrap_preflight(ConnectInfo(peer), State(state), headers).await
}

#[tokio::test]
async fn bootstrap_issues_private_endpoints_and_a_no_store_one_use_ticket_to_the_allowed_origin() {
    let state = bootstrap_test_state();
    let response = bootstrap_request(
        loopback_peer().0,
        state.clone(),
        bootstrap_headers(Some(TEST_ORIGIN)),
        Bytes::from_static(b"{}"),
    )
    .await;

    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    assert_eq!(response.headers()[header::PRAGMA], "no-cache");
    assert_eq!(response.headers()[header::VARY], "Origin");
    assert_eq!(
        response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
        TEST_ORIGIN
    );
    let body = to_bytes(response.into_body(), 1024).await.unwrap();
    let payload: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(payload["endpoints"], json!(["ws://192.168.1.50:8765"]));
    let ticket = payload["ticket"].as_str().expect("ticket is present");
    assert_eq!(ticket.len(), 64);
    assert!(
        ticket
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    );
    assert_eq!(
        payload["expiresInMs"],
        CONTROLLER_TICKET_LIFETIME.as_millis() as u64
    );
    assert!(consume_controller_ticket(
        &state.controller.controller_tickets,
        ticket
    ));
    assert!(
        !consume_controller_ticket(&state.controller.controller_tickets, ticket),
        "a ticket can be redeemed only once"
    );
}

#[tokio::test]
async fn bootstrap_rejects_non_loopback_peers_wrong_hosts_and_untrusted_origins() {
    let cases = [
        ("192.168.1.20:54321", Some(TEST_ORIGIN), "127.0.0.1:8766"),
        ("127.0.0.1:54321", Some(TEST_ORIGIN), "192.168.1.50:8766"),
        (
            "127.0.0.1:54321",
            Some("https://lyrics.example.evil"),
            "127.0.0.1:8766",
        ),
        ("127.0.0.1:54321", Some("null"), "127.0.0.1:8766"),
        ("127.0.0.1:54321", None, "127.0.0.1:8766"),
    ];

    for (peer, origin, host) in cases {
        let state = bootstrap_test_state();
        let mut headers = bootstrap_headers(origin);
        headers.insert(header::HOST, HeaderValue::from_str(host).unwrap());
        let response = bootstrap_request(
            peer.parse().unwrap(),
            state.clone(),
            headers,
            Bytes::from_static(b"{}"),
        )
        .await;
        assert_eq!(
            response.status(),
            StatusCode::FORBIDDEN,
            "peer={peer}, origin={origin:?}, host={host}"
        );
        assert!(
            state
                .controller
                .controller_tickets
                .lock()
                .unwrap()
                .is_empty()
        );
    }
}

#[tokio::test]
async fn bootstrap_rejects_non_json_and_invalid_bodies_without_issuing_tickets() {
    let invalid_requests = [
        ("application/json", b"{ }".as_slice()),
        ("application/json", b"[]".as_slice()),
        ("application/json", b"{\"x\":1}".as_slice()),
        ("text/plain", b"{}".as_slice()),
        ("application/problem+json", b"{}".as_slice()),
    ];
    for (content_type, body) in invalid_requests {
        let state = bootstrap_test_state();
        let mut headers = bootstrap_headers(Some(TEST_ORIGIN));
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_str(content_type).unwrap(),
        );
        let response = bootstrap_request(
            loopback_peer().0,
            state.clone(),
            headers,
            Bytes::copy_from_slice(body),
        )
        .await;
        assert_eq!(
            response.status(),
            StatusCode::BAD_REQUEST,
            "content-type={content_type}, body={body:?}"
        );
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        assert!(
            state
                .controller
                .controller_tickets
                .lock()
                .unwrap()
                .is_empty()
        );
    }
    assert_eq!(MAX_BOOTSTRAP_BODY_LENGTH, 2);
}

#[tokio::test]
async fn bootstrap_preflight_is_exact_and_does_not_enable_wildcards_or_pna_headers() {
    let response = bootstrap_preflight_request(
        loopback_peer().0,
        bootstrap_test_state(),
        bootstrap_preflight_headers(Some(TEST_ORIGIN)),
    )
    .await;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    assert_eq!(
        response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
        TEST_ORIGIN
    );
    assert_eq!(
        response.headers()[header::ACCESS_CONTROL_ALLOW_METHODS],
        "POST"
    );
    assert_eq!(
        response.headers()[header::ACCESS_CONTROL_ALLOW_HEADERS],
        "content-type"
    );
    assert_ne!(response.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
    assert_eq!(response.headers()[header::VARY], "Origin");
    assert!(
        !response
            .headers()
            .contains_key(header::ACCESS_CONTROL_ALLOW_CREDENTIALS)
    );
    assert!(
        !response
            .headers()
            .contains_key("access-control-allow-private-network")
    );

    let invalid = [
        ("https://lyrics.example.evil", "POST", "content-type"),
        (TEST_ORIGIN, "PUT", "content-type"),
        (TEST_ORIGIN, "POST", "content-type, authorization"),
    ];
    for (origin, method, request_headers) in invalid {
        let mut headers = bootstrap_preflight_headers(Some(origin));
        headers.insert(
            header::ACCESS_CONTROL_REQUEST_METHOD,
            HeaderValue::from_static(method),
        );
        headers.insert(
            header::ACCESS_CONTROL_REQUEST_HEADERS,
            HeaderValue::from_static(request_headers),
        );
        let response =
            bootstrap_preflight_request(loopback_peer().0, bootstrap_test_state(), headers).await;
        assert_eq!(
            response.status(),
            StatusCode::FORBIDDEN,
            "origin={origin}, method={method}, headers={request_headers}"
        );
    }

    let mut wrong_host = bootstrap_preflight_headers(Some(TEST_ORIGIN));
    wrong_host.insert(header::HOST, HeaderValue::from_static("192.168.1.50:8766"));
    let response =
        bootstrap_preflight_request(loopback_peer().0, bootstrap_test_state(), wrong_host).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);

    let response = bootstrap_preflight_request(
        "192.168.1.20:54321".parse().unwrap(),
        bootstrap_test_state(),
        bootstrap_preflight_headers(Some(TEST_ORIGIN)),
    )
    .await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
}

#[test]
fn controller_tickets_expire_and_are_removed_on_redeem() {
    let ticket = "a".repeat(64);
    let tickets = Mutex::new(HashMap::from([(
        ticket.clone(),
        std::time::Instant::now() - Duration::from_secs(1),
    )]));
    assert!(!consume_controller_ticket(&tickets, &ticket));
    assert!(tickets.lock().unwrap().is_empty());

    let fresh = "b".repeat(64);
    let tickets = Mutex::new(HashMap::from([(
        fresh.clone(),
        std::time::Instant::now() + Duration::from_secs(30),
    )]));
    assert!(consume_controller_ticket(&tickets, &fresh));
    assert!(!consume_controller_ticket(&tickets, &fresh));
}

#[tokio::test]
async fn bootstrap_bounds_pending_tickets() {
    let state = bootstrap_test_state();
    let now = std::time::Instant::now();
    {
        let mut tickets = state.controller.controller_tickets.lock().unwrap();
        for index in 0..MAX_PENDING_CONTROLLER_TICKETS {
            tickets.insert(format!("{index:064x}"), now + Duration::from_secs(30));
        }
    }
    let response = bootstrap_request(
        loopback_peer().0,
        state.clone(),
        bootstrap_headers(Some(TEST_ORIGIN)),
        Bytes::from_static(b"{}"),
    )
    .await;
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    assert_eq!(
        state.controller.controller_tickets.lock().unwrap().len(),
        MAX_PENDING_CONTROLLER_TICKETS
    );
}

async fn start_server() -> (String, String, tokio::task::JoinHandle<()>) {
    start_server_with_subnet(loopback_test_subnet()).await
}

async fn start_server_with_subnet(
    local_subnet: Ipv4Subnet,
) -> (String, String, tokio::task::JoinHandle<()>) {
    let (address, controller_address, task, _) = start_server_with_state(local_subnet).await;
    (address, controller_address, task)
}

async fn start_server_with_state(
    local_subnet: Ipv4Subnet,
) -> (String, String, tokio::task::JoinHandle<()>, AppState) {
    let state = test_state(local_subnet);
    let app = app_for_state(state.clone());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let bootstrap_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let controller_address = bootstrap_listener.local_addr().unwrap();
    let bootstrap = bootstrap_app(BootstrapState {
        endpoints: Arc::new(vec![format!("ws://{address}")]),
        controller: state.clone(),
    });
    let task = tokio::spawn(async move {
        tokio::try_join!(
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>()
            ),
            axum::serve(
                bootstrap_listener,
                bootstrap.into_make_service_with_connect_info::<SocketAddr>(),
            ),
        )
        .unwrap();
    });
    (
        address.to_string(),
        controller_address.to_string(),
        task,
        state,
    )
}

async fn start_bootstrap_server(state: BootstrapState) -> (String, tokio::task::JoinHandle<()>) {
    let app = bootstrap_app(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    (address.to_string(), task)
}

fn loopback_test_subnet() -> Ipv4Subnet {
    Ipv4Subnet::new(Ipv4Addr::LOCALHOST, Ipv4Addr::new(255, 0, 0, 0))
}

async fn connect_controller(
    address: &str,
    origin: &str,
) -> Result<
    (
        TestSocket,
        tokio_tungstenite::tungstenite::handshake::client::Response,
    ),
    tokio_tungstenite::tungstenite::Error,
> {
    let mut request = format!("ws://{address}/controller")
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert(ORIGIN, origin.parse().unwrap());
    connect_async(request).await
}

async fn connect_bootstrap_controller(
    address: &str,
    host: &str,
    origin: &str,
) -> Result<
    (
        TestSocket,
        tokio_tungstenite::tungstenite::handshake::client::Response,
    ),
    tokio_tungstenite::tungstenite::Error,
> {
    let mut request = format!("ws://{address}/controller")
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert(ORIGIN, origin.parse().unwrap());
    request
        .headers_mut()
        .insert(header::HOST, host.parse().unwrap());
    connect_async(request).await
}

async fn connect_viewer_with_origin(
    address: &str,
    token: &str,
    origin: &str,
) -> Result<
    (
        TestSocket,
        tokio_tungstenite::tungstenite::handshake::client::Response,
    ),
    tokio_tungstenite::tungstenite::Error,
> {
    let mut request = format!("ws://{address}/viewer/{token}/ws")
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert(ORIGIN, origin.parse().unwrap());
    connect_async(request).await
}

async fn connect_viewer(address: &str, token: &str) -> TestSocket {
    let (socket, _) = connect_viewer_with_origin(address, token, TEST_ORIGIN)
        .await
        .expect("viewer with the exact allowed origin should connect");
    socket
}

async fn receive(socket: &mut TestSocket) -> Option<Message> {
    tokio::time::timeout(TIMEOUT, socket.next())
        .await
        .expect("WebSocket receive timed out")
        .map(|message| message.expect("WebSocket receive failed"))
}

async fn receive_json(socket: &mut TestSocket) -> Value {
    match receive(socket).await.expect("expected a WebSocket message") {
        Message::Text(text) => serde_json::from_str(text.as_str()).expect("expected JSON message"),
        message => panic!("expected JSON text message, received {message:?}"),
    }
}

async fn send_json(socket: &mut TestSocket, value: Value) {
    socket
        .send(Message::Text(value.to_string().into()))
        .await
        .expect("WebSocket send failed");
}

async fn authenticated_controller(address: &str) -> TestSocket {
    let (controller, authenticated) = connect_and_authenticate_controller(address).await;
    assert_eq!(authenticated["type"], "authenticated");
    controller
}

async fn connect_and_authenticate_controller(address: &str) -> (TestSocket, Value) {
    let response = http_request_with_body(
        address,
        "POST",
        "/controller/bootstrap",
        &[
            ("Host", BOOTSTRAP_HOST),
            ("Origin", TEST_ORIGIN),
            ("Content-Type", "application/json"),
        ],
        "{}",
    )
    .await;
    assert_eq!(response.status, StatusCode::OK);
    let body: Value = serde_json::from_slice(&response.body).unwrap();
    let (mut controller, _) = connect_bootstrap_controller(address, BOOTSTRAP_HOST, TEST_ORIGIN)
        .await
        .expect("controller with the exact allowed Host and Origin should connect");
    send_json(
        &mut controller,
        json!({ "type": "authenticate_ticket", "ticket": body["ticket"] }),
    )
    .await;
    let authenticated = receive_json(&mut controller).await;
    (controller, authenticated)
}

async fn create_share(controller: &mut TestSocket) -> String {
    send_json(controller, json!({ "type": "create" })).await;
    let created = receive_json(controller).await;
    assert_eq!(created["type"], "created");
    created["token"]
        .as_str()
        .expect("create response should contain token")
        .to_owned()
}

fn typed_prompt_state(html: String) -> Value {
    json!({
        "html": html,
        "currentIndex": 17,
        "top": -235.5,
        "fs": 112.0,
        "cw": 1380.0,
        "ls": "-0.25px",
        "lh": "1.35em",
        "speed": 1.75,
        "playing": false,
        "theme": "bw"
    })
}

async fn http_request(
    address: &str,
    method: &str,
    path: &str,
    request_headers: &[(&str, &str)],
) -> HttpResponse {
    http_request_with_body(address, method, path, request_headers, "").await
}

async fn http_request_with_body(
    address: &str,
    method: &str,
    path: &str,
    request_headers: &[(&str, &str)],
    body: &str,
) -> HttpResponse {
    let body = body.to_owned();
    let address = address.to_owned();
    let method = method.to_owned();
    let path = path.to_owned();
    let request_headers: Vec<(String, String)> = request_headers
        .iter()
        .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
        .collect();
    tokio::task::spawn_blocking(move || {
        let mut stream = std::net::TcpStream::connect(address).expect("HTTP test client connects");
        stream
            .set_read_timeout(Some(TIMEOUT))
            .expect("HTTP test client has a read timeout");
        let mut request = format!("{method} {path} HTTP/1.1\r\nConnection: close\r\n");
        if !request_headers
            .iter()
            .any(|(name, _)| name.eq_ignore_ascii_case("host"))
        {
            request.push_str("Host: 127.0.0.1\r\n");
        }
        if !body.is_empty() {
            request.push_str(&format!("Content-Length: {}\r\n", body.len()));
        }
        for (name, value) in request_headers {
            request.push_str(&format!("{name}: {value}\r\n"));
        }
        request.push_str("\r\n");
        request.push_str(&body);
        stream
            .write_all(request.as_bytes())
            .expect("HTTP request is written");

        let mut response = Vec::new();
        stream
            .read_to_end(&mut response)
            .expect("HTTP response is read");
        let header_end = response
            .windows(4)
            .position(|window| window == b"\r\n\r\n")
            .expect("HTTP response has a header terminator");
        let header_text = String::from_utf8_lossy(&response[..header_end]);
        let mut lines = header_text.lines();
        let status = lines
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|value| value.parse::<u16>().ok())
            .and_then(|value| StatusCode::from_u16(value).ok())
            .expect("HTTP response has a valid status");
        let headers = lines
            .filter_map(|line| line.split_once(':'))
            .map(|(name, value)| (name.to_ascii_lowercase(), value.trim().to_owned()))
            .collect();
        HttpResponse {
            status,
            headers,
            body: response[header_end + 4..].to_vec(),
        }
    })
    .await
    .expect("blocking HTTP client task completes")
}

async fn begin_asset_upload(
    controller: &mut TestSocket,
    upload_id: &str,
    role: &str,
    mime_type: &str,
    length: usize,
) -> Value {
    send_json(
        controller,
        json!({
            "type": "begin_upload",
            "uploadId": upload_id,
            "role": role,
            "mimeType": mime_type,
            "length": length
        }),
    )
    .await;
    receive_json(controller).await
}

async fn send_asset_chunk(controller: &mut TestSocket, sequence: u32, chunk: &[u8]) {
    let mut frame = Vec::with_capacity(chunk.len() + 4);
    frame.extend_from_slice(&sequence.to_be_bytes());
    frame.extend_from_slice(chunk);
    controller
        .send(Message::Binary(frame.into()))
        .await
        .expect("media chunk is sent");
}

async fn commit_asset_upload(controller: &mut TestSocket, upload_id: &str) -> Value {
    send_json(
        controller,
        json!({ "type": "commit_upload", "uploadId": upload_id }),
    )
    .await;
    receive_json(controller).await
}

async fn upload_asset(
    controller: &mut TestSocket,
    upload_id: &str,
    role: &str,
    mime_type: &str,
    bytes: &[u8],
) -> Value {
    let ready = begin_asset_upload(controller, upload_id, role, mime_type, bytes.len()).await;
    assert_eq!(ready["type"], "asset_ready");
    assert_eq!(ready["uploadId"], upload_id);
    assert_eq!(ready["chunkLength"], MEDIA_CHUNK_LENGTH);
    send_asset_chunk(controller, 0, bytes).await;
    commit_asset_upload(controller, upload_id).await
}

fn image_state(asset_id: &str, revision: u64) -> Value {
    json!({
        "kind": "image",
        "mediaAssetId": asset_id,
        "blank": false,
        "currentIndex": 0,
        "scrollTop": 0,
        "speed": 0.5,
        "playing": false,
        "revision": revision
    })
}

fn seed_asset(state: &AppState, asset_id: &str, role: AssetRole, mime_type: &str, bytes: &[u8]) {
    let mut session = state.session.lock().expect("session mutex poisoned");
    let session = session
        .as_mut()
        .expect("the share exists before seeding media");
    session.assets.insert(
        asset_id.to_owned(),
        MediaAsset {
            role,
            mime_type: mime_type.to_owned(),
            bytes: Bytes::from(bytes.to_vec()),
        },
    );
}

#[tokio::test]
async fn lan_listener_exposes_viewers_but_no_controller_route() {
    let (address, controller_address, server) = start_server().await;

    let denied_controller = connect_controller(&address, TEST_ORIGIN).await;
    assert!(matches!(
        denied_controller,
        Err(tokio_tungstenite::tungstenite::Error::Http(response))
            if response.status() == StatusCode::NOT_FOUND
    ));

    let mut controller = authenticated_controller(&controller_address).await;
    let token = create_share(&mut controller).await;

    let denied_viewer =
        connect_viewer_with_origin(&address, &token, "https://lyrics.example/").await;
    assert!(matches!(
        denied_viewer,
        Err(tokio_tungstenite::tungstenite::Error::Http(response))
            if response.status() == StatusCode::FORBIDDEN
    ));

    let (mut wrong_ticket, _) =
        connect_bootstrap_controller(&controller_address, BOOTSTRAP_HOST, TEST_ORIGIN)
            .await
            .expect("correct-origin controller handshake should succeed before auth");
    send_json(
        &mut wrong_ticket,
        json!({ "type": "authenticate_ticket", "ticket": "a".repeat(64) }),
    )
    .await;
    assert!(matches!(
        receive(&mut wrong_ticket).await,
        Some(Message::Close(_)) | None
    ));

    server.abort();
}

#[tokio::test]
async fn loopback_bootstrap_websocket_requires_exact_host_and_origin_and_redeems_ticket_once() {
    let state = bootstrap_test_state();
    let ticket = "d".repeat(64);
    state.controller.controller_tickets.lock().unwrap().insert(
        ticket.clone(),
        std::time::Instant::now() + Duration::from_secs(30),
    );
    let (address, server) = start_bootstrap_server(state.clone()).await;
    assert!(address.parse::<SocketAddr>().unwrap().ip().is_loopback());

    let (mut controller, _) = connect_bootstrap_controller(&address, "127.0.0.1:8766", TEST_ORIGIN)
        .await
        .expect("loopback controller with exact Host and Origin should connect");
    send_json(
        &mut controller,
        json!({ "type": "authenticate_ticket", "ticket": ticket }),
    )
    .await;
    assert_eq!(receive_json(&mut controller).await["type"], "authenticated");

    let (mut replay, _) = connect_bootstrap_controller(&address, "127.0.0.1:8766", TEST_ORIGIN)
        .await
        .expect("replay reaches the loopback WebSocket route");
    send_json(
        &mut replay,
        json!({ "type": "authenticate_ticket", "ticket": ticket }),
    )
    .await;
    assert!(matches!(
        receive(&mut replay).await,
        Some(Message::Close(_)) | None
    ));

    let wrong_host = connect_bootstrap_controller(&address, "192.168.1.50:8766", TEST_ORIGIN).await;
    assert!(matches!(
        wrong_host,
        Err(tokio_tungstenite::tungstenite::Error::Http(response))
            if response.status() == StatusCode::FORBIDDEN
    ));
    let wrong_origin =
        connect_bootstrap_controller(&address, "127.0.0.1:8766", "https://lyrics.example/").await;
    assert!(matches!(
        wrong_origin,
        Err(tokio_tungstenite::tungstenite::Error::Http(response))
            if response.status() == StatusCode::FORBIDDEN
    ));

    server.abort();
}

#[tokio::test]
async fn viewer_websocket_rejects_peers_outside_the_listener_subnet() {
    let local_subnet = Ipv4Subnet::new(
        "192.168.20.14".parse().unwrap(),
        "255.255.255.0".parse().unwrap(),
    );
    let (address, _, server) = start_server_with_subnet(local_subnet).await;

    let viewer = connect_viewer_with_origin(&address, &"a".repeat(64), TEST_ORIGIN).await;
    assert!(matches!(
        viewer,
        Err(tokio_tungstenite::tungstenite::Error::Http(response))
            if response.status() == StatusCode::FORBIDDEN
    ));

    server.abort();
}

#[tokio::test]
async fn typed_prompt_state_roundtrips_to_viewer_and_rejects_malformed_or_oversized_state() {
    let (address, controller_address, server) = start_server().await;
    let mut controller = authenticated_controller(&controller_address).await;
    let token = create_share(&mut controller).await;
    let mut viewer = connect_viewer(&address, &token).await;

    let initial = receive_json(&mut viewer).await;
    assert_eq!(initial["type"], "prompt");
    assert_eq!(initial["current"]["html"], "");

    send_json(&mut controller, json!({ "type": "not-a-command" })).await;
    assert_eq!(receive_json(&mut controller).await["type"], "error");

    let mut malformed_state = typed_prompt_state("<p>bad state</p>".to_owned());
    malformed_state["theme"] = json!("untrusted-css-value");
    send_json(
        &mut controller,
        json!({ "type": "update", "current": malformed_state }),
    )
    .await;
    assert_eq!(receive_json(&mut controller).await["type"], "error");

    let oversized_state = typed_prompt_state("x".repeat(MAX_PROMPT_HTML_LENGTH + 1));
    send_json(
        &mut controller,
        json!({ "type": "update", "current": oversized_state }),
    )
    .await;
    assert_eq!(receive_json(&mut controller).await["type"], "error");

    let expected_state =
        typed_prompt_state("<p><span class=\"r\">First line</span></p>".to_owned());
    send_json(
        &mut controller,
        json!({ "type": "update", "current": expected_state }),
    )
    .await;
    assert_eq!(
        receive_json(&mut viewer).await,
        json!({ "type": "prompt", "current": expected_state }),
        "the LAN service must preserve every semantic Text prompt field"
    );

    server.abort();
}

#[tokio::test]
async fn viewer_limit_is_two_and_revoke_notifies_viewers_and_invalidates_token() {
    let (address, controller_address, server) = start_server().await;
    let mut controller = authenticated_controller(&controller_address).await;
    let token = create_share(&mut controller).await;

    let mut first_viewer = connect_viewer(&address, &token).await;
    let mut second_viewer = connect_viewer(&address, &token).await;
    assert_eq!(receive_json(&mut first_viewer).await["type"], "prompt");
    assert_eq!(receive_json(&mut second_viewer).await["type"], "prompt");

    let mut third_viewer = connect_viewer(&address, &token).await;
    assert_eq!(receive_json(&mut third_viewer).await["type"], "full");
    assert!(matches!(
        receive(&mut third_viewer).await,
        Some(Message::Close(_)) | None
    ));

    send_json(&mut controller, json!({ "type": "revoke" })).await;
    assert_eq!(receive_json(&mut controller).await["type"], "revoked");
    assert_eq!(receive_json(&mut first_viewer).await["type"], "revoked");
    assert_eq!(receive_json(&mut second_viewer).await["type"], "revoked");

    let mut revoked_link = connect_viewer(&address, &token).await;
    assert_eq!(receive_json(&mut revoked_link).await["type"], "unavailable");

    server.abort();
}

#[tokio::test]
async fn reconnect_restores_token_and_latest_typed_state_but_a_new_helper_does_not() {
    let (address, controller_address, server) = start_server().await;
    let mut controller = authenticated_controller(&controller_address).await;
    let token = create_share(&mut controller).await;
    let latest_state = typed_prompt_state("<p>Latest state</p>".to_owned());
    send_json(
        &mut controller,
        json!({ "type": "update", "current": latest_state }),
    )
    .await;

    let mut viewer = connect_viewer(&address, &token).await;
    loop {
        let snapshot = receive_json(&mut viewer).await;
        if snapshot["current"] == latest_state {
            break;
        }
    }

    controller
        .send(Message::Close(None))
        .await
        .expect("controller should disconnect without revoking the session");
    drop(controller);

    let (_reconnected, restored) = connect_and_authenticate_controller(&controller_address).await;
    assert_eq!(restored["type"], "authenticated");
    assert_eq!(restored["active"], true);
    assert_eq!(restored["token"], token);
    assert_eq!(restored["current"], latest_state);
    server.abort();

    let (new_helper_address, _, new_helper) = start_server().await;
    let mut stale_link = connect_viewer(&new_helper_address, &token).await;
    assert_eq!(
        receive_json(&mut stale_link).await["type"],
        "unavailable",
        "a new helper process has no persisted session for an old token"
    );
    new_helper.abort();
}

#[tokio::test]
async fn media_upload_enforces_mime_and_per_file_size_caps_before_accepting_chunks() {
    let (_, controller_address, server) = start_server().await;
    let mut controller = authenticated_controller(&controller_address).await;
    create_share(&mut controller).await;

    let cases = [
        ("a", "media", "text/html", 1),
        ("b", "media", "image/png", MAX_MEDIA_ASSET_LENGTH + 1),
        ("c", "font", "application/javascript", 1),
        ("d", "font", "font/woff2", MAX_FONT_ASSET_LENGTH + 1),
    ];

    for (id, role, mime_type, length) in cases {
        let upload_id = id.repeat(64);
        let response =
            begin_asset_upload(&mut controller, &upload_id, role, mime_type, length).await;
        assert_eq!(response["type"], "error", "{role} {mime_type} {length}");
        assert_eq!(response["uploadId"], upload_id);
    }

    let empty = begin_asset_upload(&mut controller, &"e".repeat(64), "media", "image/png", 0).await;
    assert_eq!(empty["type"], "error");
    assert_eq!(empty["uploadId"], "e".repeat(64));

    server.abort();
}

#[tokio::test]
async fn media_upload_requires_ordered_chunks_and_the_declared_byte_length() {
    let (_, controller_address, server) = start_server().await;
    let mut controller = authenticated_controller(&controller_address).await;
    create_share(&mut controller).await;

    let out_of_order_id = "a".repeat(64);
    assert_eq!(
        begin_asset_upload(&mut controller, &out_of_order_id, "media", "image/png", 4,).await["type"],
        "asset_ready"
    );
    send_asset_chunk(&mut controller, 1, &[1, 2]).await;
    let out_of_order = receive_json(&mut controller).await;
    assert_eq!(out_of_order["type"], "error");
    assert_eq!(out_of_order["uploadId"], out_of_order_id);
    assert!(
        out_of_order["message"]
            .as_str()
            .unwrap()
            .contains("out of order")
    );

    let oversized_chunk_id = "b".repeat(64);
    assert_eq!(
        begin_asset_upload(
            &mut controller,
            &oversized_chunk_id,
            "media",
            "image/png",
            2,
        )
        .await["type"],
        "asset_ready"
    );
    send_asset_chunk(&mut controller, 0, &[1, 2, 3]).await;
    let oversized_chunk = receive_json(&mut controller).await;
    assert_eq!(oversized_chunk["type"], "error");
    assert!(
        oversized_chunk["message"]
            .as_str()
            .unwrap()
            .contains("exceeded its declared length")
    );

    let chunk_cap_id = "f".repeat(64);
    assert_eq!(
        begin_asset_upload(
            &mut controller,
            &chunk_cap_id,
            "media",
            "image/png",
            MEDIA_CHUNK_LENGTH + 1,
        )
        .await["type"],
        "asset_ready"
    );
    send_asset_chunk(&mut controller, 0, &vec![0; MEDIA_CHUNK_LENGTH + 1]).await;
    let over_chunk_cap = receive_json(&mut controller).await;
    assert_eq!(over_chunk_cap["type"], "error");
    assert!(
        over_chunk_cap["message"]
            .as_str()
            .unwrap()
            .contains("invalid size")
    );

    let short_upload_id = "c".repeat(64);
    assert_eq!(
        begin_asset_upload(&mut controller, &short_upload_id, "media", "image/png", 3,).await["type"],
        "asset_ready"
    );
    send_asset_chunk(&mut controller, 0, &[1, 2]).await;
    let short_upload = commit_asset_upload(&mut controller, &short_upload_id).await;
    assert_eq!(short_upload["type"], "error");
    assert!(
        short_upload["message"]
            .as_str()
            .unwrap()
            .contains("2 of 3 bytes")
    );

    let valid_upload_id = "d".repeat(64);
    assert_eq!(
        begin_asset_upload(&mut controller, &valid_upload_id, "media", "image/png", 4,).await["type"],
        "asset_ready"
    );
    send_asset_chunk(&mut controller, 0, &[1, 2]).await;
    send_asset_chunk(&mut controller, 1, &[3, 4]).await;
    let committed = commit_asset_upload(&mut controller, &valid_upload_id).await;
    assert_eq!(committed["type"], "asset_committed");
    assert_eq!(committed["length"], 4);

    server.abort();
}

#[tokio::test]
async fn media_asset_replacement_keeps_old_bytes_until_state_commit_then_cleans_them_up() {
    let (address, controller_address, server) = start_server().await;
    let mut controller = authenticated_controller(&controller_address).await;
    let token = create_share(&mut controller).await;
    let mut viewer = connect_viewer(&address, &token).await;
    assert_eq!(receive_json(&mut viewer).await["type"], "prompt");

    let original_bytes = b"original image";
    let first = upload_asset(
        &mut controller,
        &"a".repeat(64),
        "media",
        "image/png",
        original_bytes,
    )
    .await;
    assert_eq!(first["type"], "asset_committed");
    let first_id = first["assetId"].as_str().unwrap().to_owned();
    send_json(
        &mut controller,
        json!({ "type": "update", "current": image_state(&first_id, 1) }),
    )
    .await;
    assert_eq!(
        receive_json(&mut viewer).await["current"]["mediaAssetId"],
        first_id
    );

    let old_path = format!("/viewer/{token}/media/{first_id}");
    let old_before = http_request(&address, "GET", &old_path, &[("Origin", TEST_ORIGIN)]).await;
    assert_eq!(old_before.status, StatusCode::OK);
    assert_eq!(old_before.body, original_bytes);

    let incomplete_id = "b".repeat(64);
    assert_eq!(
        begin_asset_upload(&mut controller, &incomplete_id, "media", "image/png", 8).await["type"],
        "asset_ready"
    );
    send_asset_chunk(&mut controller, 0, b"partial").await;
    assert_eq!(
        commit_asset_upload(&mut controller, &incomplete_id).await["type"],
        "error"
    );
    let old_after_failed_replace =
        http_request(&address, "GET", &old_path, &[("Origin", TEST_ORIGIN)]).await;
    assert_eq!(old_after_failed_replace.status, StatusCode::OK);
    assert_eq!(old_after_failed_replace.body, original_bytes);

    let replacement_bytes = b"replacement image";
    let replacement = upload_asset(
        &mut controller,
        &"c".repeat(64),
        "media",
        "image/webp",
        replacement_bytes,
    )
    .await;
    assert_eq!(replacement["type"], "asset_committed");
    let replacement_id = replacement["assetId"].as_str().unwrap().to_owned();
    let old_while_unpublished =
        http_request(&address, "GET", &old_path, &[("Origin", TEST_ORIGIN)]).await;
    assert_eq!(old_while_unpublished.status, StatusCode::OK);
    let new_path = format!("/viewer/{token}/media/{replacement_id}");
    let new_while_unpublished =
        http_request(&address, "GET", &new_path, &[("Origin", TEST_ORIGIN)]).await;
    assert_eq!(new_while_unpublished.status, StatusCode::OK);
    assert_eq!(new_while_unpublished.body, replacement_bytes);

    send_json(
        &mut controller,
        json!({ "type": "update", "current": image_state(&replacement_id, 2) }),
    )
    .await;
    assert_eq!(
        receive_json(&mut viewer).await["current"]["mediaAssetId"],
        replacement_id
    );
    let old_after_publish =
        http_request(&address, "GET", &old_path, &[("Origin", TEST_ORIGIN)]).await;
    assert_eq!(old_after_publish.status, StatusCode::NOT_FOUND);

    send_json(&mut controller, json!({ "type": "revoke" })).await;
    assert_eq!(receive_json(&mut controller).await["type"], "revoked");
    assert_eq!(receive_json(&mut viewer).await["type"], "revoked");
    let new_after_revoke =
        http_request(&address, "GET", &new_path, &[("Origin", TEST_ORIGIN)]).await;
    assert_eq!(new_after_revoke.status, StatusCode::NOT_FOUND);

    server.abort();
}

#[tokio::test]
async fn typed_image_and_video_states_require_matching_uploaded_media_roles() {
    let (address, controller_address, server, state) =
        start_server_with_state(loopback_test_subnet()).await;
    let mut controller = authenticated_controller(&controller_address).await;
    let token = create_share(&mut controller).await;
    let mut viewer = connect_viewer(&address, &token).await;
    assert_eq!(receive_json(&mut viewer).await["type"], "prompt");

    let media_id = "a".repeat(64);
    let font_id = "b".repeat(64);
    seed_asset(
        &state,
        &media_id,
        AssetRole::Media,
        "video/webm",
        b"video-bytes",
    );
    seed_asset(
        &state,
        &font_id,
        AssetRole::Font,
        "font/woff2",
        b"font-bytes",
    );

    let missing_asset = image_state(&"c".repeat(64), 1);
    send_json(
        &mut controller,
        json!({ "type": "update", "current": missing_asset }),
    )
    .await;
    assert_eq!(receive_json(&mut controller).await["type"], "error");

    let image_with_font = image_state(&font_id, 1);
    send_json(
        &mut controller,
        json!({ "type": "update", "current": image_with_font }),
    )
    .await;
    assert_eq!(receive_json(&mut controller).await["type"], "error");

    let video_with_wrong_media_role = json!({
        "kind": "video",
        "revision": 1,
        "text": "Shared video lyrics",
        "settings": { "fontFamily": "Satoshi" },
        "effectiveFontSize": 48,
        "background": { "kind": "custom" },
        "mediaAssetId": font_id,
        "font": null,
        "fontAssetId": null,
        "playback": { "currentTime": 0, "playing": false, "playbackRate": 1 }
    });
    send_json(
        &mut controller,
        json!({ "type": "update", "current": video_with_wrong_media_role }),
    )
    .await;
    assert_eq!(receive_json(&mut controller).await["type"], "error");

    let video_with_wrong_font_role = json!({
        "kind": "video",
        "revision": 1,
        "text": "Shared video lyrics",
        "settings": { "fontFamily": "Satoshi" },
        "effectiveFontSize": 48,
        "background": null,
        "mediaAssetId": null,
        "font": { "family": "ECVideoFont_0123456789abcdef0123456789abcdef", "name": "Test", "category": "Sans Serif" },
        "fontAssetId": media_id,
        "playback": { "currentTime": 0, "playing": false, "playbackRate": 1 }
    });
    send_json(
        &mut controller,
        json!({ "type": "update", "current": video_with_wrong_font_role }),
    )
    .await;
    assert_eq!(receive_json(&mut controller).await["type"], "error");

    let video_state = json!({
        "kind": "video",
        "revision": 2,
        "text": "Shared video lyrics",
        "settings": { "fontFamily": "ECVideoFont_0123456789abcdef0123456789abcdef" },
        "effectiveFontSize": 48,
        "background": { "kind": "custom" },
        "mediaAssetId": media_id,
        "font": { "family": "ECVideoFont_0123456789abcdef0123456789abcdef", "name": "Test", "category": "Sans Serif" },
        "fontAssetId": font_id,
        "playback": { "currentTime": 2.5, "playing": true, "playbackRate": 1.25 }
    });
    send_json(
        &mut controller,
        json!({ "type": "update", "current": video_state }),
    )
    .await;
    assert_eq!(
        receive_json(&mut viewer).await,
        json!({ "type": "prompt", "current": video_state })
    );

    server.abort();
}

#[tokio::test]
async fn media_http_supports_authorized_get_head_ranges_and_cors_preflight() {
    let (address, controller_address, server, state) =
        start_server_with_state(loopback_test_subnet()).await;
    let mut controller = authenticated_controller(&controller_address).await;
    let token = create_share(&mut controller).await;
    let bytes = b"abcdef";
    let asset_id = "a".repeat(64);
    seed_asset(&state, &asset_id, AssetRole::Media, "image/png", bytes);
    let path = format!("/viewer/{token}/media/{asset_id}");

    let get = http_request(&address, "GET", &path, &[("Origin", TEST_ORIGIN)]).await;
    assert_eq!(get.status, StatusCode::OK);
    assert_eq!(get.body, bytes);
    assert_eq!(get.headers["content-type"], "image/png");
    assert_eq!(get.headers["content-length"], "6");
    assert_eq!(get.headers["accept-ranges"], "bytes");
    assert_eq!(get.headers["cache-control"], "no-store");
    assert_eq!(get.headers["x-content-type-options"], "nosniff");
    assert_eq!(get.headers["access-control-allow-origin"], TEST_ORIGIN);
    assert_eq!(get.headers["vary"], "Origin");

    let head = http_request(&address, "HEAD", &path, &[("Origin", TEST_ORIGIN)]).await;
    assert_eq!(head.status, StatusCode::OK);
    assert!(head.body.is_empty());
    assert_eq!(head.headers["content-length"], "6");

    let range = http_request(
        &address,
        "GET",
        &path,
        &[("Origin", TEST_ORIGIN), ("Range", "bytes=1-3")],
    )
    .await;
    assert_eq!(range.status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(range.body, b"bcd");
    assert_eq!(range.headers["content-range"], "bytes 1-3/6");
    assert_eq!(range.headers["content-length"], "3");

    let head_range = http_request(
        &address,
        "HEAD",
        &path,
        &[("Origin", TEST_ORIGIN), ("Range", "bytes=2-4")],
    )
    .await;
    assert_eq!(head_range.status, StatusCode::PARTIAL_CONTENT);
    assert!(head_range.body.is_empty());
    assert_eq!(head_range.headers["content-range"], "bytes 2-4/6");
    assert_eq!(head_range.headers["content-length"], "3");

    let invalid_range = http_request(
        &address,
        "GET",
        &path,
        &[("Origin", TEST_ORIGIN), ("Range", "bytes=9-")],
    )
    .await;
    assert_eq!(invalid_range.status, StatusCode::RANGE_NOT_SATISFIABLE);
    assert_eq!(invalid_range.headers["content-range"], "bytes */6");
    assert_eq!(invalid_range.headers["content-length"], "0");

    let preflight = http_request(
        &address,
        "OPTIONS",
        &path,
        &[
            ("Origin", TEST_ORIGIN),
            ("Access-Control-Request-Method", "GET"),
            ("Access-Control-Request-Headers", "Range"),
        ],
    )
    .await;
    assert_eq!(preflight.status, StatusCode::NO_CONTENT);
    assert_eq!(
        preflight.headers["access-control-allow-origin"],
        TEST_ORIGIN
    );
    assert_eq!(
        preflight.headers["access-control-allow-methods"],
        "GET, HEAD, OPTIONS"
    );
    assert_eq!(preflight.headers["access-control-allow-headers"], "Range");
    assert_eq!(preflight.headers["cache-control"], "no-store");

    let forbidden_preflight = http_request(
        &address,
        "OPTIONS",
        &path,
        &[
            ("Origin", TEST_ORIGIN),
            ("Access-Control-Request-Method", "GET"),
            ("Access-Control-Request-Headers", "Authorization"),
        ],
    )
    .await;
    assert_eq!(forbidden_preflight.status, StatusCode::FORBIDDEN);

    server.abort();
}

#[tokio::test]
async fn media_http_rejects_unknown_tokens_unapproved_origins_and_out_of_subnet_peers() {
    let (address, controller_address, server, state) =
        start_server_with_state(loopback_test_subnet()).await;
    let mut controller = authenticated_controller(&controller_address).await;
    let token = create_share(&mut controller).await;
    let asset_id = "a".repeat(64);
    seed_asset(&state, &asset_id, AssetRole::Media, "image/png", b"img");

    let wrong_token = format!("/viewer/{}/media/{asset_id}", "f".repeat(64));
    assert_eq!(
        http_request(&address, "GET", &wrong_token, &[("Origin", TEST_ORIGIN)])
            .await
            .status,
        StatusCode::NOT_FOUND
    );
    let unknown_asset = format!("/viewer/{token}/media/{}", "e".repeat(64));
    assert_eq!(
        http_request(&address, "GET", &unknown_asset, &[("Origin", TEST_ORIGIN)])
            .await
            .status,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        http_request(
            &address,
            "GET",
            &format!("/viewer/{token}/media/{asset_id}"),
            &[("Origin", "https://lyrics.example.evil")],
        )
        .await
        .status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        http_request(
            &address,
            "GET",
            &format!("/viewer/{token}/media/{asset_id}"),
            &[],
        )
        .await
        .status,
        StatusCode::FORBIDDEN
    );

    server.abort();

    let outside_subnet = Ipv4Subnet::new(
        "192.168.20.14".parse().unwrap(),
        "255.255.255.0".parse().unwrap(),
    );
    let (address, _, server) = start_server_with_subnet(outside_subnet).await;
    let response = http_request(
        &address,
        "GET",
        &format!("/viewer/{}/media/{}", "a".repeat(64), "b".repeat(64)),
        &[("Origin", TEST_ORIGIN)],
    )
    .await;
    assert_eq!(response.status, StatusCode::FORBIDDEN);
    server.abort();
}
