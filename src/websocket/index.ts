import type {
  NativeWebSocketReadResult,
  WebSocketBinaryType,
  WebSocketEventMap,
  WebSocketInit,
} from '../types';
import { getEventListeners } from 'node:events';
import { serializeEmulationOptions } from '../config/emulation';
import {
  normalizeDnsOptions,
  normalizeLocalBindOptions,
  normalizeProxyOptions,
  normalizeTcpLinger,
} from '../config/network';
import {
  normalizeCertificateAuthority,
  normalizeTlsDanger,
  normalizeTlsDebug,
  normalizeTlsIdentity,
} from '../config/tls';
import { WebSocketError } from '../errors';
import { loadCookiesIntoHeaders, toCookieOriginUrl } from '../http/pipeline/cookies';
import {
  createNativeClientCacheKey,
  IMPLICIT_NATIVE_CLIENT_ID,
  isRandomBrowserMode,
} from '../native/client-cache';
import {
  nativeWebSocketClose,
  nativeWebSocketCancelConnect,
  nativeWebSocketConnect,
  nativeWebSocketRead,
  nativeWebSocketSendBinary,
  nativeWebSocketSendText,
  nativeWebSocketTerminate,
  normalizeBrowserEmulation,
} from '../native/index';
import { CloseEvent } from './close-event';
import {
  getSendByteLength,
  normalizeSendData,
  snapshotSendData,
  toMessageEventData,
} from './send-data';
import {
  normalizeHeaders,
  normalizeProtocols,
  resolveWebSocketUrl,
  validateCloseCode,
  validateCloseReason,
} from './validation';

// Chromium's limits: 240 s for the opening handshake, 60 s for the closing one.
const DEFAULT_TIMEOUT = 240_000;
const DEFAULT_CLOSE_TIMEOUT = 60_000;

function resolveCloseTimeout(closeTimeout: number | undefined): number {
  if (closeTimeout === undefined) {
    return DEFAULT_CLOSE_TIMEOUT;
  }

  if (!Number.isFinite(closeTimeout) || closeTimeout < 0) {
    throw new TypeError('closeTimeout must be a finite non-negative number');
  }

  return Math.ceil(closeTimeout);
}

/**
 * Native resources of one socket. Kept separate from the WebSocket object so the read loop and the
 * finalizer can reach the handle without keeping the WebSocket itself alive.
 */
interface NativeSocketState {
  handle?: number;
}

function releaseNativeSocket(native: NativeSocketState): void {
  if (native.handle === undefined) {
    return;
  }

  const handle = native.handle;

  native.handle = undefined;
  nativeWebSocketTerminate(handle);
}

// A socket dropped by user code without close() would otherwise keep its native task, TCP connection
// and store entry until process exit.
const nativeSocketFinalizer = new FinalizationRegistry<NativeSocketState>(releaseNativeSocket);

// Sockets that must not be garbage collected even when user code holds no reference, mirroring the
// WHATWG rule: while CONNECTING with open/message/error/close listeners, or OPEN/CLOSING with
// message/error/close listeners. The read loop itself only holds a WeakRef.
const retainedSockets = new Set<object>();
const CONNECTING_RETAINING_EVENTS = ['open', 'message', 'error', 'close'];
const OPEN_RETAINING_EVENTS = ['message', 'error', 'close'];

function resolveNativeTimeout(
  timeout: number | undefined
): Pick<import('../types').NativeWebSocketConnectOptions, 'timeout'> {
  if (timeout === undefined) {
    return { timeout: DEFAULT_TIMEOUT };
  }

  if (!Number.isFinite(timeout) || timeout < 0) {
    throw new TypeError('timeout must be a finite non-negative number');
  }

  return { timeout: timeout === 0 ? 0 : Math.max(1, Math.ceil(timeout)) };
}

function resolveNativeWebSocketSize(
  value: number | undefined,
  name: 'maxFrameSize' | 'maxMessageSize'
): Partial<
  Pick<import('../types').NativeWebSocketConnectOptions, 'maxFrameSize' | 'maxMessageSize'>
> {
  if (value === undefined) {
    return {};
  }

  if (!Number.isFinite(value) || value <= 0) {
    throw new TypeError(`${name} must be a finite positive number`);
  }

  return { [name]: Math.max(1, Math.ceil(value)) };
}

