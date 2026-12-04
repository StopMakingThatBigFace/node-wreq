import type { NativeRequestOptions, NativeWebSocketConnectOptions } from '../types';
import type { Socket } from 'node:net';
import assert from 'node:assert';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { after, before, describe, test } from 'node:test';
import { createNativeClientCacheKey } from '../native/client-cache';
import { createClient, fetch } from '../node-wreq';

/** Native client cap per owner; see `MAX_CLIENTS_PER_OWNER` in `rust/src/store/client_store.rs`. */
const MAX_CLIENTS_PER_OWNER = 64;

interface Hit {
  path: string;
  socket: number;
  userAgent: string;
}

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();

      assert.ok(address && typeof address === 'object');
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function close(server: Server): Promise<void> {
  server.closeAllConnections();

  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

/** Origin server that tells requests apart by the TCP connection they arrived on. */
function setupOriginServer() {
  const socketIds = new WeakMap<Socket, number>();
  const hits: Hit[] = [];
  const heldResponses: Array<() => void> = [];
  let nextSocketId = 1;
  let baseUrl = '';

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    let socket = socketIds.get(request.socket);

    if (socket === undefined) {
      socket = nextSocketId;
      nextSocketId += 1;
      socketIds.set(request.socket, socket);
    }

    hits.push({ path: url.pathname, socket, userAgent: request.headers['user-agent'] ?? '' });

    if (url.pathname === '/redirect') {
      const remaining = Number(url.searchParams.get('n') ?? '0');

      response.writeHead(302, {
        location: remaining > 0 ? `/redirect?n=${remaining - 1}` : '/socket',
      });

      response.end();

      return;
    }

    if (url.pathname === '/slow') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.write('first,');
      heldResponses.push(() => response.end('last'));

      return;
    }

    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ socket }));
  });

  before(async () => {
    baseUrl = await listen(server);
  });

  after(() => close(server));

  return {
    url: (path: string) => `${baseUrl}${path}`,
    takeHits() {
      return hits.splice(0);
    },
    finishHeldResponses() {
      for (const finish of heldResponses.splice(0)) {
        finish();
      }
    },
  };
}

/** Plain forwarding HTTP proxy that counts the requests it carried. */
function setupForwardProxy() {
  let hits = 0;
  let baseUrl = '';

  const server = createServer((request, response) => {
    hits += 1;

    const upstream = httpRequest(
      new URL(request.url ?? '/'),
      { method: request.method, headers: request.headers },
      (upstreamResponse) => {
        response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
        upstreamResponse.pipe(response);
      }
    );

    request.pipe(upstream);
  });

  before(async () => {
    baseUrl = await listen(server);
  });

  after(() => close(server));

  return {
    getUrl: () => baseUrl,
    takeHits() {
      const value = hits;

      hits = 0;

      return value;
    },
  };
}

/** Every distinct `poolMaxSize` is a separate native client variant of one owner. */
function variant(index: number) {
  return { poolMaxSize: 1000 + index };
}

async function socketOf(response: Awaited<ReturnType<typeof fetch>>): Promise<number> {
  return (await response.json<{ socket: number }>()).socket;
}

