use crate::transport::cookies::RequestCookies;
use std::collections::HashSet;
use wreq::header::{self, HeaderMap, HeaderName, HeaderValue, OrigHeaderMap};

const ACCEPT_ENCODING: &str = "accept-encoding";
const CONNECTION: &str = "connection";
const COOKIE: &str = "cookie";
const HOST: &str = "host";
const PRIORITY: &str = "priority";
/// Only Chromium-family profiles send client hints, so this header identifies them.
const CHROMIUM_MARKER: &str = "sec-ch-ua";
/// Profile headers that only make sense on a top-level navigation.
const NAVIGATION_ONLY: [&str; 2] = ["sec-fetch-user", "upgrade-insecure-requests"];

/// How browsers spell a header name on HTTP/1.1.
///
/// The spelling in an `OrigHeaderMap` only reaches the wire on HTTP/1.1; HTTP/2 lowercases every
/// name, so the browser spelling is safe to list for either protocol.
fn browser_spelling(name: &str, is_chromium: bool) -> String {
    // Chromium adds client hints under their lowercase registry names, on HTTP/1.1 too.
    if is_chromium && name.starts_with("sec-ch-") {
        return name.to_string();
    }

    match name {
        "te" => "TE".to_string(),
        "dnt" => "DNT".to_string(),
        _ => name
            .split('-')
            .map(|part| {
                let mut chars = part.chars();
                match chars.next() {
                    Some(first) => first.to_ascii_uppercase().to_string() + chars.as_str(),
                    None => String::new(),
                }
            })
            .collect::<Vec<_>>()
            .join("-"),
    }
}

/// The caller's spelling of `name` if the caller listed it, otherwise `default`.
fn caller_spelling(
    orig_headers: &[String],
    name: &str,
    default: impl FnOnce() -> String,
) -> String {
    orig_headers
        .iter()
        .find(|orig| orig.eq_ignore_ascii_case(name))
        .cloned()
        .unwrap_or_else(default)
}

pub fn build_orig_header_map(orig_headers: &[String]) -> OrigHeaderMap {
    let mut map = OrigHeaderMap::with_capacity(orig_headers.len());
    for header in orig_headers {
        map.insert(header.clone());
    }
    map
}

/// The headers of one request, laid out the way the emulated browser would send them.
#[derive(Debug)]
pub struct HeaderPlan {
    /// Profile defaults the request did not override.
    pub profile_headers: Vec<(HeaderName, HeaderValue)>,
    /// Headers supplied by the caller, without `Cookie`.
    pub headers: Vec<(String, String)>,
    /// Wire order and spelling of every planned header.
    pub order: Vec<String>,
    /// Cookies, serialized later for the protocol the connection uses.
    pub cookies: Option<RequestCookies>,
    /// Whether wreq should still merge the profile defaults itself.
    pub merge_profile_defaults: bool,
}

