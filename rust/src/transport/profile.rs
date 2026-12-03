use crate::store::client_store::{get_profile, insert_profile};
use std::sync::Arc;
use wreq::header::HeaderMap;
use wreq::http1::Http1Options;
use wreq::http2::Http2Options;
use wreq::tls::TlsOptions;
use wreq::{Emulation, Group};

/// The browser profile a request is sent with.
///
/// The profile travels with each request (wreq's per-request emulation) instead of being baked
/// into a client, so one native client serves every profile, proxy and local address of its owner.
/// wreq pools connections and resumes TLS sessions per emulation group, and the group of a stock
/// profile does not change when we adjust its TLS or HTTP/2 options. Every profile therefore gets a
/// group of its own, derived from the options it was resolved from, so connections and sessions
/// are never shared between fingerprints.
#[derive(Clone)]
pub struct RequestProfile {
    group: Arc<str>,
    tls_options: Option<TlsOptions>,
    http1_options: Option<Http1Options>,
    http2_options: Option<Http2Options>,
    /// Default headers of the profile, laid out per request by the header planner.
    pub headers: Arc<HeaderMap>,
}

impl RequestProfile {
    fn new(key: &str, emulation: Emulation) -> Self {
        Self {
            group: Arc::from(format!("node-wreq:{key}")),
            tls_options: emulation.tls_options,
            http1_options: emulation.http1_options,
            http2_options: emulation.http2_options,
            headers: Arc::new(emulation.headers),
        }
    }

    /// Returns the profile for one request of `owner`.
    ///
    /// An owner keeps the profile it resolved first for the same options, so the random modes
    /// keep one browser identity per client. Without an owner the freshly resolved one is used.
    pub fn for_request(owner: Option<u64>, key: &str, resolved: Emulation) -> Self {
        let Some(owner) = owner else {
            return Self::new(key, resolved);
        };

        get_profile(owner, key)
            .unwrap_or_else(|| insert_profile(owner, key.to_string(), Self::new(key, resolved)))
    }

    /// Builds the per-request emulation: TLS and HTTP options only, since headers are laid out
    /// separately.
    ///
    /// `http1_only` is for connections that offer only `http/1.1` in ALPN. Browsers send ALPS
    /// only for protocols they also offer, and the Chromium profiles carry ALPS for `h2`, so it is
    /// dropped there; such connections get a group of their own as well.
    pub fn emulation(&self, http1_only: bool) -> Emulation {
        let mut tls_options = self.tls_options.clone();
        let dropped_alps = http1_only && tls_options.as_mut().is_some_and(without_alps);
        let mut builder = Emulation::builder();

        if let Some(tls_options) = tls_options {
            builder = builder.tls_options(tls_options);
        }
        if let Some(http1_options) = self.http1_options.clone() {
            builder = builder.http1_options(http1_options);
        }
        if let Some(http2_options) = self.http2_options.clone() {
            builder = builder.http2_options(http2_options);
        }

        let group = if dropped_alps {
            format!("{}#no-alps", self.group)
        } else {
            self.group.to_string()
        };

        builder.build(Group::new(group))
    }
}

fn without_alps(tls: &mut TlsOptions) -> bool {
    if tls
        .alps_protocols
        .as_deref()
        .is_some_and(|alps| !alps.is_empty())
    {
        tls.alps_protocols = None;
        true
    } else {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wreq::tls::AlpsProtocol;

    fn profile_with_alps() -> RequestProfile {
        let tls = TlsOptions::builder()
            .alps_protocols([AlpsProtocol::HTTP2])
            .build();

        RequestProfile::new(
            "chrome",
            Emulation::builder()
                .tls_options(tls)
                .build(Group::default()),
        )
    }

    fn alps(emulation: &Emulation) -> bool {
        emulation
            .tls_options
            .as_ref()
            .and_then(|tls| tls.alps_protocols.as_deref())
            .is_some_and(|alps| !alps.is_empty())
    }

    #[test]
    fn keeps_alps_unless_only_http1_is_offered() {
        let profile = profile_with_alps();

        assert!(alps(&profile.emulation(false)));
        assert!(!alps(&profile.emulation(true)));
        assert!(
            alps(&profile.emulation(false)),
            "the stored profile must stay intact"
        );
    }

    #[test]
    fn leaves_profile_headers_to_the_header_planner() {
        let mut headers = HeaderMap::new();
        headers.insert("user-agent", "Chrome".parse().unwrap());
        let profile = RequestProfile::new(
            "chrome",
            Emulation::builder()
                .headers(headers)
                .build(Group::default()),
        );

        assert_eq!(profile.headers.len(), 1);
        assert!(profile.emulation(false).headers.is_empty());
    }

    #[test]
    fn an_owner_keeps_its_first_profile_for_the_same_options() {
        let owner = u64::MAX - 7;
        let first = RequestProfile::for_request(
            Some(owner),
            "random",
            Emulation::builder().build(Group::default()),
        );
        let mut other = HeaderMap::new();
        other.insert("user-agent", "Other".parse().unwrap());
        let second = RequestProfile::for_request(
            Some(owner),
            "random",
            Emulation::builder().headers(other).build(Group::default()),
        );

        assert!(Arc::ptr_eq(&first.headers, &second.headers));
        crate::store::client_store::remove_clients(owner);
    }
}
