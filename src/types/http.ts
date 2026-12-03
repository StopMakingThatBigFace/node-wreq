import type { Headers } from '../headers';
import type { Request as WreqRequest } from '../http/request';
import type { Response } from '../http/response';
import type { Hooks, HookState } from './hooks';
import type {
  BodyInit,
  BrowserEmulation,
  CertificateAuthority,
  CookieJar,
  DnsOptions,
  HeadersInit,
  Http1Options,
  Http2Options,
  TlsIdentity,
  HttpMethod,
  RequestTimings,
  TlsDangerOptions,
  TlsDebugOptions,
  TlsOptions,
  TlsPeerInfo,
} from './shared';

/** Input accepted by the top-level `fetch` helper and client methods. */
export type RequestInput = string | URL | WreqRequest | globalThis.Request;

/** Context passed to retry callbacks. */
export interface RetryDecisionContext {
  /** Request instance being retried. */
  request: WreqRequest;
  /** Fully resolved request options for this attempt. */
  options: ResolvedOptions;
  /** Next attempt number being evaluated. */
  attempt: number;
  /** Mutable hook state shared across the request lifecycle. */
  state: HookState;
  /** Error that triggered the retry check, when available. */
  error?: unknown;
  /** Response that triggered the retry check, when available. */
  response?: Response;
}

/** Retry policy configuration. */
export interface RetryOptions {
  /** Maximum number of additional retry attempts. */
  limit?: number;
  /** HTTP methods eligible for automatic retry (compared case-insensitively). Default `GET`, `HEAD`. */
  methods?: HttpMethod[];
  /** HTTP status codes eligible for automatic retry. */
  statusCodes?: number[];
  /**
   * Error codes eligible for automatic retry. Aborts (`ERR_ABORTED`, including
   * `AbortSignal.timeout()`) are never retried, even when listed here.
   */
  errorCodes?: string[];
  /**
   * Delay strategy returning milliseconds before the next retry. Without it retries happen
   * immediately; `Retry-After` is not applied automatically (read it from `ctx.response`).
   * Aborting the request's signal during the delay rejects right away.
   */
  backoff?: (ctx: RetryDecisionContext) => number | Promise<number>;
  /**
   * Extra veto, called once per failed attempt and only after the built-in checks passed (attempts
   * left, method, status/error code, replayable body). It can turn a retry down but cannot retry a
   * failure the built-in checks rejected; widen `statusCodes` / `errorCodes` / `methods` for that.
   */
  shouldRetry?: (ctx: RetryDecisionContext) => boolean | Promise<boolean>;
}

/** Redirect handling mode used by requests. */
export type RedirectMode = 'follow' | 'manual' | 'error';

/** A single redirect hop recorded for the response metadata. */
export interface RedirectEntry {
  /** Original URL before the redirect. */
  fromUrl: string;
  /** HTTP status code returned by the redirect response. */
  status: number;
  /** Redirect target taken from the `Location` header. */
  location: string;
  /** Final resolved URL used for the next request. */
  toUrl: string;
  /** HTTP method used for the redirected request. */
  method: HttpMethod;
}

/** Request statistics delivered through the `onStats` callback. */
export interface RequestStats {
  /** Request instance associated with this attempt. */
  request: WreqRequest;
  /** Attempt number that produced this stats payload. */
  attempt: number;
  /** Timing metrics for the attempt. */
  timings: RequestTimings;
  /** Response received for the attempt, when available. */
  response?: Response;
  /** Error raised for the attempt, when available. */
  error?: Error;
}

/** Request options accepted by `fetch`, `Request`, and client helpers. */
export interface WreqInit extends Omit<
  globalThis.RequestInit,
  'body' | 'headers' | 'method' | 'redirect' | 'signal'
