import type {
  HttpMethod,
  NativeRequestOptions,
  ResolvedOptions,
  ResolvedRetryOptions,
  WreqInit,
} from '../../types';
import { Buffer } from 'node:buffer';
import { serializeEmulationOptions } from '../../config/emulation';
import {
  normalizeDnsOptions,
  normalizeLocalBindOptions,
  normalizeProxyOptions,
  normalizeTcpLinger,
} from '../../config/network';
import {
  normalizeCertificateAuthority,
  normalizeTlsDanger,
  normalizeTlsDebug,
  normalizeTlsIdentity,
} from '../../config/tls';
import { Headers } from '../../headers';
import {
  createNativeClientCacheKey,
  IMPLICIT_NATIVE_CLIENT_ID,
  isRandomBrowserMode,
} from '../../native/client-cache';
import { normalizeBrowserEmulation, normalizeMethod } from '../../native/index';
import { Request } from '../request';

const DEFAULT_RETRY_METHODS = ['GET', 'HEAD'] as const;
const DEFAULT_RETRY_STATUS_CODES = [408, 425, 429, 500, 502, 503, 504];
const DEFAULT_RETRY_ERROR_CODES = [
  'ECONNABORTED',
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'ERR_TIMEOUT',
];

function queryParamName(pair: string): string | undefined {
  return new URLSearchParams(pair).keys().next().value;
}

function appendQuery(url: URL, query: WreqInit['query']): void {
  if (!query) {
    return;
  }

  const params = new URLSearchParams();

  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) {
      continue;
    }

    params.set(key, String(value));
  }

  const serialized = params.toString();

  if (serialized === '') {
    return;
  }

  // Editing `url.searchParams` would re-serialize the whole query (`%20` -> `+`, `flag` ->
  // `flag=`, `,` -> `%2C`), changing the parts the caller wrote. Only the pairs that `query`
  // overrides are dropped; the rest of the original query is kept byte for byte.
  const kept = url.search
    .slice(1)
    .split('&')
    .filter((pair) => pair !== '' && !params.has(queryParamName(pair) ?? ''));

  url.search = [...kept, serialized].join('&');
}

function resolveUrl(rawUrl: string | URL, baseURL?: string, query?: WreqInit['query']): string {
  const url = baseURL ? new URL(String(rawUrl), baseURL) : new URL(String(rawUrl));

  appendQuery(url, query);

  return url.toString();
}

export function resolveRetryOptions(retry?: WreqInit['retry']): ResolvedRetryOptions {
  const configured = typeof retry === 'number' ? { limit: retry } : retry;

  return {
    limit: configured?.limit ?? 0,
    methods: configured?.methods
      ? configured.methods.map((method) => String(method).toUpperCase() as HttpMethod)
      : [...DEFAULT_RETRY_METHODS],
    statusCodes: configured?.statusCodes ?? [...DEFAULT_RETRY_STATUS_CODES],
    errorCodes: configured?.errorCodes ?? [...DEFAULT_RETRY_ERROR_CODES],
    backoff: configured?.backoff,
    shouldRetry: configured?.shouldRetry,
  };
}

function resolveNativeTimeout(timeout: number | undefined): Pick<NativeRequestOptions, 'timeout'> {
  if (timeout === undefined) {
    return {};
  }

  if (!Number.isFinite(timeout) || timeout < 0) {
    throw new TypeError('timeout must be a finite non-negative number');
  }

  return { timeout: timeout === 0 ? 0 : Math.max(1, Math.ceil(timeout)) };
}

