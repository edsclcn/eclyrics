#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ndi_capture;
#[cfg(windows)]
mod ndi_shared_buffer;

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use oauth2::basic::BasicClient;
use oauth2::url::Url;
use oauth2::{AuthUrl, ClientId, CsrfToken, PkceCodeChallenge, RedirectUrl, Scope, TokenUrl};
use serde::Deserialize;
use tauri::{AppHandle, Manager};

const GOOGLE_AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const AUTH_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_GOOGLE_ERROR_DESCRIPTION_CHARS: usize = 180;

#[derive(Deserialize)]
struct GoogleTokenResponse {
    id_token: Option<String>,
    error: Option<String>,
    error_description: Option<String>,
}

#[tauri::command]
async fn google_desktop_sign_in(
    app: AppHandle,
    window: tauri::WebviewWindow,
) -> Result<String, String> {
    if window.label() != "main" {
        return Err("SIGN_IN_UNAVAILABLE".to_owned());
    }

    let client_id = option_env!("EC_LYRICS_GOOGLE_DESKTOP_CLIENT_ID")
        .map(str::trim)
        .filter(|client_id| !client_id.is_empty())
        .ok_or_else(|| "GOOGLE_DESKTOP_CLIENT_ID_MISSING".to_owned())?;
    let client_secret = option_env!("EC_LYRICS_GOOGLE_DESKTOP_CLIENT_SECRET")
        .map(str::trim)
        .filter(|client_secret| !client_secret.is_empty())
        .ok_or_else(|| "GOOGLE_DESKTOP_CLIENT_SECRET_MISSING".to_owned())?;

    let listener =
        TcpListener::bind(("127.0.0.1", 0)).map_err(|_| "AUTH_CALLBACK_FAILED".to_owned())?;
    listener
        .set_nonblocking(true)
        .map_err(|_| "AUTH_CALLBACK_FAILED".to_owned())?;
    let redirect_uri = format!(
        "http://127.0.0.1:{}",
        listener
            .local_addr()
            .map_err(|_| "AUTH_CALLBACK_FAILED")?
            .port()
    );
    let redirect_url =
        RedirectUrl::new(redirect_uri.clone()).map_err(|_| "AUTH_CALLBACK_FAILED".to_owned())?;
    let auth_url =
        AuthUrl::new(GOOGLE_AUTH_URL.to_owned()).map_err(|_| "AUTH_CALLBACK_FAILED".to_owned())?;
    let token_url = TokenUrl::new(GOOGLE_TOKEN_URL.to_owned())
        .map_err(|_| "AUTH_CALLBACK_FAILED".to_owned())?;

    let oauth_client = BasicClient::new(ClientId::new(client_id.to_owned()))
        .set_auth_uri(auth_url)
        .set_token_uri(token_url)
        .set_redirect_uri(redirect_url);
    let (pkce_challenge, pkce_verifier) = PkceCodeChallenge::new_random_sha256();
    let nonce = CsrfToken::new_random();
    let (authorization_url, state) = oauth_client
        .authorize_url(CsrfToken::new_random)
        .add_scope(Scope::new("openid".to_owned()))
        .add_scope(Scope::new("email".to_owned()))
        .add_scope(Scope::new("profile".to_owned()))
        .add_extra_param("prompt", "select_account")
        .add_extra_param("nonce", nonce.secret())
        .set_pkce_challenge(pkce_challenge)
        .url();

    tauri_plugin_opener::open_url(authorization_url.as_str(), None::<&str>)
        .map_err(|_| "SYSTEM_BROWSER_OPEN_FAILED".to_owned())?;

    let state_secret = state.secret().to_owned();
    let callback_result = tauri::async_runtime::spawn_blocking(move || {
        receive_oauth_callback(listener, &state_secret, AUTH_TIMEOUT)
    })
    .await
    .map_err(|_| "AUTH_CALLBACK_FAILED".to_owned())?;

    if let Some(main_window) = app.get_webview_window("main") {
        let _ = main_window.set_focus();
    }
    let callback = callback_result?;

    let token_client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|_| "GOOGLE_TOKEN_NETWORK_FAILED".to_owned())?;
    let token_response = token_client
        .post(GOOGLE_TOKEN_URL)
        .form(&[
            ("client_id", client_id),
            ("client_secret", client_secret),
            ("code", callback.code.as_str()),
            ("code_verifier", pkce_verifier.secret()),
            ("grant_type", "authorization_code"),
            ("redirect_uri", redirect_uri.as_str()),
        ])
        .send()
        .await
        .map_err(|_| "GOOGLE_TOKEN_NETWORK_FAILED".to_owned())?;
    if !token_response.status().is_success() {
        let provider_response = token_response.json::<GoogleTokenResponse>().await.ok();
        let provider_error = provider_response
            .as_ref()
            .and_then(|response| response.error.as_deref());
        let error_code = google_token_error_code(provider_error);
        let safe_provider_code = safe_google_error_code(provider_error);
        let safe_description = safe_google_error_description(
            provider_response
                .as_ref()
                .and_then(|response| response.error_description.as_deref()),
        );
        let mut error = match safe_provider_code {
            Some(provider_code) => format!("{error_code}:{provider_code}"),
            None => error_code.to_owned(),
        };
        if error_code == "GOOGLE_TOKEN_EXCHANGE_REJECTED" {
            if let Some(description) = safe_description {
                error.push('|');
                error.push_str(&description);
            }
        }
        return Err(error);
    }

    let token_response = token_response
        .json::<GoogleTokenResponse>()
        .await
        .map_err(|_| "GOOGLE_TOKEN_RESPONSE_INVALID".to_owned())?;

    let id_token = token_response
        .id_token
        .ok_or_else(|| "GOOGLE_ID_TOKEN_MISSING".to_owned())?;
    if !id_token_has_nonce(&id_token, nonce.secret()) {
        return Err("GOOGLE_ID_TOKEN_NONCE_MISMATCH".to_owned());
    }

    Ok(id_token)
}

