use crate::store::runtime::runtime;
use crate::store::websocket_store::{insert_websocket, WebSocketCommand};
use crate::transport::client::{websocket_client, without_alps};
use crate::transport::headers::{build_orig_header_map, plan_websocket_headers};
use crate::transport::types::{WebSocketConnectOptions, WebSocketConnection, WebSocketReadResult};
use anyhow::{Context, Result};
use std::time::Duration;
use wreq::ws::message::{CloseCode, CloseFrame, Message};
use wreq::ws::WebSocket;
use wreq::Version;

/// Received messages buffered for JS before the socket stops being read. A bounded queue turns a slow
/// or blocked JS consumer into TCP backpressure on the peer instead of unbounded memory growth.
const WEBSOCKET_EVENT_QUEUE_CAPACITY: usize = 64;

/// Upper bound for the best-effort close frame sent when JS drops a socket without closing it.
const ABANDONED_CLOSE_TIMEOUT: Duration = Duration::from_secs(1);

fn abnormal_close() -> WebSocketReadResult {
    WebSocketReadResult::Close {
        code: 1006,
        reason: String::new(),
        was_clean: false,
        failure: None,
    }
}

/// Describes the protocol violation that made the read fail, if that is what happened.
///
/// The WebSocket standard has the client fire `error` before `close` only when it had to fail
/// the connection itself (a malformed frame, invalid UTF-8, an oversized message). A connection
/// that is reset or simply ends is an abnormal closure without an error, as in Chromium.
fn protocol_failure(error: &wreq::Error) -> Option<String> {
    use std::error::Error as _;
    use tungstenite::error::{Error, ProtocolError};

    let mut source = error.source();

    while let Some(cause) = source {
        if let Some(error) = cause.downcast_ref::<Error>() {
            return match error {
                Error::Protocol(ProtocolError::ResetWithoutClosingHandshake) => None,
                Error::Protocol(_) | Error::Utf8(_) | Error::Capacity(_) => Some(error.to_string()),
                _ => None,
            };
        }

        source = cause.source();
    }

    None
}

async fn recv_message(
    websocket: &mut Option<WebSocket>,
) -> Option<std::result::Result<Message, wreq::Error>> {
    match websocket {
        Some(websocket) => websocket.recv().await,
        None => std::future::pending().await,
    }
}

async fn close_deadline(deadline: Option<tokio::time::Instant>) {
    match deadline {
        Some(deadline) => tokio::time::sleep_until(deadline).await,
        None => std::future::pending().await,
    }
}

/// JS released the handle (finalizer, abandoned connect, failed open): say goodbye if we still can, but
/// never wait long for it.
async fn abandon(websocket: Option<WebSocket>, close_sent: bool) {
    if let Some(mut websocket) = websocket {
        if !close_sent {
            let _ = tokio::time::timeout(
                ABANDONED_CLOSE_TIMEOUT,
                websocket.send(Message::Close(None)),
            )
            .await;
        }
    }
}