function resolveNativeWebSocketBufferSize(
  value: number | undefined,
  name: 'readBufferSize' | 'writeBufferSize' | 'maxWriteBufferSize'
): Partial<
  Pick<
    import('../types').NativeWebSocketConnectOptions,
    'readBufferSize' | 'writeBufferSize' | 'maxWriteBufferSize'
  >
> {
  if (value === undefined) {
    return {};
  }

  if (!Number.isFinite(value) || value <= 0) {
    throw new TypeError(`${name} must be a finite positive number`);
  }

  return { [name]: Math.max(1, Math.ceil(value)) };
}

// Derived from EventTarget so the signatures match both Node's and the DOM's typings.
type GenericEventListener = Parameters<EventTarget['addEventListener']>[1];
type AddListenerOptions = Parameters<EventTarget['addEventListener']>[2];
type RemoveListenerOptions = Parameters<EventTarget['removeEventListener']>[2];

type WebSocketEventListener<K extends keyof WebSocketEventMap> =
  | ((event: WebSocketEventMap[K]) => void)
  | { handleEvent(event: WebSocketEventMap[K]): void }
  | null;

type OpenHandler = ((event: Event) => void) | null;
type MessageHandler = ((event: MessageEvent) => void) | null;
type CloseHandler = ((event: CloseEvent) => void) | null;
type ErrorHandler = ((event: Event) => void) | null;

const NATIVE_CLIENT_ID = Symbol('node-wreq.nativeClientId');

type InternalWebSocketInit = WebSocketInit & { [NATIVE_CLIENT_ID]?: number };
type ReadOutcome = { result: NativeWebSocketReadResult } | { error: unknown };
type WebSocketConstructorOptions = WebSocketInit | string | string[];

export { CloseEvent };

/** Browser-style WebSocket implementation backed by the native transport. */
export class WebSocket extends EventTarget {
  /** Connecting state constant. */
  static readonly CONNECTING = 0;
  /** Open state constant. */
  static readonly OPEN = 1;
  /** Closing state constant. */
  static readonly CLOSING = 2;
  /** Closed state constant. */
  static readonly CLOSED = 3;

  /** Connecting state constant exposed on instances. */
  readonly CONNECTING = WebSocket.CONNECTING;
  /** Open state constant exposed on instances. */
  readonly OPEN = WebSocket.OPEN;
  /** Closing state constant exposed on instances. */
  readonly CLOSING = WebSocket.CLOSING;
  /** Closed state constant exposed on instances. */
  readonly CLOSED = WebSocket.CLOSED;

  /** Final connected WebSocket URL. */
  readonly url: string;
  /** Negotiated extensions string returned by the server. */
  readonly extensions: string;
  /** Promise resolved when the connection reaches the open state. */
  readonly opened: Promise<void>;
  #resolveOpened!: () => void;
  #rejectOpened!: (reason?: unknown) => void;
  #readyState = WebSocket.CONNECTING;
  #native: NativeSocketState = {};
  #closeTimeout = DEFAULT_CLOSE_TIMEOUT;
  #connectHandle?: number;
  #protocol = '';
  #binaryType: WebSocketBinaryType;
  #bufferedAmount = 0;
  #sendQueue = Promise.resolve();
  #settled = false;
  #openSettled = false;
  #closeEnqueued = false;
  #closeRequest: { code?: number; reason?: string } | null = null;
  #onopen: OpenHandler = null;
  #onmessage: MessageHandler = null;
  #onclose: CloseHandler = null;
  #onerror: ErrorHandler = null;