/// Decides which headers go on the wire and in what order.
///
/// wreq keeps a default header in its profile position when a request overrides it, and appends
/// headers the profile does not define. A request-level order list replaces that behaviour: every
/// listed name is moved ahead of the rest. Listing only the caller's headers therefore drags an
/// overridden `user-agent` or `accept-language` to the front of the request, which no browser
/// does. When a profile is active the list built here covers the whole request instead:
///
/// 1. `Host`, which every browser sends first on HTTP/1.1 (wreq adds it late, and only on
///    HTTP/1.1, so it has to be listed to move);
/// 2. for Chromium profiles on a request that is certainly HTTP/1.1, `Connection: keep-alive`;
/// 3. headers the profile does not define, in the caller's order;
/// 4. the profile's headers in profile order, using the caller's spelling and value when
///    overridden; Chromium profiles on a certain HTTP/1.1 request leave out `priority`, which
///    Chromium sends only on HTTP/2 and HTTP/3;
/// 5. for Chromium profiles, `cookie` right before `priority` (last when there is no
///    `priority`), where Chromium puts it.
///
/// Names the caller did not spell are given the browser's HTTP/1.1 spelling.
///
/// `http1` must only be set when the request cannot be sent over HTTP/2: the protocol of an
/// `https` request is chosen by ALPN after the headers are fixed, and a request planned for
/// HTTP/1.1 would lose `priority` on HTTP/2.
///
/// Without profile headers the caller's list is used as given, so a caller who turns the
/// defaults off keeps full control of the order.
pub fn plan_headers(
    headers: Vec<(String, String)>,
    orig_headers: &[String],
    profile: &HeaderMap,
    profile_enabled: bool,
    compress: bool,
    http1: bool,
) -> HeaderPlan {
    let (headers, cookies) = RequestCookies::take_from(headers);

    if !profile_enabled || profile.is_empty() {
        return HeaderPlan {
            profile_headers: Vec::new(),
            headers,
            order: orig_headers.to_vec(),
            cookies,
            merge_profile_defaults: profile_enabled,
        };
    }

    let overridden: HashSet<String> = headers
        .iter()
        .map(|(name, _)| name.to_ascii_lowercase())
        .collect();
    let is_chromium = profile.contains_key(CHROMIUM_MARKER);
    // The spelling the caller used, for HTTP/1.1 where header names keep their case.
    let spelling =
        |name: &str| caller_spelling(orig_headers, name, || browser_spelling(name, is_chromium));
    let chromium_http1 = is_chromium && http1;
    let cookie_spelling = cookies.as_ref().map(|_| spelling(COOKIE));

    let mut order = Vec::with_capacity(orig_headers.len() + profile.keys_len() + 3);
    let mut listed = HashSet::from([HOST.to_string(), CONNECTION.to_string()]);
    let mut profile_headers = Vec::with_capacity(profile.len() + 1);

    order.push(spelling(HOST));
    if chromium_http1 || overridden.contains(CONNECTION) {
        order.push(spelling(CONNECTION));
    }
    if chromium_http1 && !overridden.contains(CONNECTION) {
        profile_headers.push((header::CONNECTION, HeaderValue::from_static("keep-alive")));
    }

    for orig in orig_headers {
        let lower = orig.to_ascii_lowercase();
        if lower == COOKIE || profile.contains_key(lower.as_str()) {
            continue;
        }
        if listed.insert(lower) {
            order.push(orig.clone());
        }
    }

    // Where a cookie belongs is only known for Chromium; elsewhere it keeps its old place after
    // the caller's own headers.
    let mut pending_cookie = cookie_spelling;
    if !is_chromium {
        order.extend(pending_cookie.take());
    }

    for name in profile.keys() {
        // Advertising encodings nobody will decode would hand the caller a compressed body.
        if !compress && name == ACCEPT_ENCODING && !overridden.contains(ACCEPT_ENCODING) {
            continue;
        }
        if name == PRIORITY {
            if chromium_http1 && !overridden.contains(PRIORITY) {
                continue;
            }
            order.extend(pending_cookie.take());
        }

        if !listed.contains(name.as_str()) {
            order.push(spelling(name.as_str()));
        }

        if !overridden.contains(name.as_str()) {
            for value in profile.get_all(name) {
                profile_headers.push((name.clone(), value.clone()));
            }
        }
    }

    order.extend(pending_cookie.take());

    HeaderPlan {
        profile_headers,
        headers,
        order,
        cookies,
        merge_profile_defaults: false,
    }
}