fn google_token_error_code(provider_error: Option<&str>) -> &'static str {
    match provider_error {
        Some("invalid_client") | Some("unauthorized_client") | Some("redirect_uri_mismatch") => {
            "GOOGLE_OAUTH_CONFIGURATION_FAILED"
        }
        Some("invalid_grant") => "GOOGLE_AUTHORIZATION_CODE_REJECTED",
        _ => "GOOGLE_TOKEN_EXCHANGE_REJECTED",
    }
}

fn safe_google_error_code(provider_error: Option<&str>) -> Option<&str> {
    provider_error.filter(|code| {
        !code.is_empty()
            && code.len() <= 48
            && code
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
    })
}

fn safe_google_error_description(description: Option<&str>) -> Option<String> {
    let description = description?;
    let normalized = description
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric()
                || character.is_ascii_whitespace()
                || matches!(character, '.' | ',' | ':' | '_' | '-' | '/' | '(' | ')')
            {
                character
            } else {
                ' '
            }
        })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let description = normalized
        .chars()
        .take(MAX_GOOGLE_ERROR_DESCRIPTION_CHARS)
        .collect::<String>();

    (!description.is_empty()).then_some(description)
}

struct OAuthCallback {
    code: String,
}

fn receive_oauth_callback(
    listener: TcpListener,
    expected_state: &str,
    timeout: Duration,
) -> Result<OAuthCallback, String> {
    let deadline = Instant::now() + timeout;

    loop {
        if Instant::now() >= deadline {
            return Err("AUTH_CALLBACK_TIMEOUT".to_owned());
        }

        match listener.accept() {
            Ok((mut stream, peer)) => {
                if !peer.ip().is_loopback() {
                    continue;
                }

                let request_target = match read_request_target(&mut stream) {
                    Ok(target) => target,
                    Err(_) => {
                        let _ = write_callback_page(&mut stream, false);
                        continue;
                    }
                };

                let Some(query_url) = parse_callback_url(&request_target) else {
                    let _ = write_callback_page(&mut stream, false);
                    continue;
                };

                let callback_state = query_url
                    .query_pairs()
                    .find(|(key, _)| key == "state")
                    .map(|(_, value)| value.into_owned());
                if callback_state.as_deref() != Some(expected_state) {
                    let _ = write_callback_page(&mut stream, false);
                    continue;
                }

                if let Some((_, error)) = query_url.query_pairs().find(|(key, _)| key == "error") {
                    let _ = write_callback_page(&mut stream, false);
                    return Err(match error.as_ref() {
                        "access_denied" => "AUTH_CANCELLED",
                        "redirect_uri_mismatch" | "invalid_client" | "unauthorized_client" => {
                            "GOOGLE_OAUTH_CONFIGURATION_FAILED"
                        }
                        _ => "GOOGLE_AUTH_PROVIDER_FAILED",
                    }
                    .to_owned());
                }

                let code = query_url
                    .query_pairs()
                    .find(|(key, _)| key == "code")
                    .map(|(_, value)| value.into_owned());
                let Some(code) = code else {
                    let _ = write_callback_page(&mut stream, false);
                    continue;
                };

                write_callback_page(&mut stream, true)
                    .map_err(|_| "AUTH_CALLBACK_FAILED".to_owned())?;
                return Ok(OAuthCallback { code });
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(_) => return Err("AUTH_CALLBACK_FAILED".to_owned()),
        }
    }
}

fn read_request_target(stream: &mut TcpStream) -> std::io::Result<String> {
    stream.set_read_timeout(Some(Duration::from_secs(3)))?;
    let mut request = Vec::with_capacity(2048);
    let mut chunk = [0u8; 1024];

    loop {
        let bytes_read = stream.read(&mut chunk)?;
        if bytes_read == 0 {
            break;
        }

        request.extend_from_slice(&chunk[..bytes_read]);
        if request.len() > 8192 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "callback request was too large",
            ));
        }

        if request.windows(4).any(|window| window == b"\r\n\r\n") {
            break;
        }
    }

    let request = std::str::from_utf8(&request)
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidData, "invalid request"))?;
    let mut request_line = request
        .lines()
        .next()
        .unwrap_or_default()
        .split_whitespace();
    let method = request_line.next();
    let target = request_line.next();
    if method != Some("GET") {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "invalid callback method",
        ));
    }

    target
        .map(str::to_owned)
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidData, "missing target"))
}

