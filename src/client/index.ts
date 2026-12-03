import type {
  Client,
  ClientDefaults,
  HeaderTuple,
  HeadersInit,
  RetryOptions,
  RequestInput,
  WebSocketInit,
  WreqInit,
} from '../types';
import { Headers } from '../headers';
import { mergeHooks } from '../hooks';
import { fetchWithNativeClient } from '../http/fetch';
import { Request } from '../http/request';
import { allocateNativeClientId, nativeReleaseClient } from '../native';
import { websocketWithNativeClient } from '../websocket';

const clientFinalizer = new FinalizationRegistry<number>((clientId) => {
  try {
    nativeReleaseClient(clientId);
  } catch {
    // Native bindings may already be unavailable during process shutdown.
  }
});

function mergeHeaders(...sources: Array<HeadersInit | undefined>): HeaderTuple[] | undefined {
  const merged = new Headers();

  for (const source of sources) {
    if (!source) {
      continue;
    }

    const tuples = (source instanceof Headers ? source : new Headers(source)).toTuples();

    // A later source replaces every value of the names it sets, and its own tuples (duplicates
    // included) go out in the order it gave them, after the earlier sources' remaining headers.
    for (const [name] of tuples) {
      merged.delete(name);
    }

    for (const [name, value] of tuples) {
      merged.append(name, value);
    }
  }

  const tuples = merged.toTuples();

  return tuples.length > 0 ? tuples : undefined;
}

// An explicit `undefined` in per-call options means "not set", so it must not erase a default.
function withoutUndefined<T extends object>(value: T | undefined): Partial<T> {
  if (!value) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined)
  ) as Partial<T>;
}

// Per the Fetch spec, `init.headers` replaces a Request's headers instead of merging with them.
function requestHeaders(input: RequestInput, init?: WreqInit): HeadersInit | undefined {
  if (init?.headers !== undefined) {
    return init.headers;
  }

  if (input instanceof Request) {
    return input.headers;
  }

  if (typeof globalThis.Request !== 'undefined' && input instanceof globalThis.Request) {
    return Array.from(input.headers.entries());
  }

  return undefined;
}

function mergeQuery(
  ...sources: Array<WreqInit['query'] | ClientDefaults['query'] | undefined>
): WreqInit['query'] | undefined {
  const merged: NonNullable<WreqInit['query']> = {};

  for (const source of sources) {
    if (!source) {
      continue;
    }

    Object.assign(merged, source);
  }

  return Object.keys(merged).length > 0 ? merged : undefined;
}

function mergeContext(
  base?: Record<string, unknown>,
  override?: Record<string, unknown>
): Record<string, unknown> | undefined {
  if (!base && !override) {
    return undefined;
  }

  return {
    ...base,
    ...override,
  };
}

function normalizeRetryInput(retry?: number | RetryOptions): RetryOptions | undefined {
  if (retry === undefined) {
    return undefined;
  }

  if (typeof retry === 'number') {
    return { limit: retry };
  }

  return { ...retry };
}

function mergeRetry(
  base?: number | RetryOptions,
  override?: number | RetryOptions
): RetryOptions | undefined {
  const normalizedBase = normalizeRetryInput(base);
  const normalizedOverride = normalizeRetryInput(override);

  if (!normalizedBase && !normalizedOverride) {
    return undefined;
  }

  return {
    ...withoutUndefined(normalizedBase),
    ...withoutUndefined(normalizedOverride),
    methods: normalizedOverride?.methods ?? normalizedBase?.methods,
    statusCodes: normalizedOverride?.statusCodes ?? normalizedBase?.statusCodes,
    errorCodes: normalizedOverride?.errorCodes ?? normalizedBase?.errorCodes,
    backoff: normalizedOverride?.backoff ?? normalizedBase?.backoff,
    shouldRetry: normalizedOverride?.shouldRetry ?? normalizedBase?.shouldRetry,
  };
}

