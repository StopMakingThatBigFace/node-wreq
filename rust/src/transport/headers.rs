use crate::transport::cookies::RequestCookies;
use std::collections::HashSet;
use wreq::header::{HeaderMap, HeaderName, HeaderValue, OrigHeaderMap};

const ACCEPT_ENCODING: &str = "accept-encoding";
const COOKIE: &str = "cookie";
const PRIORITY: &str = "priority";
/// Only Chromium-family profiles send client hints, so this header identifies them.
const CHROMIUM_MARKER: &str = "sec-ch-ua";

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
/// 1. headers the profile does not define, in the caller's order;
/// 2. the profile's headers in profile order, using the caller's spelling and value when
///    overridden;
/// 3. for Chromium profiles, `cookie` right before `priority` (last when the profile has no
///    `priority`), where Chromium puts it.
///
/// Without profile headers the caller's list is used as given, so a caller who turns the
/// defaults off keeps full control of the order.
pub fn plan_headers(
    headers: Vec<(String, String)>,
    orig_headers: &[String],
    profile: &HeaderMap,
    profile_enabled: bool,
    compress: bool,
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
    // The spelling the caller used, for HTTP/1.1 where header names keep their case.
    let spelling = |name: &str| {
        orig_headers
            .iter()
            .find(|orig| orig.eq_ignore_ascii_case(name))
            .cloned()
            .unwrap_or_else(|| name.to_string())
    };
    let is_chromium = profile.contains_key(CHROMIUM_MARKER);
    let cookie_spelling = cookies.as_ref().map(|_| spelling(COOKIE));

    let mut order = Vec::with_capacity(orig_headers.len() + profile.keys_len() + 1);
    let mut listed = HashSet::new();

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

    let mut profile_headers = Vec::with_capacity(profile.len());

    for name in profile.keys() {
        // Advertising encodings nobody will decode would hand the caller a compressed body.
        if !compress && name == ACCEPT_ENCODING && !overridden.contains(ACCEPT_ENCODING) {
            continue;
        }
        if name == PRIORITY {
            order.extend(pending_cookie.take());
        }

        order.push(spelling(name.as_str()));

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
        let plan = plan_headers(Vec::new(), &[], &chrome_profile(), true, true);

        assert_eq!(
            plan.order,
            [
                "sec-ch-ua",
                "user-agent",
                "accept",
                "accept-encoding",
                "accept-language",
                "priority"
            ]
        );
        assert_eq!(profile_names(&plan), plan.order);
        assert!(plan.cookies.is_none());
        assert!(!plan.merge_profile_defaults);
    }

    #[test]
    fn overrides_stay_in_their_profile_position() {
        let input = [("Accept-Language", "ru-RU"), ("User-Agent", "Custom")];
        let plan = plan_headers(pairs(&input), &names(&input), &chrome_profile(), true, true);

        assert_eq!(
            plan.order,
            [
                "sec-ch-ua",
                "User-Agent",
                "accept",
                "accept-encoding",
                "Accept-Language",
                "priority"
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
    fn custom_headers_go_first_in_caller_order() {
        let input = [("X-Second", "2"), ("accept", "*/*"), ("X-First", "1")];
        let plan = plan_headers(pairs(&input), &names(&input), &chrome_profile(), true, true);

        assert_eq!(plan.order[..3], ["X-Second", "X-First", "sec-ch-ua"]);
        assert_eq!(plan.order[4], "accept");
    }

    #[test]
    fn chromium_cookie_goes_right_before_priority() {
        let input = [("Cookie", "a=1; b=2"), ("X-Custom", "1")];
        let plan = plan_headers(pairs(&input), &names(&input), &chrome_profile(), true, true);

        assert_eq!(
            plan.order,
            [
                "X-Custom",
                "sec-ch-ua",
                "user-agent",
                "accept",
                "accept-encoding",
                "accept-language",
                "Cookie",
                "priority"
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
        let plan = plan_headers(pairs(&input), &names(&input), &profile, true, true);

        assert_eq!(plan.order.last().map(String::as_str), Some("cookie"));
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
        );

        assert_eq!(
            plan.order,
            ["X-Custom", "cookie", "user-agent", "accept", "priority"]
        );
    }

    #[test]
    fn drops_the_profile_accept_encoding_when_compression_is_off() {
        let plan = plan_headers(Vec::new(), &[], &chrome_profile(), true, false);

        assert!(!plan.order.iter().any(|name| name == ACCEPT_ENCODING));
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
        );

        assert!(plan.order.iter().any(|name| name == ACCEPT_ENCODING));
        assert_eq!(plan.headers, pairs(&input));
    }

    #[test]
    fn caller_order_is_untouched_when_the_profile_is_off() {
        let input = [("user-agent", "Custom"), ("Cookie", "a=1"), ("x-last", "1")];

        for (profile, enabled) in [(chrome_profile(), false), (HeaderMap::new(), true)] {
            let plan = plan_headers(pairs(&input), &names(&input), &profile, enabled, true);

            assert_eq!(plan.order, names(&input));
            assert!(plan.profile_headers.is_empty());
            assert_eq!(plan.merge_profile_defaults, enabled);
            assert!(plan.cookies.is_some());
        }
    }
}