fn parse_callback_url(target: &str) -> Option<Url> {
    if !target.starts_with("/?") && target != "/" {
        return None;
    }

    Url::parse(&format!("http://127.0.0.1{target}")).ok()
}

fn write_callback_page(stream: &mut TcpStream, success: bool) -> std::io::Result<()> {
    let (status, body) = if success {
        (
            "200 OK",
            "<!doctype html><html><head><title>EC Lyrics</title></head><body><h1>Sign-in complete</h1><p>You can close this tab and return to EC Lyrics.</p></body></html>",
        )
    } else {
        (
            "400 Bad Request",
            "<!doctype html><html><head><title>EC Lyrics</title></head><body><h1>Sign-in could not be completed</h1><p>Return to EC Lyrics and try again.</p></body></html>",
        )
    };

    write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n{body}",
        body.len()
    )
}

fn id_token_has_nonce(token: &str, expected_nonce: &str) -> bool {
    let mut pieces = token.split('.');
    let _header = pieces.next();
    let Some(payload) = pieces.next() else {
        return false;
    };

    let Ok(claims_json) = URL_SAFE_NO_PAD.decode(payload) else {
        return false;
    };
    let Ok(claims) = serde_json::from_slice::<serde_json::Value>(&claims_json) else {
        return false;
    };

    claims.get("nonce").and_then(serde_json::Value::as_str) == Some(expected_nonce)
}

fn updater_public_key() -> Option<&'static str> {
    option_env!("EC_LYRICS_TAURI_UPDATER_PUBKEY")
        .map(str::trim)
        .filter(|pubkey| !pubkey.is_empty())
}

#[tauri::command]
fn desktop_updater_enabled() -> bool {
    updater_public_key().is_some()
}