function resolveNativeDuration<TName extends 'readTimeout' | 'connectTimeout'>(
  name: TName,
  value: number | undefined
): Pick<NativeRequestOptions, TName> | {} {
  if (value === undefined) {
    return {};
  }

  if (!Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be a finite non-negative number`);
  }

  return { [name]: value === 0 ? 0 : Math.max(1, Math.ceil(value)) } as Pick<
    NativeRequestOptions,
    TName
  >;
}

export function resolveOptions(init: WreqInit): ResolvedOptions {
  return {
    ...init,
    headers: new Headers(init.headers),
    retry: resolveRetryOptions(init.retry),
    redirect: init.redirect ?? 'follow',
    maxRedirects: init.maxRedirects ?? 20,
    throwHttpErrors: init.throwHttpErrors ?? false,
    disableDefaultHeaders: init.disableDefaultHeaders ?? false,
    compress: init.compress ?? true,
  };
}

export function createRequest(urlInput: string | URL, options: ResolvedOptions): Request {
  normalizeBrowserEmulation(options.browser);

  return new Request(resolveUrl(urlInput, options.baseURL, options.query), {
    method: normalizeMethod(options.method),
    headers: options.headers,
    body: options.body,
    multipartBoundary: options.multipartBoundary,
    signal: options.signal ?? undefined,
  });
}

export async function buildNativeRequest(
  request: Request,
  options: ResolvedOptions,
  clientId?: number
): Promise<NativeRequestOptions> {
  const { proxy, disableSystemProxy } = normalizeProxyOptions(options.proxy);
  const timeout = resolveNativeTimeout(options.timeout);
  const readTimeout = resolveNativeDuration('readTimeout', options.readTimeout);
  const connectTimeout = resolveNativeDuration('connectTimeout', options.connectTimeout);
  const localBind = normalizeLocalBindOptions(options);
  const browser = normalizeBrowserEmulation(options.browser);
  const dns = normalizeDnsOptions(options.dns);
  const tlsIdentity = normalizeTlsIdentity(options.tlsIdentity);
  const ca = normalizeCertificateAuthority(options.ca);
  const tlsDebug = normalizeTlsDebug(options.tlsDebug);
  const tlsDanger = normalizeTlsDanger(options.tlsDanger);

  if (options.http1Only && options.http2Only) {
    throw new TypeError('http1Only and http2Only cannot both be true');
  }

  // A browser with HTTP/2 switched off does not offer `h2` at all; offering it and then speaking
  // HTTP/2 with non-browser settings would be a fingerprint no browser has.
  const http2Disabled = browser.browserHttp2 === false;

  if (http2Disabled && options.http2Only) {
    throw new TypeError('browser.http2: false conflicts with http2Only');
  }

  const multipartUpload = request._prepareMultipartUpload();
  const bodyStreamUpload = multipartUpload ? undefined : request._prepareBodyStreamUpload();

  try {
    const body =
      multipartUpload || bodyStreamUpload ? undefined : await request._getBodyBytesForDispatch();

    const nativeOptions: NativeRequestOptions = {
      url: request.url,
      method: normalizeMethod(request.method),
      headers: request.headers.toTuples(),
      origHeaders: request.headers.toOriginalNames(),
      body: body ? Buffer.from(body) : undefined,
      multipart: multipartUpload?.body,
      multipartUpload,
      bodyStream: bodyStreamUpload?.body,
      bodyStreamUpload,
      ...browser,
      emulationJson: serializeEmulationOptions(options),
      proxy,
      disableSystemProxy,
      dns,
      ...timeout,
      ...readTimeout,
      ...connectTimeout,
      tcpLinger: normalizeTcpLinger(options.tcpLinger),
      poolIdleTimeout: options.poolIdleTimeout,
      poolMaxIdlePerHost: options.poolMaxIdlePerHost,
      poolMaxSize: options.poolMaxSize,
      tlsSessionCacheCapacity: options.tlsSessionCacheCapacity,
      disableDefaultHeaders: options.disableDefaultHeaders,
      compress: options.compress,
      http1Only: http2Disabled ? true : options.http1Only,
      http2Only: options.http2Only,
      ...localBind,
      tlsIdentity,
      ca,
      tlsDebug,
      tlsDanger,
      connectionGroup: options.connectionGroup,
      forbidConnectionReuse: options.forbidConnectionReuse,
    };

    // Only reachable when an init hook switched a top-level fetch to a random mode: keep the
    // per-request profile instead of pinning one for every implicit caller.
    const sharesRandomProfile =
      clientId === IMPLICIT_NATIVE_CLIENT_ID && isRandomBrowserMode(browser.browserMode);

    if (clientId !== undefined && !sharesRandomProfile) {
      nativeOptions.clientId = clientId;
      nativeOptions.clientCacheKey = createNativeClientCacheKey(nativeOptions);
    }

    return nativeOptions;
  } catch (error) {
    multipartUpload?.cancel(error);
    bodyStreamUpload?.cancel(error);
    throw error;
  }
}
