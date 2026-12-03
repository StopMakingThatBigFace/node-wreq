use neon::prelude::*;
use std::error::Error as StdError;
use std::io;

pub(crate) const ERR_TIMEOUT: &str = "ERR_TIMEOUT";
pub(crate) const ERR_DNS: &str = "ERR_DNS";
pub(crate) const ERR_PROXY_AUTH: &str = "ERR_PROXY_AUTH";
pub(crate) const ERR_PROXY_CONNECT: &str = "ERR_PROXY_CONNECT";
pub(crate) const ERR_TLS: &str = "ERR_TLS";
pub(crate) const ERR_CONNECT: &str = "ERR_CONNECT";
pub(crate) const ERR_BODY: &str = "ERR_BODY";
pub(crate) const ERR_DECODE: &str = "ERR_DECODE";
pub(crate) const ECONNREFUSED: &str = "ECONNREFUSED";
pub(crate) const ECONNRESET: &str = "ECONNRESET";
pub(crate) const ECONNABORTED: &str = "ECONNABORTED";
pub(crate) const EPIPE: &str = "EPIPE";
pub(crate) const EHOSTUNREACH: &str = "EHOSTUNREACH";
pub(crate) const ENETUNREACH: &str = "ENETUNREACH";
pub(crate) const EADDRNOTAVAIL: &str = "EADDRNOTAVAIL";

/// Error codes use Node's errno names where an OS error is the cause, so the JS retry defaults
/// (`ECONNRESET`, `ECONNREFUSED`, ...) and user code written against `node:http` keep working.
fn io_error_code(error: &io::Error) -> Option<&'static str> {
    match error.kind() {
        io::ErrorKind::TimedOut => Some(ERR_TIMEOUT),
        io::ErrorKind::ConnectionRefused => Some(ECONNREFUSED),
        // A peer that closes mid-message is what Node reports as `ECONNRESET` ("socket hang up").
        io::ErrorKind::ConnectionReset | io::ErrorKind::UnexpectedEof => Some(ECONNRESET),
        io::ErrorKind::ConnectionAborted => Some(ECONNABORTED),
        io::ErrorKind::BrokenPipe => Some(EPIPE),
        io::ErrorKind::HostUnreachable => Some(EHOSTUNREACH),
        io::ErrorKind::NetworkUnreachable => Some(ENETUNREACH),
        io::ErrorKind::AddrNotAvailable => Some(EADDRNOTAVAIL),
        _ => None,
    }
}

fn transport_cause_code(cause: &(dyn StdError + 'static)) -> Option<&'static str> {
    if let Some(error) = cause.downcast_ref::<io::Error>() {
        // `io::Error::source()` skips the error it wraps, so look inside `Other`-style wrappers
        // (e.g. TLS streams surfacing a socket error) explicitly.
        return io_error_code(error).or_else(|| {
            error
                .get_ref()
                .and_then(|inner| transport_cause_code(inner))
        });
    }

    // The connection closed before a full response arrived. wreq-proto reports this without an
    // underlying `io::Error`, so it needs its own check.
    if cause
        .downcast_ref::<wreq_proto::Error>()
        .is_some_and(wreq_proto::Error::is_incomplete_message)
    {
        return Some(ECONNRESET);
    }

    None
}

/// Derives a stable, machine-readable code from the typed error chain. The message (which embeds
/// the request URL) is never inspected, so a URL containing e.g. "timeout" cannot change the class.
pub(crate) fn classify_error(error: &anyhow::Error) -> Option<&'static str> {
    let wreq_errors = error
        .chain()
        .filter_map(|cause| cause.downcast_ref::<wreq::Error>())
        .collect::<Vec<_>>();
    let any_wreq = |predicate: fn(&wreq::Error) -> bool| wreq_errors.iter().any(|e| predicate(e));

    if any_wreq(wreq::Error::is_timeout) {
        return Some(ERR_TIMEOUT);
    }
    if any_wreq(wreq::Error::is_dns) {
        return Some(ERR_DNS);
    }
    if any_wreq(wreq::Error::is_proxy_auth) {
        return Some(ERR_PROXY_AUTH);
    }
    // wreq reports SOCKS handshake resets as proxy failures rather than connection resets.
    if any_wreq(wreq::Error::is_proxy_connect) {
        return Some(ERR_PROXY_CONNECT);
    }
    if let Some(code) = error.chain().find_map(transport_cause_code) {
        return Some(code);
    }
    if any_wreq(wreq::Error::is_tls) {
        return Some(ERR_TLS);
    }
    if any_wreq(wreq::Error::is_connect) {
        return Some(ERR_CONNECT);
    }
    if any_wreq(wreq::Error::is_decode) {
        return Some(ERR_DECODE);
    }
    if any_wreq(wreq::Error::is_body) {
        return Some(ERR_BODY);
    }

    None
}

pub(crate) fn throw_anyhow_error<'a, C, T>(cx: &mut C, error: anyhow::Error) -> JsResult<'a, T>
where
    C: Context<'a>,
    T: Value,
{
    let code = classify_error(&error);
    let js_error = JsError::error(cx, format!("{error:#}"))?;

    if let Some(code) = code {
        let code = cx.string(code);
        js_error.set(cx, "code", code)?;
    }

    cx.throw(js_error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use anyhow::Context as _;

    #[test]
    fn classifies_io_errors_by_kind() {
        let cases = [
            (io::ErrorKind::ConnectionRefused, ECONNREFUSED),
            (io::ErrorKind::ConnectionReset, ECONNRESET),
            (io::ErrorKind::UnexpectedEof, ECONNRESET),
            (io::ErrorKind::ConnectionAborted, ECONNABORTED),
            (io::ErrorKind::BrokenPipe, EPIPE),
            (io::ErrorKind::TimedOut, ERR_TIMEOUT),
        ];

        for (kind, expected) in cases {
            let error = anyhow::Error::new(io::Error::new(kind, "boom"))
                .context("GET https://example.test/timeout-settings");

            assert_eq!(classify_error(&error), Some(expected), "{kind:?}");
        }
    }

    #[test]
    fn ignores_message_text() {
        let error = anyhow::anyhow!("operation timed out")
            .context("GET https://example.test/timeout?dns=ECONNRESET");

        assert_eq!(classify_error(&error), None);
    }

    #[test]
    fn finds_io_error_nested_below_other_errors() {
        let result: anyhow::Result<()> = Err(io::Error::other(io::Error::new(
            io::ErrorKind::ConnectionRefused,
            "refused",
        )))
        .context("outer");
        let error = result.unwrap_err();

        // `io::Error::other` keeps the inner error as its source, with kind `Other` on top.
        assert_eq!(classify_error(&error), Some(ECONNREFUSED));
    }
}