async fn run_websocket_task(
    websocket: WebSocket,
    mut commands: tokio::sync::mpsc::Receiver<WebSocketCommand>,
    events: tokio::sync::mpsc::Sender<WebSocketReadResult>,
    mut terminated: tokio::sync::watch::Receiver<bool>,
) {
    // `None` once the connection is torn down; the task then only drains `pending` and `terminal`.
    let mut websocket = Some(websocket);
    // A received message waiting for room in `events`. While it is set the socket is not read, which is
    // what propagates backpressure, but commands (notably Close) keep being served.
    let mut pending: Option<WebSocketReadResult> = None;
    let mut terminal: Option<WebSocketReadResult> = None;
    let mut close_sent = false;
    let mut deadline: Option<tokio::time::Instant> = None;

    loop {
        if websocket.is_none() && pending.is_none() && terminal.is_none() {
            break;
        }

        let can_read = websocket.is_some() && pending.is_none() && terminal.is_none();
        let has_event = pending.is_some() || terminal.is_some();

        tokio::select! {
            // `watch::Ref` is not `Send`, so drop it inside the branch future.
            _ = async { let _ = terminated.wait_for(|terminated| *terminated).await; } => {
                abandon(websocket.take(), close_sent).await;
                break;
            }
            command = commands.recv() => {
                let Some(command) = command else {
                    abandon(websocket.take(), close_sent).await;
                    break;
                };

                match command {
                    WebSocketCommand::Text { text, ack } => {
                        let result = match websocket.as_mut() {
                            Some(socket) if !close_sent => socket
                                .send(Message::Text(text.into()))
                                .await
                                .map_err(|error| error.to_string()),
                            // Like a browser, data sent after the closing handshake started is
                            // discarded; the close event JS is about to read reports the closure.
                            _ => Ok(()),
                        };
                        if result.is_err() && websocket.is_some() && !close_sent {
                            websocket = None;
                            terminal = Some(abnormal_close());
                        }
                        let _ = ack.send(result);
                    }
                    WebSocketCommand::Binary { bytes, ack } => {
                        let result = match websocket.as_mut() {
                            Some(socket) if !close_sent => socket
                                .send(Message::Binary(bytes.into()))
                                .await
                                .map_err(|error| error.to_string()),
                            // Like a browser, data sent after the closing handshake started is
                            // discarded; the close event JS is about to read reports the closure.
                            _ => Ok(()),
                        };
                        if result.is_err() && websocket.is_some() && !close_sent {
                            websocket = None;
                            terminal = Some(abnormal_close());
                        }
                        let _ = ack.send(result);
                    }
                    WebSocketCommand::Close {
                        code,
                        reason,
                        timeout,
                        ack,
                    } => {
                        // Closing twice, or after the connection is gone, has nothing left to do.
                        let Some(socket) = websocket.as_mut().filter(|_| !close_sent) else {
                            let _ = ack.send(Ok(()));
                            continue;
                        };

                        let reason = reason.unwrap_or_default();
                        let frame = if code.is_none() && reason.is_empty() {
                            Message::Close(None)
                        } else {
                            Message::Close(Some(CloseFrame {
                                code: CloseCode::from(code.unwrap_or(1000)),
                                reason: reason.into(),
                            }))
                        };

                        let result = socket.send(frame).await.map_err(|error| error.to_string());
                        close_sent = true;

                        if result.is_err() {
                            websocket = None;
                            terminal = Some(abnormal_close());
                        } else {
                            // Like browsers, do not wait forever for a peer (or network) that never
                            // answers the close frame.
                            deadline = Some(tokio::time::Instant::now() + timeout);
                        }
                        let _ = ack.send(result);
                    }
                }
            }
            permit = events.reserve(), if has_event => {
                let Ok(permit) = permit else {
                    break;
                };
                if let Some(event) = pending.take().or_else(|| terminal.take()) {
                    permit.send(event);
                }
            }
            message = recv_message(&mut websocket), if can_read => {
                match message {
                    Some(Ok(Message::Text(text))) => {
                        pending = Some(WebSocketReadResult::Text(text.to_string()));
                    }
                    Some(Ok(Message::Binary(bytes))) => {
                        pending = Some(WebSocketReadResult::Binary(bytes.to_vec()));
                    }
                    Some(Ok(Message::Close(frame))) => {
                        let (code, reason) = match frame {
                            Some(frame) => (u16::from(frame.code), frame.reason.to_string()),
                            None => (1005, String::new()),
                        };

                        websocket = None;
                        terminal = Some(WebSocketReadResult::Close {
                            code,
                            reason,
                            was_clean: true,
                            failure: None,
                        });
                    }
                    Some(Ok(Message::Ping(_))) | Some(Ok(Message::Pong(_))) => {}
                    Some(Err(error)) => {
                        websocket = None;
                        terminal = Some(WebSocketReadResult::Close {
                            code: 1006,
                            reason: String::new(),
                            was_clean: false,
                            failure: protocol_failure(&error),
                        });
                    }
                    None => {
                        websocket = None;
                        terminal = Some(abnormal_close());
                    }
                }
            }
            _ = close_deadline(deadline), if deadline.is_some() && websocket.is_some() => {
                websocket = None;
                // Whatever the peer still had in flight is no longer deliverable to a CLOSING socket.
                pending = None;
                terminal = Some(abnormal_close());
            }
        }
    }
}

fn is_tls_url(url: &str) -> bool {
    ["wss://", "https://"].iter().any(|scheme| {
        url.get(..scheme.len())
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case(scheme))
    })
}