> {
  /** Cache mode retained for compatibility with the browser Request API. */
  cache?: globalThis.Request['cache'];
  /** HTTP method used for the request. */
  method?: string;
  /** Request headers. */
  headers?: HeadersInit;
  /** Request body payload. */
  body?: BodyInit | null;
  /** Abort signal controlling request cancellation. */
  signal?: AbortSignal | null;
  /**
   * Base URL that relative request inputs are resolved against with standard URL rules
   * (`new URL(input, baseURL)`): absolute inputs ignore it, `'/users'` replaces the whole base path,
   * and `'users'` replaces the base's last segment unless the base ends with `/`
   * (`baseURL: 'https://api.example.com/v1/'` + `'users'` -> `/v1/users`).
   */
  baseURL?: string;
  /**
   * Query parameters added to the final request URL (before any `#fragment`). A key that is
   * already in the URL's query is replaced; the rest of the existing query is kept as written.
   * `null` / `undefined` values are skipped.
   */
  query?: Record<string, string | number | boolean | null | undefined>;
  /** Browser fingerprint profile or automatic profile selection strategy. */
  browser?: BrowserEmulation;
  /** Custom multipart boundary. FormData uses a WebKit-style boundary by default. */
  multipartBoundary?: string;
  /** Explicit proxy URL, or `false` to disable proxies entirely. */
  proxy?: string | URL | false;
  /** DNS overrides used for hostname resolution. */
  dns?: DnsOptions;
  /**
   * Total request timeout in milliseconds, **30000 (30 s) by default**; `0` disables it. It runs
   * from the start of the request until the response body has been read completely, so it also
   * bounds streaming responses, SSE and large downloads: reading the body fails once it expires.
   * Pass `timeout: 0` (optionally with `readTimeout` as an idle limit) for long-lived streams.
   * It covers one attempt; each retry and each redirect hop gets a fresh budget.
   */
  timeout?: number;
  /** Read timeout in milliseconds while receiving the response body. */
  readTimeout?: number;
  /** Connection establishment timeout in milliseconds. */
  connectTimeout?: number;
  /** Socket linger duration in milliseconds; zero requests an abortive close. */
  tcpLinger?: number;
  /** Maximum idle time for pooled connections, or `false` to disable idle expiry. */
  poolIdleTimeout?: number | false;
  /** Maximum idle pooled connections retained per origin. */
  poolMaxIdlePerHost?: number;
  /** Maximum total connections retained by the native client pool. */
  poolMaxSize?: number;
  /** Per-origin capacity of the native TLS session cache. */
  tlsSessionCacheCapacity?: number;
  /** Retry policy or retry count. */
  retry?: number | RetryOptions;
  /** Redirect handling mode. */
  redirect?: RedirectMode;
  /**
   * Maximum number of redirects followed automatically (default 20); exceeding it rejects with
   * `ERR_TOO_MANY_REDIRECTS`. Redirecting back to an earlier URL is allowed when something changed
   * (e.g. a new cookie); an exact repeat of an earlier hop rejects with `ERR_REDIRECT_LOOP`.
   */
  maxRedirects?: number;
  /**
   * Cookie jar used to read and persist cookies. A `Cookie` header you pass yourself is merged with
   * the jar's cookies (jar cookies first; on a name clash the jar's value wins). Your own cookie is
   * kept on same-origin redirect hops and dropped from the first cross-origin hop onwards.
   */
  cookieJar?: CookieJar;
  /** Throws `HTTPError` for disallowed status codes when `true`. */
  throwHttpErrors?: boolean;
  /** Custom predicate deciding which status codes are considered successful. */
  validateStatus?: (status: number) => boolean;
  /** Disables headers that the library normally injects automatically. */
  disableDefaultHeaders?: boolean;
  /** Enables transparent compression handling where supported. */
  compress?: boolean;
  /** Low-level TLS fingerprinting and transport options. */
  tlsOptions?: TlsOptions;
  /** Client certificate identity used for mTLS. */
  tlsIdentity?: TlsIdentity;
  /** Additional trusted certificate authorities. */
  ca?: CertificateAuthority;
  /** TLS diagnostic options. */
  tlsDebug?: TlsDebugOptions;
  /** Unsafe TLS toggles intended only for controlled environments. */
  tlsDanger?: TlsDangerOptions;
  /** Forces the request to use HTTP/1.x only. */
  http1Only?: boolean;
  /** Forces the request to use HTTP/2 only. */
  http2Only?: boolean;
  /** Local source address used for the outbound socket. */
  localAddress?: string;
  /** Per-family local source addresses used for the outbound socket. */
  localAddresses?: import('./shared').LocalAddresses;
  /** Network interface name used for the outbound socket. */
  interface?: string;
  /** HTTP/1.x parser and transport tuning. */
  http1Options?: Http1Options;
  /** HTTP/2 transport tuning and fingerprinting options. */
  http2Options?: Http2Options;
  /** Logical connection-pool partition for this request. */
  connectionGroup?: string | number;
  /** Discards the connection after this response instead of returning it to the pool. */
  forbidConnectionReuse?: boolean;
  /** Callback invoked after each attempt with timing and outcome data. */
  onStats?: (stats: RequestStats) => void | Promise<void>;
  /** Mutable user-defined context copied into hook state. */
  context?: Record<string, unknown>;
  /** Lifecycle hooks executed around the request. */
  hooks?: Hooks;
}

