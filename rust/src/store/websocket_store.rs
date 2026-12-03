use crate::transport::types::WebSocketReadResult;
use anyhow::Result;
use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex, OnceLock,
};
use std::time::Duration;

#[derive(Debug)]
pub(crate) enum WebSocketCommand {
    Text {
        text: String,
        ack: tokio::sync::oneshot::Sender<std::result::Result<(), String>>,
    },
    Binary {
        bytes: Vec<u8>,
        ack: tokio::sync::oneshot::Sender<std::result::Result<(), String>>,
    },
    Close {
        code: Option<u16>,
        reason: Option<String>,
        /// How long to wait for the peer's close frame before tearing the connection down.
        timeout: Duration,
        ack: tokio::sync::oneshot::Sender<std::result::Result<(), String>>,
    },
}

#[derive(Debug)]
pub(crate) struct StoredWebSocket {
    pub commands: tokio::sync::mpsc::Sender<WebSocketCommand>,
    pub events: tokio::sync::Mutex<tokio::sync::mpsc::Receiver<WebSocketReadResult>>,
    /// Set when JS gives the handle up. Removing the entry alone is not enough: an in-flight read keeps
    /// the entry (and with it the command sender the socket task waits on) alive.
    pub terminated: tokio::sync::watch::Sender<bool>,
}

pub(crate) type SharedWebSocket = Arc<StoredWebSocket>;

static NEXT_WEBSOCKET_HANDLE: AtomicU64 = AtomicU64::new(1);
static WEBSOCKET_STORE: OnceLock<Mutex<HashMap<u64, SharedWebSocket>>> = OnceLock::new();

fn websocket_store() -> &'static Mutex<HashMap<u64, SharedWebSocket>> {
    WEBSOCKET_STORE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn insert_websocket(
    commands: tokio::sync::mpsc::Sender<WebSocketCommand>,
    events: tokio::sync::mpsc::Receiver<WebSocketReadResult>,
    terminated: tokio::sync::watch::Sender<bool>,
) -> u64 {
    let handle = NEXT_WEBSOCKET_HANDLE.fetch_add(1, Ordering::Relaxed);

    websocket_store()
        .lock()
        .expect("websocket store poisoned")
        .insert(
            handle,
            Arc::new(StoredWebSocket {
                commands,
                events: tokio::sync::Mutex::new(events),
                terminated,
            }),
        );

    handle
}

fn get_websocket(handle: u64) -> Result<SharedWebSocket> {
    let store = websocket_store()
        .lock()
        .map_err(|_| anyhow::anyhow!("websocket store poisoned"))?;

    store
        .get(&handle)
        .cloned()
        .ok_or_else(|| anyhow::anyhow!("Unknown websocket handle: {}", handle))
}

pub(crate) fn remove_websocket(handle: u64) -> Option<SharedWebSocket> {
    websocket_store()
        .lock()
        .expect("websocket store poisoned")
        .remove(&handle)
}

pub fn terminate_websocket(handle: u64) -> bool {
    let Some(websocket) = remove_websocket(handle) else {
        return false;
    };
    websocket.terminated.send_replace(true);
    true
}

pub async fn read_websocket_message(handle: u64) -> Result<WebSocketReadResult> {
    let websocket = get_websocket(handle)?;

    let result = {
        let mut events = websocket.events.lock().await;
        events
            .recv()
            .await
            .ok_or_else(|| anyhow::anyhow!("WebSocket event stream is closed"))
    };

    if result.is_err() || matches!(result, Ok(WebSocketReadResult::Close { .. })) {
        remove_websocket(handle);
    }

    result
}

async fn send_websocket_command(
    handle: u64,
    command: WebSocketCommand,
    acknowledgement: tokio::sync::oneshot::Receiver<std::result::Result<(), String>>,
) -> Result<()> {
    let websocket = get_websocket(handle)?;
    let result = async {
        websocket
            .commands
            .send(command)
            .await
            .map_err(|_| anyhow::anyhow!("WebSocket is already closed"))?;

        acknowledgement
            .await
            .map_err(|_| anyhow::anyhow!("WebSocket send acknowledgement was dropped"))?
            .map_err(anyhow::Error::msg)
    }
    .await;

    if result.is_err() {
        remove_websocket(handle);
    }

    result
}

