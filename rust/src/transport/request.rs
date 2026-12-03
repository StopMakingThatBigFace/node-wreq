use crate::store::body_store::store_body;
use crate::transport::client::request_client;
use crate::transport::cookies::parse_cookie_pair;
use crate::transport::headers::{build_orig_header_map, plan_headers};
use crate::transport::types::{
    ConnectionGroup, MultipartBodyOptions, MultipartPartOptions, RequestBody, RequestOptions,
    Response, ResponseTlsInfo,
};
use anyhow::{Context, Result};
use std::time::Duration;
use tokio_stream::wrappers::ReceiverStream;
use wreq::{
    multipart::{Form, Part},
    redirect,
    tls::TlsInfo,
    Body, Group, Method,
};

fn build_multipart(options: MultipartBodyOptions) -> Result<Form> {
    let mut form = Form::with_boundary(options.boundary).percent_encode_noop();

    for part in options.parts {
        match part {
            MultipartPartOptions::Text { name, value } => {
                form = form.text(name, value);
            }
            MultipartPartOptions::Stream {
                name,
                file_name,
                mime_type,
                length,
                receiver,
            } => {
                let stream = ReceiverStream::new(receiver);
                let body = Body::wrap_stream(stream);
                let part = Part::stream_with_length(body, length)
                    .file_name(file_name)
                    .mime_str(&mime_type)
                    .with_context(|| format!("Invalid multipart MIME type: {mime_type}"))?;

                form = form.part(name, part);
            }
        }
    }

    Ok(form)
}

fn is_plain_http(url: &str) -> bool {
    url.get(..7)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("http://"))
}

pub async fn make_request(options: RequestOptions) -> Result<Response> {
    // The headers come from the profile the client was built with, not from `options.emulation`:
    // the random modes resolve a new profile per request while a cached client keeps its first.
    let stored_client = request_client(&options).await?;
    let client = stored_client.client;
    let profile_headers = stored_client.profile_headers;
    let RequestOptions {
        client_id: _,
        client_cache_key: _,
        url,
        emulation: _,
        headers,
        orig_headers,
        method,
        body,
        proxy: _,
        disable_system_proxy: _,
        dns: _,
        timeout,
        read_timeout,
        connect_timeout: _,
        tcp_linger: _,
        pool_idle_timeout: _,
        pool_max_idle_per_host: _,
        pool_max_size: _,
        tls_session_cache_capacity: _,
        disable_default_headers,
        compress,
        http1_only,
        http2_only,
        local_bind: _,
        tls_identity: _,
        certificate_authority: _,
        tls_debug: _,
        tls_danger: _,
        connection_group,
        forbid_connection_reuse,
    } = options;

    // The protocol of an `https` request is negotiated by ALPN after the headers are fixed, so the
    // HTTP/1.1 layout is only used where nothing else can happen: a forced HTTP/1 client, or a
    // plain `http` URL, which wreq never upgrades to h2c unless HTTP/2 is forced (prior
    // knowledge).
    let http1 = http1_only || (is_plain_http(&url) && !http2_only);

    // Cookies go through a per-request provider so that wreq serializes them for the protocol the
    // connection ends up using; see `RequestCookies`.
    let plan = plan_headers(
        headers,
        &orig_headers,
        &profile_headers,
        !disable_default_headers,
        compress,
        http1,
    );
    let headers = plan.headers;
    let orig_headers = build_orig_header_map(&plan.order);

    let method = if method.is_empty() { "GET" } else { &method };
    let parsed_method = Method::from_bytes(method.as_bytes())
        .with_context(|| format!("Unsupported HTTP method: {}", method))?;

    let mut request = client.request(parsed_method, &url);

    if let Some(group) = connection_group {
        request = request.group(match group {
            ConnectionGroup::Name(name) => Group::new(name),
            ConnectionGroup::Number(number) => Group::new(number),
        });
    }

    for (name, value) in plan.profile_headers {
        request = request.header(name, value);
    }

    for (key, value) in &headers {
        request = request.header(key, value);
    }

    if let Some(cookies) = plan.cookies {
        request = request.cookie_provider(cookies);
    }

    if !orig_headers.is_empty() {
        request = request.orig_headers(orig_headers);
    }

    if let Some(body) = body {
        request = match body {
            RequestBody::Bytes(bytes) => request.body(bytes),
            RequestBody::Stream { receiver, length } => {
                if let Some(length) = length {
                    let has_content_length = headers
                        .iter()
                        .any(|(name, _)| name.eq_ignore_ascii_case("content-length"));

                    if !has_content_length {
                        request = request.header("content-length", length);
                    }
                }

                request.body(Body::wrap_stream(ReceiverStream::new(receiver)))
            }
            RequestBody::Multipart(options) => request.multipart(build_multipart(options)?),
        };
    }

    if let Some(timeout) = timeout {
        request = request.timeout(Duration::from_millis(timeout));
    }
    if let Some(read_timeout) = read_timeout {
        request = request.read_timeout(Duration::from_millis(read_timeout));
    }
    request = request.redirect(redirect::Policy::none());
    request = request.default_headers(plan.merge_profile_defaults);
    request = request.gzip(compress);
    request = request.brotli(compress);
    request = request.zstd(compress);
    request = request.deflate(compress);

    let response = request
        .send()
        .await
        .with_context(|| format!("{} {}", method, url))?;

    if forbid_connection_reuse {
        response.forbid_recycle();
    }

    let tls_info = response
        .extensions()
        .get::<TlsInfo>()
        .cloned()
        .map(|tls_info| ResponseTlsInfo {
            peer_certificate: tls_info.peer_certificate().map(|cert| cert.to_vec()),
            peer_certificate_chain: tls_info
                .peer_certificate_chain()
                .map(|chain| chain.map(|cert| cert.to_vec()).collect()),
        });

    let status = response.status().as_u16();
    let final_url = response.uri().to_string();

    let mut response_headers = Vec::new();
    for (key, value) in response.headers() {
        if let Ok(value_str) = value.to_str() {
            response_headers.push((key.to_string(), value_str.to_string()));
        }
    }

    let mut cookies = std::collections::HashMap::new();
    let mut set_cookies = Vec::new();
    for cookie_header in response.headers().get_all("set-cookie") {
        if let Ok(cookie_str) = cookie_header.to_str() {
            set_cookies.push(cookie_str.to_string());

            if let Some((key, value)) = parse_cookie_pair(cookie_str) {
                cookies.insert(key, value);
            }
        }
    }

    let body_handle = store_body(response);

    Ok(Response {
        status,
        headers: response_headers,
        body_handle,
        cookies,
        set_cookies,
        tls_info,
        url: final_url,
    })
}
