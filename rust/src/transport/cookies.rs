use wreq::{
    cookie::{CookieStore, Cookies},
    header::HeaderValue,
    Uri, Version,
};

pub fn parse_cookie_pair(set_cookie: &str) -> Option<(String, String)> {
    let pair = set_cookie.split(';').next()?.trim();
    let (name, value) = pair.split_once('=')?;

    Some((name.to_string(), value.to_string()))
}

/// Serves one request's `Cookie` header in the shape the negotiated protocol calls for.
///
/// The cookies themselves are chosen in JS (a user-supplied jar or a manual header). Handing them
/// to wreq as a per-request cookie provider instead of a plain header defers serialization until a
/// connection is picked: HTTP/1.1 gets the single combined field value, while HTTP/2 and HTTP/3
/// get one field per cookie pair, as browsers send them.
#[derive(Debug)]
pub struct RequestCookies {
    combined: HeaderValue,
    pairs: Vec<HeaderValue>,
}

impl RequestCookies {
    /// Splits `Cookie` headers out of `headers`.
    ///
    /// Returns the headers unchanged and no provider when there is no cookie to send or a value
    /// cannot be represented as a header, so that the request fails the same way it would have
    /// with a plain header.
    pub fn take_from(headers: Vec<(String, String)>) -> (Vec<(String, String)>, Option<Self>) {
        let values: Vec<&str> = headers
            .iter()
            .filter(|(name, _)| name.eq_ignore_ascii_case("cookie"))
            .map(|(_, value)| value.as_str())
            .collect();

        let Some(cookies) = Self::from_values(&values) else {
            return (headers, None);
        };

        let headers = headers
            .into_iter()
            .filter(|(name, _)| !name.eq_ignore_ascii_case("cookie"))
            .collect();

        (headers, Some(cookies))
    }

    fn from_values(values: &[&str]) -> Option<Self> {
        let combined = match values {
            [] => return None,
            // A single header is forwarded byte for byte on HTTP/1.1.
            [value] => HeaderValue::from_str(value).ok()?,
            values => HeaderValue::from_str(&values.join("; ")).ok()?,
        };

        let pairs = values
            .iter()
            .flat_map(|value| value.split(';'))
            .map(|pair| pair.trim_matches(|c| c == ' ' || c == '\t'))
            .filter(|pair| !pair.is_empty())
            .map(HeaderValue::from_str)
            .collect::<Result<Vec<_>, _>>()
            .ok()?;

        if pairs.is_empty() {
            return None;
        }

        Some(Self { combined, pairs })
    }
}

impl CookieStore for RequestCookies {
    fn set_cookies(&self, _cookie_headers: &mut dyn Iterator<Item = &HeaderValue>, _uri: &Uri) {
        // `Set-Cookie` is reported to JS with the response and persisted by the jar there.
    }

    fn cookies(&self, _uri: &Uri, version: Version) -> Cookies {
        if matches!(version, Version::HTTP_2 | Version::HTTP_3) {
            Cookies::Uncompressed(self.pairs.clone())
        } else {
            Cookies::Compressed(self.combined.clone())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect()
    }

    fn serialize(cookies: &RequestCookies, version: Version) -> Vec<String> {
        let uri = Uri::from_static("https://example.com/");

        match cookies.cookies(&uri, version) {
            Cookies::Compressed(value) => vec![value.to_str().unwrap().to_string()],
            Cookies::Uncompressed(values) => values
                .iter()
                .map(|value| value.to_str().unwrap().to_string())
                .collect(),
            _ => Vec::new(),
        }
    }

    #[test]
    fn leaves_headers_alone_without_a_cookie() {
        let input = headers(&[("accept", "*/*"), ("x-test", "1")]);
        let (rest, cookies) = RequestCookies::take_from(input.clone());

        assert_eq!(rest, input);
        assert!(cookies.is_none());
    }

    #[test]
    fn removes_the_cookie_header_case_insensitively() {
        let (rest, cookies) = RequestCookies::take_from(headers(&[
            ("X-Before", "1"),
            ("Cookie", "a=1; b=2"),
            ("X-After", "2"),
        ]));

        assert_eq!(rest, headers(&[("X-Before", "1"), ("X-After", "2")]));
        assert!(cookies.is_some());
    }

    #[test]
    fn keeps_one_combined_value_for_http1() {
        let (_, cookies) = RequestCookies::take_from(headers(&[("cookie", "a=1;b=2;  c=x=y")]));
        let cookies = cookies.unwrap();

        assert_eq!(
            serialize(&cookies, Version::HTTP_11),
            ["a=1;b=2;  c=x=y"],
            "the HTTP/1.1 value must be forwarded untouched"
        );
        assert_eq!(serialize(&cookies, Version::HTTP_10), ["a=1;b=2;  c=x=y"]);
    }

    #[test]
    fn splits_pairs_for_http2_and_http3() {
        let (_, cookies) = RequestCookies::take_from(headers(&[("cookie", "a=1;b=2;  c=x=y; ")]));
        let cookies = cookies.unwrap();

        assert_eq!(
            serialize(&cookies, Version::HTTP_2),
            ["a=1", "b=2", "c=x=y"]
        );
        assert_eq!(
            serialize(&cookies, Version::HTTP_3),
            ["a=1", "b=2", "c=x=y"]
        );
    }

    #[test]
    fn merges_repeated_cookie_headers() {
        let (rest, cookies) =
            RequestCookies::take_from(headers(&[("cookie", "a=1"), ("Cookie", "b=2; c=3")]));
        let cookies = cookies.unwrap();

        assert!(rest.is_empty());
        assert_eq!(serialize(&cookies, Version::HTTP_11), ["a=1; b=2; c=3"]);
        assert_eq!(serialize(&cookies, Version::HTTP_2), ["a=1", "b=2", "c=3"]);
    }

    #[test]
    fn falls_back_to_a_plain_header_for_unrepresentable_values() {
        let input = headers(&[("cookie", "a=1\nb=2")]);
        let (rest, cookies) = RequestCookies::take_from(input.clone());

        assert_eq!(rest, input, "the invalid header must still reach wreq");
        assert!(cookies.is_none());
    }

    #[test]
    fn ignores_a_cookie_header_without_pairs() {
        let input = headers(&[("cookie", " ; ")]);
        let (rest, cookies) = RequestCookies::take_from(input.clone());

        assert_eq!(rest, input);
        assert!(cookies.is_none());
    }
}
