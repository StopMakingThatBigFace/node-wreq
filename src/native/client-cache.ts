import type {
  BrowserEmulationMode,
  NativeRequestOptions,
  NativeWebSocketConnectOptions,
} from '../types';
import { createHash } from 'node:crypto';

type NativeClientOptions = NativeRequestOptions | NativeWebSocketConnectOptions;

/**
 * Owner id of the native clients shared by top-level `fetch()` calls. `createClient()` instances
 * take their ids from {@link allocateNativeClientId}, which never returns it.
 */
export const IMPLICIT_NATIVE_CLIENT_ID = 0;

let nextNativeClientId = IMPLICIT_NATIVE_CLIENT_ID + 1;

/** Returns a fresh owner id for a set of native clients released together. */
export function allocateNativeClientId(): number {
  return nextNativeClientId++;
}

/** Whether a browser emulation mode picks a new profile each time a native client is built. */
export function isRandomBrowserMode(mode: BrowserEmulationMode | undefined): boolean {
  return mode === 'random' || mode === 'weighted-random';
}

const SYSTEM_PROXY_ENV = [
  'ALL_PROXY',
  'all_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'NO_PROXY',
  'no_proxy',
] as const;

/**
 * The native builder reads the proxy environment when a client is built, so a cached client would
 * otherwise keep using the proxy that was configured when it was first created. It applies to
 * every request of the client that has no `proxy` of its own.
 */
function readSystemProxyEnv(options: NativeClientOptions): unknown {
  if (options.disableSystemProxy) {
    return undefined;
  }

  return {
    // wreq ignores HTTP_PROXY when running as a CGI script.
    cgi: process.env.REQUEST_METHOD !== undefined,
    vars: SYSTEM_PROXY_ENV.map((name) => process.env[name] ?? null),
  };
}

/**
 * Builds the key under which the native layer caches a client for one owner. It covers exactly
 * the options that exist only on the native client builder: options missing here would let two
 * different configurations (for example two TLS identities) share one client.
 *
 * Browser profiles, proxies, local addresses and the HTTP version are sent with each request
 * instead; wreq keeps their connections and TLS sessions apart within one client, so they are
 * deliberately not part of the key.
 */
export function createNativeClientCacheKey(options: NativeClientOptions): string {
  const isWebSocket = 'protocols' in options;
  const material = JSON.stringify({
    transport: isWebSocket ? 'websocket' : 'http',
    disableSystemProxy: options.disableSystemProxy,
    systemProxyEnv: readSystemProxyEnv(options),
    dns: options.dns,
    timeout: isWebSocket ? options.timeout : undefined,
    connectTimeout: 'connectTimeout' in options ? options.connectTimeout : undefined,
    tcpLinger: options.tcpLinger,
    poolIdleTimeout: options.poolIdleTimeout,
    poolMaxIdlePerHost: options.poolMaxIdlePerHost,
    poolMaxSize: options.poolMaxSize,
    tlsSessionCacheCapacity: options.tlsSessionCacheCapacity,
    tlsIdentity: options.tlsIdentity,
    ca: options.ca,
    tlsDebug: options.tlsDebug,
    tlsDanger: options.tlsDanger,
  });

  // The material can hold private keys, passphrases and proxy credentials, and the native
  // store keeps one key per cached client; keep only a digest of it.
  return createHash('sha256').update(material).digest('base64url');
}