  /** Creates and starts connecting a new WebSocket instance. */
  constructor(url: string | URL, protocolsOrInit: WebSocketConstructorOptions = {}) {
    super();

    const init: WebSocketInit =
      typeof protocolsOrInit === 'string' || Array.isArray(protocolsOrInit)
        ? { protocols: protocolsOrInit }
        : protocolsOrInit;

    this.url = resolveWebSocketUrl(url, init);
    normalizeBrowserEmulation(init.browser);

    const headers = normalizeHeaders(init.headers);
    const protocols = normalizeProtocols(init.protocols);

    if (protocols.length > 0 && headers.has('sec-websocket-protocol')) {
      throw new DOMException(
        'Do not provide sec-websocket-protocol header when protocols option is used',
        'SyntaxError'
      );
    }

    this.extensions = '';
    this.#binaryType = init.binaryType ?? 'blob';
    this.opened = new Promise<void>((resolve, reject) => {
      this.#resolveOpened = resolve;
      this.#rejectOpened = reject;
    });

    void this.opened.catch(() => undefined);

    nativeSocketFinalizer.register(this, this.#native, this.#native);

    void this.#connect(init, headers, protocols, (init as InternalWebSocketInit)[NATIVE_CLIENT_ID]);
  }

  /** Current WebSocket ready state. */
  get readyState(): number {
    return this.#readyState;
  }

  /** Negotiated subprotocol, or an empty string when none was selected. */
  get protocol(): string {
    return this.#protocol;
  }

  /** Binary representation used for incoming binary messages. */
  get binaryType(): WebSocketBinaryType {
    return this.#binaryType;
  }

  /** Updates the binary representation used for incoming binary messages. */
  set binaryType(value: WebSocketBinaryType) {
    if (value !== 'blob' && value !== 'arraybuffer') {
      return;
    }

    this.#binaryType = value;
  }

  /** Number of bytes queued for sending but not yet flushed. */
  get bufferedAmount(): number {
    return this.#bufferedAmount;
  }

  /** Event handler invoked when the socket opens. */
  get onopen(): OpenHandler {
    return this.#onopen;
  }

  /** Registers an event handler invoked when the socket opens. */
  set onopen(handler: OpenHandler) {
    this.#setEventHandler('open', this.#onopen, handler);
    this.#onopen = handler;
  }

  /** Event handler invoked when a message is received. */
  get onmessage(): MessageHandler {
    return this.#onmessage;
  }

  /** Registers an event handler invoked when a message is received. */
  set onmessage(handler: MessageHandler) {
    this.#setEventHandler('message', this.#onmessage, handler);
    this.#onmessage = handler;
  }

  /** Event handler invoked when the socket closes. */
  get onclose(): CloseHandler {
    return this.#onclose;
  }

  /** Registers an event handler invoked when the socket closes. */
  set onclose(handler: CloseHandler) {
    this.#setEventHandler('close', this.#onclose, handler);
    this.#onclose = handler;
  }

  /** Event handler invoked when the socket reports an error. */
  get onerror(): ErrorHandler {
    return this.#onerror;
  }

  /** Registers an event handler invoked when the socket reports an error. */
  set onerror(handler: ErrorHandler) {
    this.#setEventHandler('error', this.#onerror, handler);
    this.#onerror = handler;
  }

  /** Registers a listener; `open`, `message`, `close` and `error` events are typed. */
  addEventListener<K extends keyof WebSocketEventMap>(
    type: K,
    listener: WebSocketEventListener<K>,
    options?: AddListenerOptions
  ): void;
  addEventListener(
    type: string,
    listener: GenericEventListener,
    options?: AddListenerOptions
  ): void;
  addEventListener(type: string, listener: unknown, options?: AddListenerOptions): void {
    super.addEventListener(type, listener as GenericEventListener, options);
    this.#updateRetention();
  }

  /** Removes a listener previously registered with `addEventListener`. */
  removeEventListener<K extends keyof WebSocketEventMap>(
    type: K,
    listener: WebSocketEventListener<K>,
    options?: RemoveListenerOptions
  ): void;
  removeEventListener(
    type: string,
    listener: GenericEventListener,
    options?: RemoveListenerOptions
  ): void;
  removeEventListener(type: string, listener: unknown, options?: RemoveListenerOptions): void {
    super.removeEventListener(type, listener as GenericEventListener, options);
    this.#updateRetention();
  }

  /** Queues a text or binary message for sending. */
  send(data: string | Blob | ArrayBuffer | ArrayBufferView): void {
    const queuedBytes = getSendByteLength(data);

    if (this.#readyState === WebSocket.CONNECTING) {
      throw new DOMException('WebSocket is not open', 'InvalidStateError');
    }

    this.#bufferedAmount += queuedBytes;

    if (this.#readyState !== WebSocket.OPEN || this.#native.handle === undefined) {
      return;
    }

    const handle = this.#native.handle;
    const queuedData = snapshotSendData(data);

    this.#sendQueue = this.#sendQueue
      .then(async () => {
        const normalized = await normalizeSendData(queuedData);

        if (normalized.type === 'text') {
          await nativeWebSocketSendText(handle, normalized.data);

          return;
        }

        await nativeWebSocketSendBinary(handle, normalized.data);
      })
      .catch((error: unknown) => {
        // A send that loses the race with the connection closing must not fire events after `close`.
        if (!this.#settled) {
          this.#handleError(error);
        }
      })
      .finally(() => {
        this.#bufferedAmount = Math.max(0, this.#bufferedAmount - queuedBytes);
      });
  }

  /** Starts the closing handshake. */
  close(code?: number, reason?: string): void {
    const normalizedReason = reason ?? '';

    if (code !== undefined) {
      validateCloseCode(code);
    }

    validateCloseReason(normalizedReason);

    if (this.#readyState === WebSocket.CLOSING || this.#readyState === WebSocket.CLOSED) {
      return;
    }

    const wasConnecting = this.#readyState === WebSocket.CONNECTING;

    this.#readyState = WebSocket.CLOSING;
    this.#updateRetention();
    this.#closeRequest = {
      code,
      reason: code === undefined && normalizedReason === '' ? undefined : normalizedReason,
    };

    if (wasConnecting) {
      const error = new WebSocketError('WebSocket was closed before opening');

      this.#rejectOpen(error);

      if (this.#connectHandle !== undefined) {
        nativeWebSocketCancelConnect(this.#connectHandle);
        this.#connectHandle = undefined;
      }

      queueMicrotask(() => {
        if (this.#settled) {
          return;
        }

        this.#handleError(error);
        this.#finalizeClose({
          code: 1006,
          reason: '',
          wasClean: false,
        });
      });

      return;
    }