/** Retry policy after numeric shorthands and defaults are resolved. */
export interface ResolvedRetryOptions {
  /** Maximum number of additional retry attempts. */
  limit: number;
  /** HTTP methods eligible for retry. */
  methods: HttpMethod[];
  /** HTTP status codes eligible for retry. */
  statusCodes: number[];
  /** Error codes eligible for retry. */
  errorCodes: string[];
  /** Delay strategy returning milliseconds before the next retry. */
  backoff?: RetryOptions['backoff'];
  /** Predicate deciding whether the request should be retried. */
  shouldRetry?: RetryOptions['shouldRetry'];
}

/** Fully normalized request options used internally during dispatch. */
export interface ResolvedOptions extends Omit<
  WreqInit,
  | 'headers'
  | 'retry'
  | 'throwHttpErrors'
  | 'disableDefaultHeaders'
  | 'compress'
  | 'redirect'
  | 'maxRedirects'
> {
  /** Normalized request headers. */
  headers: Headers;
  /** Resolved retry policy. */
  retry: ResolvedRetryOptions;
  /** Whether disallowed status codes raise `HTTPError`. */
  throwHttpErrors: boolean;
  /** Whether automatic headers are disabled. */
  disableDefaultHeaders: boolean;
  /** Whether automatic compression support is enabled. */
  compress: boolean;
  /** Redirect handling mode. */
  redirect: RedirectMode;
  /** Maximum number of redirects followed automatically. */
  maxRedirects: number;
}

/** Extra response metadata exposed under `response.wreq`. */
export interface WreqResponseMeta {
  /** Cookies parsed from the final `Set-Cookie` state. */
  readonly cookies: Record<string, string>;
  /** Raw `Set-Cookie` header values received on the final response. */
  readonly setCookies: string[];
  /** Request timing metrics when available. */
  readonly timings?: RequestTimings;
  /** Redirect chain leading to the final response. */
  readonly redirectChain: RedirectEntry[];
  /** Parsed `content-length` header value when present. */
  readonly contentLength?: number;
  /** TLS peer certificate information when requested. */
  readonly tls?: TlsPeerInfo;
  /**
   * Converts a clone of the response body into a Node.js readable stream.
   *
   * The response itself stays readable, so every chunk the stream yields is also kept in memory for
   * the response until its body is read or cancelled. For large downloads use
   * `Readable.fromWeb(response.body)` instead, which streams without buffering.
   */
  readable(): import('node:stream').Readable;
  /** Prevents this response's connection from returning to the native pool. */
  forbidConnectionReuse(): boolean;
}