/// Where a header of Chromium's WebSocket handshake comes from.
enum Slot {
    /// Added by wreq while sending the upgrade; only the position is ours to set.
    Wreq,
    /// Always sent by Chromium with this value.
    Fixed(&'static str),
    /// Copied from the profile's navigation headers.
    Profile,
    /// Only sent when the caller supplies it.
    Caller,
    /// The caller's other headers.
    Custom,
}

/// Chromium's WebSocket handshake, in wire order and HTTP/1.1 spelling.
const CHROMIUM_WEBSOCKET_LAYOUT: [(&str, Slot); 15] = [
    ("Host", Slot::Wreq),
    ("Connection", Slot::Wreq),
    ("Pragma", Slot::Fixed("no-cache")),
    ("Cache-Control", Slot::Fixed("no-cache")),
    ("User-Agent", Slot::Profile),
    ("Upgrade", Slot::Wreq),
    // Chromium sends the page's origin; without a page there is none to send, so only an origin
    // the caller supplies goes out.
    ("Origin", Slot::Caller),
    ("Sec-WebSocket-Version", Slot::Wreq),
    ("Accept-Encoding", Slot::Profile),
    ("Accept-Language", Slot::Profile),
    ("Cookie", Slot::Caller),
    // Chromium appends the `Sec-WebSocket-*` negotiation headers after the request's own
    // headers, so the caller's extra headers go right before them.
    ("", Slot::Custom),
    ("Sec-WebSocket-Key", Slot::Wreq),
    ("Sec-WebSocket-Extensions", Slot::Caller),
    ("Sec-WebSocket-Protocol", Slot::Wreq),
];

/// Decides which headers go on a WebSocket handshake and in what order.
///
/// A browser's handshake is not a navigation: it carries no `accept`, `sec-fetch-*`,
/// `upgrade-insecure-requests`, client hints or `priority`. For Chromium profiles the handshake
/// is laid out as Chromium sends it ([`CHROMIUM_WEBSOCKET_LAYOUT`]), taking only `user-agent`,
/// `accept-encoding` and `accept-language` from the profile. For other profiles there is no
/// reference handshake, so their headers only lose the navigation-only ones and are otherwise
/// ordered as [`plan_headers`] orders a request.
///
/// The cookie stays a plain header in `headers` (one combined field): wreq's WebSocket builder
/// takes no cookie provider, and the upgrade is an HTTP/1.1 request unless HTTP/2 is forced.
/// Without profile headers the caller's headers and order are used as given.
pub fn plan_websocket_headers(
    headers: Vec<(String, String)>,
    orig_headers: &[String],
    profile: &HeaderMap,
    profile_enabled: bool,
) -> HeaderPlan {
    if !profile_enabled || profile.is_empty() {
        return HeaderPlan {
            profile_headers: Vec::new(),
            headers,
            order: orig_headers.to_vec(),
            cookies: None,
            merge_profile_defaults: profile_enabled,
        };
    }

    if !profile.contains_key(CHROMIUM_MARKER) {
        let mut profile = profile.clone();
        for name in NAVIGATION_ONLY {
            profile.remove(name);
        }
        let cookies: Vec<(String, String)> = headers
            .iter()
            .filter(|(name, _)| name.eq_ignore_ascii_case(COOKIE))
            .cloned()
            .collect();
        let mut plan = plan_headers(headers, orig_headers, &profile, true, true, false);
        plan.cookies = None;
        plan.headers.extend(cookies);
        return plan;
    }

    let supplied: HashSet<String> = headers
        .iter()
        .map(|(name, _)| name.to_ascii_lowercase())
        .collect();
    let layout: HashSet<String> = CHROMIUM_WEBSOCKET_LAYOUT
        .iter()
        .map(|(name, _)| name.to_ascii_lowercase())
        .collect();
    let mut order = Vec::with_capacity(CHROMIUM_WEBSOCKET_LAYOUT.len() + orig_headers.len());
    let mut profile_headers = Vec::new();

    for (name, slot) in CHROMIUM_WEBSOCKET_LAYOUT {
        let lower = name.to_ascii_lowercase();
        let spelling = || caller_spelling(orig_headers, name, || name.to_string());

        match slot {
            Slot::Custom => {
                let mut listed = HashSet::new();
                for orig in orig_headers {
                    let lower = orig.to_ascii_lowercase();
                    if !layout.contains(&lower) && listed.insert(lower) {
                        order.push(orig.clone());
                    }
                }
            }
            _ if supplied.contains(&lower) => order.push(spelling()),
            Slot::Wreq => order.push(spelling()),
            Slot::Fixed(value) => {
                order.push(spelling());
                profile_headers.push((layout_name(name), HeaderValue::from_static(value)));
            }
            Slot::Profile => {
                let values: Vec<&HeaderValue> = profile.get_all(lower.as_str()).iter().collect();
                if !values.is_empty() {
                    order.push(spelling());
                    let header_name = layout_name(name);
                    for value in values {
                        profile_headers.push((header_name.clone(), value.clone()));
                    }
                }
            }
            Slot::Caller => {}
        }
    }

    HeaderPlan {
        profile_headers,
        headers,
        order,
        cookies: None,
        merge_profile_defaults: false,
    }
}

fn layout_name(name: &str) -> HeaderName {
    HeaderName::from_bytes(name.as_bytes()).expect("layout names are valid header names")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chrome_profile() -> HeaderMap {
        let mut profile = HeaderMap::new();
        for (name, value) in [
            ("sec-ch-ua", "\"Chromium\";v=\"149\""),
            ("user-agent", "Chrome"),
            ("accept", "text/html"),
            ("accept-encoding", "gzip, deflate, br, zstd"),
            ("accept-language", "en-US,en;q=0.9"),
            ("priority", "u=0, i"),
        ] {
            profile.insert(
                HeaderName::from_static(name),
                HeaderValue::from_static(value),
            );
        }
        profile
    }

    fn firefox_profile() -> HeaderMap {
        let mut profile = HeaderMap::new();
        for (name, value) in [
            ("user-agent", "Firefox"),
            ("accept", "text/html"),
            ("priority", "u=0, i"),
        ] {
            profile.insert(
                HeaderName::from_static(name),
                HeaderValue::from_static(value),
            );
        }
        profile
    }

    fn pairs(headers: &[(&str, &str)]) -> Vec<(String, String)> {
        headers
            .iter()
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect()
    }

    fn names(headers: &[(&str, &str)]) -> Vec<String> {
        headers.iter().map(|(name, _)| name.to_string()).collect()
    }

    fn profile_names(plan: &HeaderPlan) -> Vec<&str> {
        plan.profile_headers
            .iter()
            .map(|(name, _)| name.as_str())
            .collect()
    }

    #[test]
    fn keeps_profile_order_without_caller_headers() {
        let plan = plan_headers(Vec::new(), &[], &chrome_profile(), true, true, false);

        assert_eq!(
            plan.order,
            [
                "Host",
                "sec-ch-ua",
                "User-Agent",
                "Accept",
                "Accept-Encoding",
                "Accept-Language",
                "Priority"
            ]
        );
        assert_eq!(
            profile_names(&plan),
            [
                "sec-ch-ua",
                "user-agent",
                "accept",
                "accept-encoding",
                "accept-language",
                "priority"
            ]
        );
        assert!(plan.cookies.is_none());
        assert!(!plan.merge_profile_defaults);
    }

    #[test]
    fn overrides_stay_in_their_profile_position() {
        let input = [("Accept-Language", "ru-RU"), ("user-agent", "Custom")];
        let plan = plan_headers(
            pairs(&input),
            &names(&input),
            &chrome_profile(),
            true,
            true,
            false,
        );

        assert_eq!(
            plan.order,
            [
                "Host",
                "sec-ch-ua",
                "user-agent",
                "Accept",
                "Accept-Encoding",
                "Accept-Language",
                "Priority"
            ],
            "overridden headers keep the profile position and the caller's spelling"
        );
        assert_eq!(
            profile_names(&plan),
            ["sec-ch-ua", "accept", "accept-encoding", "priority"],
            "overridden defaults must not be sent twice"
        );
        assert_eq!(plan.headers, pairs(&input));
    }

    #[test]
    fn custom_headers_go_after_host_in_caller_order() {
        let input = [("X-Second", "2"), ("accept", "*/*"), ("X-First", "1")];
        let plan = plan_headers(
            pairs(&input),
            &names(&input),
            &chrome_profile(),
            true,
            true,
            false,
        );

        assert_eq!(
            plan.order[..4],
            ["Host", "X-Second", "X-First", "sec-ch-ua"]
        );
        assert_eq!(plan.order[5], "accept");
    }

    #[test]
    fn caller_host_spelling_leads() {
        let input = [("X-Custom", "1"), ("host", "example.test")];
        let plan = plan_headers(
            pairs(&input),
            &names(&input),
            &chrome_profile(),
            true,
            true,
            false,
        );

        assert_eq!(plan.order[..2], ["host", "X-Custom"]);
        assert_eq!(plan.order.iter().filter(|name| *name == "host").count(), 1);
    }

    #[test]
    fn chromium_cookie_goes_right_before_priority() {
        let input = [("Cookie", "a=1; b=2"), ("X-Custom", "1")];
        let plan = plan_headers(
            pairs(&input),
            &names(&input),
            &chrome_profile(),
            true,
            true,
            false,
        );

        assert_eq!(
            plan.order,
            [
                "Host",
                "X-Custom",
                "sec-ch-ua",
                "User-Agent",
                "Accept",
                "Accept-Encoding",
                "Accept-Language",
                "Cookie",
                "Priority"
            ]
        );
        assert_eq!(plan.headers, pairs(&[("X-Custom", "1")]));
        assert!(plan.cookies.is_some());
    }

    #[test]
    fn chromium_cookie_goes_last_without_a_priority_header() {
        let mut profile = chrome_profile();
        profile.remove(PRIORITY);

        let input = [("cookie", "a=1")];
        let plan = plan_headers(pairs(&input), &names(&input), &profile, true, true, false);

        assert_eq!(plan.order.last().map(String::as_str), Some("cookie"));
    }

    #[test]
    fn chromium_http1_layout_matches_chromium() {
        let input = [("cookie", "a=1")];
        let plan = plan_headers(pairs(&input), &[], &chrome_profile(), true, true, true);

        assert_eq!(
            plan.order,
            [
                "Host",
                "Connection",
                "sec-ch-ua",
                "User-Agent",
                "Accept",
                "Accept-Encoding",
                "Accept-Language",
                "Cookie"
            ],
            "HTTP/1.1 gets Connection second, no priority and the cookie last"
        );
        assert_eq!(
            plan.profile_headers.first(),
            Some(&(header::CONNECTION, HeaderValue::from_static("keep-alive")))
        );
        assert!(!profile_names(&plan).contains(&PRIORITY));
    }

    #[test]
    fn chromium_http1_keeps_what_the_caller_sets() {
        let input = [("connection", "close"), ("Priority", "u=1")];
        let plan = plan_headers(
            pairs(&input),
            &names(&input),
            &chrome_profile(),
            true,
            true,
            true,
        );

        assert_eq!(plan.order[..2], ["Host", "connection"]);
        assert_eq!(plan.order.last().map(String::as_str), Some("Priority"));
        assert!(!profile_names(&plan).contains(&CONNECTION));
        assert!(!profile_names(&plan).contains(&PRIORITY));
        assert_eq!(plan.headers, pairs(&input));
    }

    #[test]
    fn http1_layout_is_chromium_only() {
        let plan = plan_headers(Vec::new(), &[], &firefox_profile(), true, true, true);

        assert_eq!(plan.order, ["Host", "User-Agent", "Accept", "Priority"]);
        assert_eq!(profile_names(&plan), ["user-agent", "accept", "priority"]);
    }

    #[test]
    fn other_browsers_keep_the_cookie_after_custom_headers() {
        let input = [("X-Custom", "1"), ("cookie", "a=1")];
        let plan = plan_headers(
            pairs(&input),
            &names(&input),
            &firefox_profile(),
            true,
            true,
            false,
        );

        assert_eq!(
            plan.order,
            [
                "Host",
                "X-Custom",
                "cookie",
                "User-Agent",
                "Accept",
                "Priority"
            ]
        );
    }

    #[test]
    fn spells_names_like_browsers_on_http1() {
        assert_eq!(browser_spelling("sec-fetch-dest", true), "Sec-Fetch-Dest");
        assert_eq!(
            browser_spelling("sec-ch-ua-mobile", true),
            "sec-ch-ua-mobile"
        );
        assert_eq!(
            browser_spelling("upgrade-insecure-requests", false),
            "Upgrade-Insecure-Requests"
        );
        assert_eq!(browser_spelling("te", false), "TE");
    }

    #[test]
    fn drops_the_profile_accept_encoding_when_compression_is_off() {
        let plan = plan_headers(Vec::new(), &[], &chrome_profile(), true, false, false);

        assert!(!plan
            .order
            .iter()
            .any(|name| name.eq_ignore_ascii_case(ACCEPT_ENCODING)));
        assert!(!profile_names(&plan).contains(&ACCEPT_ENCODING));
    }

    #[test]
    fn keeps_an_explicit_accept_encoding_when_compression_is_off() {
        let input = [("accept-encoding", "gzip")];
        let plan = plan_headers(
            pairs(&input),
            &names(&input),
            &chrome_profile(),
            true,
            false,
            false,
        );

        assert!(plan.order.iter().any(|name| name == ACCEPT_ENCODING));
        assert_eq!(plan.headers, pairs(&input));
    }

    #[test]
    fn caller_order_is_untouched_when_the_profile_is_off() {
        let input = [("user-agent", "Custom"), ("Cookie", "a=1"), ("x-last", "1")];

        for (profile, enabled) in [(chrome_profile(), false), (HeaderMap::new(), true)] {
            for http1 in [false, true] {
                let plan = plan_headers(
                    pairs(&input),
                    &names(&input),
                    &profile,
                    enabled,
                    true,
                    http1,
                );

                assert_eq!(plan.order, names(&input));
                assert!(plan.profile_headers.is_empty());
                assert_eq!(plan.merge_profile_defaults, enabled);
                assert!(plan.cookies.is_some());
            }
        }
    }

    fn navigation_profile(chromium: bool) -> HeaderMap {
        let mut profile = if chromium {
            chrome_profile()
        } else {
            firefox_profile()
        };
        for (name, value) in [
            ("upgrade-insecure-requests", "1"),
            ("sec-fetch-mode", "navigate"),
            ("sec-fetch-user", "?1"),
        ] {
            profile.insert(
                HeaderName::from_static(name),
                HeaderValue::from_static(value),
            );
        }
        profile
    }

    fn planned_value<'a>(plan: &'a HeaderPlan, name: &str) -> Option<&'a str> {
        plan.profile_headers
            .iter()
            .find(|(planned, _)| planned == name)
            .and_then(|(_, value)| value.to_str().ok())
    }

    #[test]
    fn chromium_websocket_handshake_matches_chromium() {
        let input = [("Origin", "http://127.0.0.1"), ("cookie", "a=1; b=2")];
        let plan = plan_websocket_headers(
            pairs(&input),
            &names(&input),
            &navigation_profile(true),
            true,
        );

        assert_eq!(
            plan.order,
            [
                "Host",
                "Connection",
                "Pragma",
                "Cache-Control",
                "User-Agent",
                "Upgrade",
                "Origin",
                "Sec-WebSocket-Version",
                "Accept-Encoding",
                "Accept-Language",
                "cookie",
                "Sec-WebSocket-Key",
                "Sec-WebSocket-Protocol"
            ]
        );
        assert_eq!(
            profile_names(&plan),
            [
                "pragma",
                "cache-control",
                "user-agent",
                "accept-encoding",
                "accept-language"
            ],
            "navigation headers stay off the handshake"
        );
        assert_eq!(planned_value(&plan, "pragma"), Some("no-cache"));
        assert_eq!(
            planned_value(&plan, "accept-encoding"),
            Some("gzip, deflate, br, zstd")
        );
        assert_eq!(
            plan.headers,
            pairs(&input),
            "the cookie stays a plain header"
        );
        assert!(plan.cookies.is_none());
        assert!(!plan.merge_profile_defaults);
    }

    #[test]
    fn chromium_websocket_never_invents_an_origin() {
        let plan = plan_websocket_headers(Vec::new(), &[], &navigation_profile(true), true);

        assert!(!plan.order.iter().any(|name| name == "Origin"));
        assert!(!plan.order.iter().any(|name| name == "Cookie"));
    }

    #[test]
    fn chromium_websocket_places_caller_headers() {
        let input = [
            ("X-Token", "1"),
            ("user-agent", "Custom"),
            ("Pragma", "x"),
            ("sec-fetch-mode", "websocket"),
        ];
        let plan = plan_websocket_headers(
            pairs(&input),
            &names(&input),
            &navigation_profile(true),
            true,
        );

        assert_eq!(plan.order[2], "Pragma");
        assert_eq!(plan.order[4], "user-agent");
        let key = plan
            .order
            .iter()
            .position(|name| name == "Sec-WebSocket-Key")
            .unwrap();
        assert_eq!(plan.order[key - 2..key], ["X-Token", "sec-fetch-mode"]);
        assert_eq!(
            profile_names(&plan),
            ["cache-control", "accept-encoding", "accept-language"],
            "caller values replace planned ones"
        );
    }

    #[test]
    fn other_websocket_profiles_only_lose_navigation_headers() {
        let input = [("X-Token", "1"), ("Cookie", "a=1")];
        let plan = plan_websocket_headers(
            pairs(&input),
            &names(&input),
            &navigation_profile(false),
            true,
        );

        assert_eq!(
            profile_names(&plan),
            ["user-agent", "accept", "priority", "sec-fetch-mode"]
        );
        assert_eq!(plan.order[..3], ["Host", "X-Token", "Cookie"]);
        assert!(plan.cookies.is_none());
        assert!(plan
            .headers
            .contains(&("Cookie".to_string(), "a=1".to_string())));
    }

    #[test]
    fn websocket_headers_are_untouched_when_the_profile_is_off() {
        let input = [("user-agent", "Custom"), ("Cookie", "a=1")];
        let plan = plan_websocket_headers(
            pairs(&input),
            &names(&input),
            &navigation_profile(true),
            false,
        );

        assert_eq!(plan.order, names(&input));
        assert_eq!(plan.headers, pairs(&input));
        assert!(plan.profile_headers.is_empty());
        assert!(!plan.merge_profile_defaults);
    }
}