pub(crate) async fn make_websocket(
    options: WebSocketConnectOptions,
) -> Result<WebSocketConnection> {
    let stored_client = websocket_client(&options).await?;
    let client = stored_client.client;
    let profile_headers = stored_client.profile_headers;
    let WebSocketConnectOptions {
        client_id: _,
        client_cache_key: _,
        url,
        emulation,
        headers,
        orig_headers,
        proxy: _,
        disable_system_proxy: _,
        dns: _,
        timeout: _,
        tcp_linger: _,
        pool_idle_timeout: _,
        pool_max_idle_per_host: _,
        pool_max_size: _,
        tls_session_cache_capacity: _,
        disable_default_headers,
        protocols,
        force_http2,
        http_version,
        read_buffer_size,
        write_buffer_size,
        max_write_buffer_size,
        accept_unmasked_frames,
        max_frame_size,
        max_message_size,
        local_bind: _,
        tls_identity: _,
        certificate_authority: _,
        tls_debug: _,
        tls_danger: _,
    } = options;

    let mut request = client.websocket(&url);

    // An HTTP/1.1 handshake makes wreq offer only `http/1.1` in ALPN, so the profile's `h2` ALPS
    // entry has to go for this connection. That takes per-request TLS options, built from this
    // call's profile; they are only used when its headers match the cached client's, i.e. it is
    // the profile the client was built with (the random modes resolve a new one per call).
    let http2 = http_version.map_or(force_http2, |version| version == Version::HTTP_2);
    if !http2 && is_tls_url(&url) && emulation.headers == *profile_headers {
        let mut emulation = emulation;
        if without_alps(&mut emulation) {
            emulation.headers.clear();
            emulation.orig_headers = Default::default();
            request = request.emulation(emulation);
        }
    }

    let plan = plan_websocket_headers(
        headers,
        &orig_headers,
        &profile_headers,
        !disable_default_headers,
    );
    let orig_headers = build_orig_header_map(&plan.order);
    for (name, value) in plan.profile_headers {
        request = request.header(name, value);
    }
    for (key, value) in &plan.headers {
        request = request.header(key, value);
    }

    if !orig_headers.is_empty() {
        request = request.orig_headers(orig_headers);
    }

    request = request.default_headers(plan.merge_profile_defaults);

    if let Some(version) = http_version {
        request = request.version(version);
    } else if force_http2 {
        request = request.version(Version::HTTP_2);
    }

    if let Some(read_buffer_size) = read_buffer_size {
        request = request.read_buffer_size(read_buffer_size);
    }

    if let Some(write_buffer_size) = write_buffer_size {
        request = request.write_buffer_size(write_buffer_size);
    }

    if let Some(max_write_buffer_size) = max_write_buffer_size {
        request = request.max_write_buffer_size(max_write_buffer_size);
    }

    if let Some(accept_unmasked_frames) = accept_unmasked_frames {
        request = request.accept_unmasked_frames(accept_unmasked_frames);
    }

    if let Some(max_frame_size) = max_frame_size {
        request = request.max_frame_size(max_frame_size);
    }

    if let Some(max_message_size) = max_message_size {
        request = request.max_message_size(max_message_size);
    }

    if !protocols.is_empty() {
        request = request.protocols(protocols.iter().cloned());
    }

    let response = request
        .send()
        .await
        .with_context(|| format!("WS {}", url))?;

    let extensions = response
        .headers()
        .get("sec-websocket-extensions")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);

    // The upgrade response is the only HTTP response a WebSocket sees; JS persists these into the
    // cookie jar the same way it does for fetch responses.
    let set_cookies = response
        .headers()
        .get_all("set-cookie")
        .iter()
        .filter_map(|value| value.to_str().ok())
        .map(str::to_owned)
        .collect();

    let websocket = response
        .into_websocket()
        .await
        .with_context(|| format!("WS upgrade {}", url))?;

    let protocol = websocket
        .protocol()
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);

    let (command_tx, command_rx) = tokio::sync::mpsc::channel(1);
    let (event_tx, event_rx) = tokio::sync::mpsc::channel(WEBSOCKET_EVENT_QUEUE_CAPACITY);
    let (terminated_tx, terminated_rx) = tokio::sync::watch::channel(false);
    runtime().spawn(run_websocket_task(
        websocket,
        command_rx,
        event_tx,
        terminated_rx,
    ));
    let handle = insert_websocket(command_tx, event_rx, terminated_tx);

    Ok(WebSocketConnection {
        handle,
        protocol,
        extensions,
        url,
        set_cookies,
    })
}