    if (this.#native.handle === undefined) {
      return;
    }

    this.#enqueueClose(this.#native.handle);
  }

  async #connect(
    init: WebSocketInit,
    headers: import('../headers').Headers,
    protocols: string[],
    clientId?: number
  ): Promise<void> {
    let connectHandle: number | undefined;

    try {
      await loadCookiesIntoHeaders(init.cookieJar, this.url, headers);

      if (this.#settled || this.#readyState !== WebSocket.CONNECTING) {
        return;
      }

      const localBind = normalizeLocalBindOptions(init);
      const { proxy, disableSystemProxy } = normalizeProxyOptions(init.proxy);
      const browser = normalizeBrowserEmulation(init.browser);

      if (init.forceHttp2 && init.httpVersion === '1.1') {
        throw new TypeError("forceHttp2 conflicts with httpVersion: '1.1'");
      }

      if (browser.browserHttp2 === false && (init.forceHttp2 || init.httpVersion === '2')) {
        throw new TypeError('browser.http2: false conflicts with an HTTP/2 WebSocket');
      }

      const nativeOptions: import('../types').NativeWebSocketConnectOptions = {
        url: this.url,
        headers: headers.toTuples(),
        origHeaders: headers.toOriginalNames(),
        ...browser,
        emulationJson: serializeEmulationOptions(init),
        proxy,
        disableSystemProxy,
        dns: normalizeDnsOptions(init.dns),
        ...resolveNativeTimeout(init.timeout),
        tcpLinger: normalizeTcpLinger(init.tcpLinger),
        poolIdleTimeout: init.poolIdleTimeout,
        poolMaxIdlePerHost: init.poolMaxIdlePerHost,
        poolMaxSize: init.poolMaxSize,
        tlsSessionCacheCapacity: init.tlsSessionCacheCapacity,
        disableDefaultHeaders: init.disableDefaultHeaders ?? false,
        tlsIdentity: normalizeTlsIdentity(init.tlsIdentity),
        ca: normalizeCertificateAuthority(init.ca),
        tlsDebug: normalizeTlsDebug(init.tlsDebug),
        tlsDanger: normalizeTlsDanger(init.tlsDanger),
        protocols,
        forceHttp2: init.forceHttp2,
        httpVersion: init.httpVersion,
        acceptUnmaskedFrames: init.acceptUnmaskedFrames,
        ...resolveNativeWebSocketBufferSize(init.readBufferSize, 'readBufferSize'),
        ...resolveNativeWebSocketBufferSize(init.writeBufferSize, 'writeBufferSize'),
        ...resolveNativeWebSocketBufferSize(init.maxWriteBufferSize, 'maxWriteBufferSize'),
        ...resolveNativeWebSocketSize(init.maxFrameSize, 'maxFrameSize'),
        ...resolveNativeWebSocketSize(init.maxMessageSize, 'maxMessageSize'),
        ...localBind,
      };

      // Sockets opened without a client share the implicit owner's native clients, so TLS sessions
      // are resumed across connections. A random mode keeps a fresh client (and profile) each.
      const ownerId = clientId ?? IMPLICIT_NATIVE_CLIENT_ID;

      if (ownerId !== IMPLICIT_NATIVE_CLIENT_ID || !isRandomBrowserMode(browser.browserMode)) {
        nativeOptions.clientId = ownerId;
        nativeOptions.clientCacheKey = createNativeClientCacheKey(nativeOptions);
      }

      this.#closeTimeout = resolveCloseTimeout(init.closeTimeout);

      const connectTask = nativeWebSocketConnect(nativeOptions);

      connectHandle = connectTask.handle;
      this.#connectHandle = connectHandle;

      const connection = await connectTask.promise;

      // Owned from here on, so every failure below (including the cookie jar) releases it.
      this.#native.handle = connection.handle;

      if (this.#settled || this.#readyState !== WebSocket.CONNECTING) {
        releaseNativeSocket(this.#native);

        return;
      }

      if (init.cookieJar && connection.setCookies && connection.setCookies.length > 0) {
        // Same as fetch: the jar sees the handshake response's cookies before anything else happens.
        const cookieUrl = toCookieOriginUrl(this.url);

        for (const cookie of connection.setCookies) {
          await init.cookieJar.setCookie(cookie, cookieUrl);
        }

        if (this.#settled || this.#readyState !== WebSocket.CONNECTING) {
          releaseNativeSocket(this.#native);

          return;
        }
      }

      this.#protocol = connection.protocol ?? '';

      if (connection.protocol && protocols.length > 0 && !protocols.includes(connection.protocol)) {
        throw new WebSocketError(`Server selected unexpected subprotocol: ${connection.protocol}`);
      }

      (this as { extensions: string }).extensions = connection.extensions ?? '';

      this.#readyState = WebSocket.OPEN;
      this.#updateRetention();
      this.#resolveOpen();
      this.dispatchEvent(new Event('open'));
      void WebSocket.#pumpMessages(new WeakRef(this), this.#native);
    } catch (error) {
      if (this.#settled) {
        releaseNativeSocket(this.#native);

        return;
      }

      this.#handleError(error);
      releaseNativeSocket(this.#native);

      this.#finalizeClose({
        code: 1006,
        reason: '',
        wasClean: false,
      });
    } finally {
      if (connectHandle !== undefined && this.#connectHandle === connectHandle) {
        this.#connectHandle = undefined;
      }
    }
  }

  // Static and fed a WeakRef: a pending native read must not be what keeps an otherwise unreachable
  // socket alive, or the finalizer could never run. Reads are issued one at a time, so a JS side that
  // falls behind leaves the native event queue full and the socket unread (backpressure).
  static async #pumpMessages(
    socketRef: WeakRef<WebSocket>,
    native: NativeSocketState
  ): Promise<void> {
    while (native.handle !== undefined) {
      let outcome: ReadOutcome;

      try {
        outcome = { result: await nativeWebSocketRead(native.handle) };
      } catch (error) {
        outcome = { error };
      }

      if (!WebSocket.#deliverRead(socketRef, native, outcome)) {
        return;
      }
    }
  }

  // Synchronous on purpose: the strong reference from deref() must not live in the async frame above.
  static #deliverRead(
    socketRef: WeakRef<WebSocket>,
    native: NativeSocketState,
    outcome: ReadOutcome
  ): boolean {
    const socket = socketRef.deref();

    if (socket === undefined) {
      releaseNativeSocket(native);

      return false;
    }

    return socket.#handleRead(outcome);
  }

  #handleRead(outcome: ReadOutcome): boolean {
    if (this.#settled) {
      return false;
    }

    if ('error' in outcome) {
      this.#readyState = WebSocket.CLOSED;
      this.#handleError(outcome.error);
      this.#native.handle = undefined;
      this.#finalizeClose({
        code: 1006,
        reason: '',
        wasClean: false,
      });

      return false;
    }

    const { result } = outcome;

    if (result.type === 'close') {
      this.#native.handle = undefined;

      // The standard fires `error` before `close` when the connection had to be failed (a
      // protocol violation), but not when it merely went away.
      if (result.failure !== undefined) {
        this.#readyState = WebSocket.CLOSED;
        this.#handleError(new WebSocketError(`WebSocket protocol error: ${result.failure}`));
      }

      this.#finalizeClose(result);

      return false;
    }

    if (this.#readyState === WebSocket.OPEN) {
      this.dispatchEvent(
        new MessageEvent('message', {
          data: toMessageEventData(result, this.#binaryType),
          origin: new URL(this.url).origin,
        })
      );

      // `once` listeners may be gone now.
      this.#updateRetention();
    }

    return true;
  }

  #updateRetention(): void {
    let events: string[] = [];

    if (this.#readyState === WebSocket.CONNECTING) {
      events = CONNECTING_RETAINING_EVENTS;
    } else if (this.#readyState === WebSocket.OPEN || this.#readyState === WebSocket.CLOSING) {
      events = OPEN_RETAINING_EVENTS;
    }

    if (events.some((type) => getEventListeners(this, type).length > 0)) {
      retainedSockets.add(this);
    } else {
      retainedSockets.delete(this);
    }
  }

  #setEventHandler<T extends Event>(
    type: string,
    current: ((event: T) => void) | null,
    next: ((event: T) => void) | null
  ): void {
    if (current) {
      this.removeEventListener(type, current as (event: Event) => void);
    }

    if (next) {
      this.addEventListener(type, next as (event: Event) => void);
    }
  }

  #handleError(error: unknown): void {
    const event = new Event('error');

    Object.defineProperty(event, 'error', {
      configurable: true,
      enumerable: false,
      value: error instanceof Error ? error : new WebSocketError(String(error)),
      writable: false,
    });

    this.#rejectOpen(error);

    this.dispatchEvent(event);
  }

  #resolveOpen(): void {
    if (this.#openSettled) {
      return;
    }

    this.#openSettled = true;
    this.#resolveOpened();
  }

  #rejectOpen(error: unknown): void {
    if (this.#openSettled) {
      return;
    }

    this.#openSettled = true;
    this.#rejectOpened(error);
  }

  #enqueueClose(handle: number): void {
    if (this.#closeEnqueued) {
      return;
    }

    this.#closeEnqueued = true;

    const close = this.#closeRequest ?? {};

    this.#sendQueue = this.#sendQueue
      .then(() => nativeWebSocketClose(handle, close.code, close.reason, this.#closeTimeout))
      .catch((error: unknown) => {
        if (this.#settled) {
          return;
        }

        this.#handleError(error);
        this.#native.handle = undefined;
        this.#finalizeClose({
          code: 1006,
          reason: '',
          wasClean: false,
        });
      });
  }

  #finalizeClose(init: { code: number; reason: string; wasClean: boolean }): void {
    if (this.#settled) {
      return;
    }

    this.#settled = true;
    this.#readyState = WebSocket.CLOSED;
    retainedSockets.delete(this);
    nativeSocketFinalizer.unregister(this.#native);
    releaseNativeSocket(this.#native);

    this.#rejectOpen(new WebSocketError('WebSocket connection closed before opening'));

    this.dispatchEvent(new CloseEvent('close', init));
  }
}

/** Connects a WebSocket and resolves once the socket is open. */
export async function websocket(url: string | URL, init?: WebSocketInit): Promise<WebSocket> {
  return websocketWithNativeClient(url, init);
}

/** @internal Connects a WebSocket using a reusable native client owner. */
export async function websocketWithNativeClient(
  url: string | URL,
  init?: WebSocketInit,
  clientId?: number
): Promise<WebSocket> {
  const internalInit: InternalWebSocketInit =
    clientId === undefined ? (init ?? {}) : { ...init, [NATIVE_CLIENT_ID]: clientId };

  const socket = new WebSocket(url, internalInit);

  await socket.opened;

  return socket;
}