function mergeDefaults(base: ClientDefaults, override?: ClientDefaults): ClientDefaults {
  if (!override) {
    return { ...base };
  }

  return {
    ...base,
    ...withoutUndefined(override),
    headers: mergeHeaders(base.headers, override.headers),
    query: mergeQuery(base.query, override.query),
    context: mergeContext(base.context, override.context),
    hooks: mergeHooks(base.hooks, override.hooks),
    retry: mergeRetry(base.retry, override.retry),
  };
}

class WreqClient implements Client {
  readonly defaults: ClientDefaults;
  readonly #nativeClientId = allocateNativeClientId();
  readonly #finalizerToken = {};
  #closed = false;

  constructor(defaults: ClientDefaults = {}) {
    this.defaults = {
      ...defaults,
      headers: defaults.headers ? mergeHeaders(defaults.headers) : undefined,
      query: mergeQuery(defaults.query),
      context: mergeContext(defaults.context),
      retry: mergeRetry(defaults.retry),
    };

    clientFinalizer.register(this, this.#nativeClientId, this.#finalizerToken);
  }

  async fetch(input: RequestInput, init?: WreqInit) {
    this.#assertOpen();

    const merged: WreqInit = {
      ...this.defaults,
      ...withoutUndefined(init),
      headers: mergeHeaders(this.defaults.headers, requestHeaders(input, init)),
      query: mergeQuery(this.defaults.query, init?.query),
      context: mergeContext(this.defaults.context, init?.context),
      hooks: mergeHooks(this.defaults.hooks, init?.hooks),
      retry: mergeRetry(this.defaults.retry, init?.retry),
    };

    return fetchWithNativeClient(input, merged, this.#nativeClientId);
  }

  async websocket(input: string | URL, init?: WebSocketInit) {
    this.#assertOpen();

    const merged: WebSocketInit = {
      ...this.defaults,
      ...withoutUndefined(init),
      headers: mergeHeaders(this.defaults.headers, init?.headers),
      query: mergeQuery(this.defaults.query, init?.query),
    };

    return websocketWithNativeClient(input, merged, this.#nativeClientId);
  }

  async get(input: RequestInput, init?: Omit<WreqInit, 'method'>) {
    return this.fetch(input, { ...init, method: 'GET' });
  }

  async post(
    input: RequestInput,
    body?: WreqInit['body'],
    init?: Omit<WreqInit, 'method' | 'body'>
  ) {
    return this.fetch(input, { ...init, method: 'POST', body });
  }

  async put(
    input: RequestInput,
    body?: WreqInit['body'],
    init?: Omit<WreqInit, 'method' | 'body'>
  ) {
    return this.fetch(input, { ...init, method: 'PUT', body });
  }

  async patch(
    input: RequestInput,
    body?: WreqInit['body'],
    init?: Omit<WreqInit, 'method' | 'body'>
  ) {
    return this.fetch(input, { ...init, method: 'PATCH', body });
  }

  async delete(input: RequestInput, init?: Omit<WreqInit, 'method'>) {
    return this.fetch(input, { ...init, method: 'DELETE' });
  }

  async head(input: RequestInput, init?: Omit<WreqInit, 'method'>) {
    return this.fetch(input, { ...init, method: 'HEAD' });
  }

  async options(input: RequestInput, init?: Omit<WreqInit, 'method'>) {
    return this.fetch(input, { ...init, method: 'OPTIONS' });
  }

  extend(defaults: ClientDefaults): Client {
    this.#assertOpen();

    return new WreqClient(mergeDefaults(this.defaults, defaults));
  }

  close(): void {
    if (this.#closed) {
      return;
    }

    this.#closed = true;
    clientFinalizer.unregister(this.#finalizerToken);
    nativeReleaseClient(this.#nativeClientId);
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new Error('Client is closed');
    }
  }
}

/** Creates a reusable client with mergeable default options. */
export function createClient(defaults: ClientDefaults = {}): Client {
  return new WreqClient(defaults);
}