#[tauri::command]
fn open_ndi_runtime_page() -> Result<(), String> {
    tauri_plugin_opener::open_url("https://ndi.video/", None::<&str>)
        .map_err(|_| "Could not open the NDI page. Open it in your browser instead.".to_owned())
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            app.manage(ndi_capture::NdiManager::default());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            google_desktop_sign_in,
            desktop_updater_enabled,
            open_ndi_runtime_page,
            ndi_capture::ndi_start_output,
            ndi_capture::ndi_create_shared_buffer,
            ndi_capture::ndi_push_shared_frame,
            ndi_capture::ndi_get_diagnostics,
            ndi_capture::ndi_set_profiling,
            ndi_capture::ndi_push_frame,
            ndi_capture::ndi_stop_output
        ]);

    let app = if let Some(pubkey) = updater_public_key() {
        app.plugin(
            tauri_plugin_updater::Builder::new()
                .pubkey(pubkey.to_owned())
                .build(),
        )
    } else {
        app
    };

    app.run(tauri::generate_context!())
        .expect("failed to run EC Lyrics desktop app");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::SocketAddr;
    use std::thread;

    fn callback_listener() -> (TcpListener, SocketAddr) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let address = listener.local_addr().unwrap();
        (listener, address)
    }

    fn send_callback_request(address: SocketAddr, target: &str) -> String {
        let mut stream = TcpStream::connect(address).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        write!(
            stream,
            "GET {target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
        )
        .unwrap();

        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        response
    }

    fn make_id_token(payload: &[u8]) -> String {
        format!("header.{}.signature", URL_SAFE_NO_PAD.encode(payload))
    }

    #[test]
    fn callback_extracts_code_when_state_matches() {
        let (listener, address) = callback_listener();
        let receiver = thread::spawn(move || {
            receive_oauth_callback(listener, "expected-state", Duration::from_secs(2))
        });

        let response =
            send_callback_request(address, "/?code=authorization-code&state=expected-state");

        assert!(response.contains("HTTP/1.1 200 OK"));
        assert!(response.contains("Sign-in complete"));
        assert_eq!(receiver.join().unwrap().unwrap().code, "authorization-code");
    }

    #[test]
    fn callback_rejects_state_mismatch_and_times_out() {
        let (listener, address) = callback_listener();
        let timeout = Duration::from_secs(1);
        let receiver =
            thread::spawn(move || receive_oauth_callback(listener, "expected-state", timeout));

        let response = send_callback_request(address, "/?code=ignored&state=wrong-state");

        assert!(response.contains("HTTP/1.1 400 Bad Request"));
        assert!(response.contains("Sign-in could not be completed"));
        assert_eq!(
            receiver.join().unwrap().err().unwrap(),
            "AUTH_CALLBACK_TIMEOUT"
        );
    }

    #[test]
    fn callback_reports_provider_denial_and_shows_failure_page() {
        let (listener, address) = callback_listener();
        let receiver = thread::spawn(move || {
            receive_oauth_callback(listener, "expected-state", Duration::from_secs(2))
        });

        let response = send_callback_request(address, "/?error=access_denied&state=expected-state");

        assert!(response.contains("HTTP/1.1 400 Bad Request"));
        assert!(response.contains("Sign-in could not be completed"));
        assert!(!response.contains("Sign-in complete"));
        assert_eq!(receiver.join().unwrap().err().unwrap(), "AUTH_CANCELLED");
    }

    #[test]
    fn callback_maps_provider_errors_to_safe_codes() {
        for (provider_error, expected_code) in [
            ("access_denied", "AUTH_CANCELLED"),
            (
                "redirect_uri_mismatch",
                "GOOGLE_OAUTH_CONFIGURATION_FAILED",
            ),
            ("invalid_client", "GOOGLE_OAUTH_CONFIGURATION_FAILED"),
            ("unauthorized_client", "GOOGLE_OAUTH_CONFIGURATION_FAILED"),
            ("provider_specific_private_detail", "GOOGLE_AUTH_PROVIDER_FAILED"),
        ] {
            let (listener, address) = callback_listener();
            let receiver = thread::spawn(move || {
                receive_oauth_callback(listener, "expected-state", Duration::from_secs(2))
            });
            let target = format!("/?error={provider_error}&state=expected-state");

            let response = send_callback_request(address, &target);
            let error_code = receiver.join().unwrap().err().unwrap();

            assert!(response.contains("HTTP/1.1 400 Bad Request"));
            assert!(!response.contains(provider_error));
            assert_eq!(error_code, expected_code);
            assert!(!error_code.contains(provider_error));
        }
    }

    #[test]
    fn google_token_errors_map_to_safe_codes() {
        for (provider_error, expected_code) in [
            ("invalid_client", "GOOGLE_OAUTH_CONFIGURATION_FAILED"),
            ("unauthorized_client", "GOOGLE_OAUTH_CONFIGURATION_FAILED"),
            ("redirect_uri_mismatch", "GOOGLE_OAUTH_CONFIGURATION_FAILED"),
            (
                "invalid_grant",
                "GOOGLE_AUTHORIZATION_CODE_REJECTED",
            ),
            (
                "provider_specific_private_detail",
                "GOOGLE_TOKEN_EXCHANGE_REJECTED",
            ),
        ] {
            let error_code = google_token_error_code(Some(provider_error));

            assert_eq!(error_code, expected_code);
            assert!(!error_code.contains(provider_error));
        }
        assert_eq!(
            google_token_error_code(None),
            "GOOGLE_TOKEN_EXCHANGE_REJECTED"
        );
    }

    #[test]
    fn provider_error_codes_are_forwarded_only_when_safe() {
        for provider_error in ["invalid_request", "temporarily_unavailable", "error123"] {
            assert_eq!(
                safe_google_error_code(Some(provider_error)),
                Some(provider_error)
            );
        }

        for provider_error in [
            "",
            "Bad Request",
            "provider/private-detail",
            "invalid-request",
            "invalid_request\nsecret",
            "this_provider_error_code_is_longer_than_forty_eight_characters",
        ] {
            assert_eq!(safe_google_error_code(Some(provider_error)), None);
        }
        assert_eq!(safe_google_error_code(None), None);
    }

    #[test]
    fn google_error_descriptions_normalize_control_and_markup_characters() {
        assert_eq!(
            safe_google_error_description(Some("Bad\trequest <b>blocked</b>\n")),
            Some("Bad request b blocked /b".to_owned())
        );
        assert_eq!(
            safe_google_error_description(Some("<script>alert('x')</script>")),
            Some("script alert( x ) /script".to_owned())
        );
    }

    #[test]
    fn google_error_descriptions_are_optional_and_limited_to_180_characters() {
        assert_eq!(safe_google_error_description(None), None);
        assert_eq!(safe_google_error_description(Some(" \n\t ")), None);

        let at_limit = "a".repeat(MAX_GOOGLE_ERROR_DESCRIPTION_CHARS);
        assert_eq!(
            safe_google_error_description(Some(&at_limit)),
            Some(at_limit)
        );

        let over_limit = "b".repeat(MAX_GOOGLE_ERROR_DESCRIPTION_CHARS + 1);
        assert_eq!(
            safe_google_error_description(Some(&over_limit)),
            Some("b".repeat(MAX_GOOGLE_ERROR_DESCRIPTION_CHARS))
        );
    }

    #[test]
    fn callback_without_code_and_with_valid_state_times_out() {
        let (listener, address) = callback_listener();
        let timeout = Duration::from_secs(1);
        let receiver =
            thread::spawn(move || receive_oauth_callback(listener, "expected-state", timeout));

        let response = send_callback_request(address, "/?state=expected-state");

        assert!(response.contains("HTTP/1.1 400 Bad Request"));
        assert!(response.contains("Sign-in could not be completed"));
        assert_eq!(
            receiver.join().unwrap().err().unwrap(),
            "AUTH_CALLBACK_TIMEOUT"
        );
    }

    #[test]
    fn id_token_nonce_must_match_expected_value() {
        let matching_token = make_id_token(br#"{"nonce":"expected-nonce"}"#);
        let mismatched_token = make_id_token(br#"{"nonce":"other-nonce"}"#);

        assert!(id_token_has_nonce(&matching_token, "expected-nonce"));
        assert!(!id_token_has_nonce(&mismatched_token, "expected-nonce"));
    }
}