pub async fn send_websocket_text(handle: u64, text: String) -> Result<()> {
    let (ack, result) = tokio::sync::oneshot::channel();
    send_websocket_command(handle, WebSocketCommand::Text { text, ack }, result).await
}

pub async fn send_websocket_binary(handle: u64, bytes: Vec<u8>) -> Result<()> {
    let (ack, result) = tokio::sync::oneshot::channel();
    send_websocket_command(handle, WebSocketCommand::Binary { bytes, ack }, result).await
}

pub async fn close_websocket(
    handle: u64,
    code: Option<u16>,
    reason: Option<String>,
    timeout: Duration,
) -> Result<()> {
    let (ack, result) = tokio::sync::oneshot::channel();
    send_websocket_command(
        handle,
        WebSocketCommand::Close {
            code,
            reason,
            timeout,
            ack,
        },
        result,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::runtime::runtime;

    fn insert_test_websocket() -> (
        u64,
        tokio::sync::mpsc::Receiver<WebSocketCommand>,
        tokio::sync::mpsc::Sender<WebSocketReadResult>,
        tokio::sync::watch::Receiver<bool>,
    ) {
        let (commands, command_receiver) = tokio::sync::mpsc::channel(1);
        let (event_sender, events) = tokio::sync::mpsc::channel(1);
        let (terminated, terminated_receiver) = tokio::sync::watch::channel(false);
        let handle = insert_websocket(commands, events, terminated);

        (handle, command_receiver, event_sender, terminated_receiver)
    }

    #[test]
    fn removes_websocket_when_event_stream_closes() {
        let (handle, _command_receiver, event_sender, _terminated) = insert_test_websocket();

        drop(event_sender);

        let error = runtime()
            .block_on(read_websocket_message(handle))
            .expect_err("closed event stream should fail");

        assert!(error.to_string().contains("event stream is closed"));
        assert!(
            get_websocket(handle).is_err(),
            "closed WebSocket remained reachable in WEBSOCKET_STORE"
        );
    }

    #[test]
    fn removes_websocket_when_command_stream_closes() {
        let (handle, command_receiver, _event_sender, _terminated) = insert_test_websocket();

        drop(command_receiver);

        let error = runtime()
            .block_on(send_websocket_text(handle, "test".to_owned()))
            .expect_err("closed command stream should fail");

        assert!(error.to_string().contains("already closed"));
        assert!(
            get_websocket(handle).is_err(),
            "closed WebSocket remained reachable in WEBSOCKET_STORE"
        );
    }

    #[test]
    fn removes_websocket_after_close_event() {
        let (handle, _command_receiver, event_sender, _terminated) = insert_test_websocket();

        runtime().block_on(async {
            event_sender
                .send(WebSocketReadResult::Close {
                    code: 1000,
                    reason: String::new(),
                    was_clean: true,
                    failure: None,
                })
                .await
                .expect("queue close event");
        });

        let result = runtime()
            .block_on(read_websocket_message(handle))
            .expect("close event should be delivered");

        assert!(matches!(
            result,
            WebSocketReadResult::Close { code: 1000, .. }
        ));
        assert!(get_websocket(handle).is_err());
    }

    #[test]
    fn terminate_signals_socket_task_even_while_a_read_is_pending() {
        let (handle, _command_receiver, _event_sender, mut terminated) = insert_test_websocket();

        runtime().block_on(async {
            // An in-flight read holds its own reference to the entry, so dropping the entry alone would
            // never let the socket task observe that JS let go of the handle.
            let read = runtime().spawn(read_websocket_message(handle));
            tokio::task::yield_now().await;

            assert!(terminate_websocket(handle));
            assert!(!terminate_websocket(handle));

            tokio::time::timeout(Duration::from_secs(1), terminated.wait_for(|value| *value))
                .await
                .expect("socket task should observe termination")
                .expect("terminated sender should still be alive");

            read.abort();
        });

        assert!(get_websocket(handle).is_err());
    }
}