describe('native client pooling', () => {
  const origin = setupOriginServer();
  const firstProxy = setupForwardProxy();
  const secondProxy = setupForwardProxy();

  test('top-level fetch reuses connections across calls like a client does', async () => {
    const sockets = new Set<number>();

    for (let call = 0; call < 4; call += 1) {
      sockets.add(await socketOf(await fetch(origin.url('/socket'), { proxy: false })));
    }

    assert.strictEqual(sockets.size, 1, 'sequential calls should share one keep-alive connection');

    const client = createClient({ proxy: false });

    try {
      const clientSockets = new Set<number>();

      for (let call = 0; call < 4; call += 1) {
        clientSockets.add(await socketOf(await client.fetch(origin.url('/socket'))));
      }

      assert.strictEqual(clientSockets.size, 1);
    } finally {
      client.close();
    }
  });

  test('top-level fetch follows redirects on one connection', async () => {
    origin.takeHits();

    const response = await fetch(origin.url('/redirect?n=3'), { proxy: false });

    await response.arrayBuffer();

    const hits = origin.takeHits();

    assert.strictEqual(hits.length, 5);
    assert.strictEqual(new Set(hits.map((hit) => hit.socket)).size, 1);
  });

  test('top-level calls with different transport options do not share connections', async () => {
    origin.takeHits();

    const plain = await socketOf(await fetch(origin.url('/socket'), { proxy: false }));
    const http1 = await socketOf(
      await fetch(origin.url('/socket'), { proxy: false, http1Only: true })
    );

    assert.notStrictEqual(http1, plain, 'a different protocol must not reuse the connection');

    firstProxy.takeHits();
    secondProxy.takeHits();

    await (await fetch(origin.url('/socket'), { proxy: firstProxy.getUrl() })).arrayBuffer();
    await (await fetch(origin.url('/socket'), { proxy: secondProxy.getUrl() })).arrayBuffer();
    await (await fetch(origin.url('/socket'), { proxy: firstProxy.getUrl() })).arrayBuffer();

    assert.strictEqual(firstProxy.takeHits(), 2);
    assert.strictEqual(secondProxy.takeHits(), 1);
  });

  test('top-level fetch in random mode keeps one identity per call, not per process', async () => {
    const identities = new Set<string>();

    origin.takeHits();

    for (let call = 0; call < 12; call += 1) {
      const response = await fetch(origin.url('/redirect?n=2'), {
        browser: { mode: 'random' },
        proxy: false,
      });

      await response.arrayBuffer();

      const hits = origin.takeHits();

      assert.strictEqual(hits.length, 4);
      assert.strictEqual(
        new Set(hits.map((hit) => hit.userAgent)).size,
        1,
        'redirect hops of one call should keep its browser identity'
      );

      identities.add(hits[0].userAgent);
    }

    assert.ok(identities.size > 1, 'separate calls should still draw separate identities');
  });

  test('one client keeps connections of different browser profiles apart', async () => {
    const client = createClient({ proxy: false });

    try {
      const chrome = { browser: { profile: 'chrome_149' as const } };
      const firefox = { browser: { profile: 'firefox_150' as const } };
      const tweaked = { ...chrome, tlsOptions: { greaseEnabled: false } };

      const first = await socketOf(await client.fetch(origin.url('/socket'), chrome));

      assert.strictEqual(
        await socketOf(await client.fetch(origin.url('/socket'), chrome)),
        first,
        'the same profile should reuse its connection'
      );

      const other = await socketOf(await client.fetch(origin.url('/socket'), firefox));
      const adjusted = await socketOf(await client.fetch(origin.url('/socket'), tweaked));

      assert.strictEqual(new Set([first, other, adjusted]).size, 3);
    } finally {
      client.close();
    }
  });

  test('evicts least recently used client variants and finishes in-flight requests', async () => {
    const client = createClient({ proxy: false, http1Only: true });

    try {
      const first = await socketOf(await client.fetch(origin.url('/socket'), variant(0)));

      assert.strictEqual(
        await socketOf(await client.fetch(origin.url('/socket'), variant(0))),
        first
      );

      const inFlight = await client.fetch(origin.url('/slow'), variant(1));

      for (let index = 2; index <= MAX_CLIENTS_PER_OWNER + 1; index += 1) {
        await (await client.fetch(origin.url('/socket'), variant(index))).arrayBuffer();
      }

      origin.finishHeldResponses();
      assert.strictEqual(await inFlight.text(), 'first,last');

      const afterEviction = await socketOf(await client.fetch(origin.url('/socket'), variant(0)));

      assert.notStrictEqual(afterEviction, first, 'the evicted variant should have been rebuilt');
    } finally {
      client.close();
    }
  });

  test('cache key covers exactly the native client-builder inputs', () => {
    const request: NativeRequestOptions = { url: 'http://127.0.0.1/', method: 'GET', headers: [] };
    const websocket: NativeWebSocketConnectOptions = {
      url: 'ws://127.0.0.1/',
      headers: [],
      protocols: [],
      timeout: 30000,
    };

    const builderInputs: Array<[keyof NativeRequestOptions, unknown]> = [
      ['disableSystemProxy', true],
      ['dns', { servers: ['1.1.1.1'] }],
      ['connectTimeout', 5],
      ['tcpLinger', 0],
      ['poolIdleTimeout', false],
      ['poolMaxIdlePerHost', 1],
      ['poolMaxSize', 1],
      ['tlsSessionCacheCapacity', 1],
      ['tlsIdentity', { cert: 'cert', key: 'key' }],
      ['ca', { certs: ['ca'] }],
      ['tlsDebug', { peerCertificates: true }],
      ['tlsDanger', { certVerification: false }],
    ];

    const baseKey = createNativeClientCacheKey(request);

    for (const [name, value] of builderInputs) {
      assert.notStrictEqual(
        createNativeClientCacheKey({ ...request, [name]: value } as NativeRequestOptions),
        baseKey,
        `${name} must be part of the native client cache key`
      );
    }

    // wreq takes these per request and keeps their connections apart within one client.
    const perRequestInputs: Array<[keyof NativeRequestOptions, unknown]> = [
      ['url', 'http://example.com/'],
      ['timeout', 1],
      ['browser', 'chrome_131'],
      ['browserMode', 'random'],
      ['browserPlatform', 'linux'],
      ['browserHttp2', false],
      ['browserHeaders', false],
      ['emulationJson', '{}'],
      ['proxy', 'http://127.0.0.1:1'],
      ['http1Only', true],
      ['http2Only', true],
      ['localAddress', '127.0.0.1'],
      ['localAddresses', { ipv4: '127.0.0.1' }],
      ['interface', 'lo0'],
    ];

    for (const [name, value] of perRequestInputs) {
      assert.strictEqual(
        createNativeClientCacheKey({ ...request, [name]: value } as NativeRequestOptions),
        baseKey,
        `${name} is a per-request option and must not need a client of its own`
      );
    }

    const previousProxy = process.env.HTTP_PROXY;

    try {
      process.env.HTTP_PROXY = 'http://127.0.0.1:2';
      assert.notStrictEqual(
        createNativeClientCacheKey(request),
        baseKey,
        'the system proxy environment must be part of the key'
      );

      assert.strictEqual(
        createNativeClientCacheKey({ ...request, disableSystemProxy: true }),
        createNativeClientCacheKey({ ...request, disableSystemProxy: true, url: 'http://a/' })
      );
    } finally {
      if (previousProxy === undefined) {
        delete process.env.HTTP_PROXY;
      } else {
        process.env.HTTP_PROXY = previousProxy;
      }
    }

    assert.notStrictEqual(createNativeClientCacheKey(websocket), baseKey);
    assert.notStrictEqual(
      createNativeClientCacheKey({ ...websocket, timeout: 1 }),
      createNativeClientCacheKey(websocket)
    );

    assert.doesNotMatch(
      createNativeClientCacheKey({
        ...request,
        tlsIdentity: { pfx: Buffer.from('pfx'), passphrase: 'secret' },
      }),
      /secret/,
      'credentials should not be kept in the native store'
    );
  });
});
