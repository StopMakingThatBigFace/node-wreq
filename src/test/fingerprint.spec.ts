import assert from 'node:assert';
import { describe, test } from 'node:test';
import { fetch, websocket } from '../node-wreq';
import { ALPS_EXTENSION_TYPES, setupRawCaptureServer } from './helpers/raw-capture-server';

const cookieJar = {
  getCookies: () => [
    { name: 'first', value: '1' },
    { name: 'second', value: '22' },
    { name: 'third', value: 'x=y' },
  ],
  setCookie: () => {},
};

// Captured from a real Chromium 156 (an Electron shell, so without the `sec-ch-ua*` client hints
// that Chrome sends right after `Connection`).
const CHROMIUM_HTTP1_NAVIGATION = [
  'Host',
  'Connection',
  'Upgrade-Insecure-Requests',
  'User-Agent',
  'Accept',
  'Sec-Fetch-Site',
  'Sec-Fetch-Mode',
  'Sec-Fetch-User',
  'Sec-Fetch-Dest',
  'Accept-Encoding',
  'Accept-Language',
  'Cookie',
];

// `new WebSocket(url, ['chat'])` from a same-origin page with three cookies.
const CHROMIUM_WEBSOCKET_HANDSHAKE = [
  'Host',
  'Connection',
  'Pragma',
  'Cache-Control',
  'User-Agent',
  'Upgrade',
  'Origin',
  'Sec-WebSocket-Version',
  'Accept-Encoding',
  'Accept-Language',
  'Cookie',
  'Sec-WebSocket-Key',
  'Sec-WebSocket-Extensions',
  'Sec-WebSocket-Protocol',
];

const isClientHint = (name: string) => name.startsWith('sec-ch-ua');

describe('fingerprint', () => {
  const capture = setupRawCaptureServer();

  async function captureFetch(path: string, init: Parameters<typeof fetch>[1] = {}) {
    capture.takeRequests();

    await fetch(`http://${capture.getHost()}${path}`, { retry: 0, ...init }).catch(() => {});

    const [request] = capture.takeRequests();

    assert.ok(request, 'the request should reach the capture server');

    return request;
  }

  async function captureHandshake(init: Parameters<typeof websocket>[1] = {}) {
    capture.takeRequests();

    await websocket(`ws://${capture.getHost()}/socket`, init).then(
      (socket) => socket.close(),
      () => {}
    );

    const [request] = capture.takeRequests();

    assert.ok(request, 'the handshake should reach the capture server');

    return request;
  }

  test('lays out an HTTP/1.1 navigation like Chromium', async () => {
    const request = await captureFetch('/', { cookieJar });
    const names = request.headers.map(([name]) => name);

    assert.deepStrictEqual(
      names.filter((name) => !isClientHint(name)),
      CHROMIUM_HTTP1_NAVIGATION
    );

    assert.deepStrictEqual(
      names.slice(2, 5),
      ['sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform'],
      'Chrome sends its lowercase client hints right after Connection'
    );

    assert.deepStrictEqual(request.headers[0], ['Host', capture.getHost()]);
    assert.deepStrictEqual(request.headers[1], ['Connection', 'keep-alive']);
    assert.deepStrictEqual(request.headers.at(-1), ['Cookie', 'first=1; second=22; third=x=y']);
    assert.ok(!names.some((name) => name.toLowerCase() === 'priority'));
  });

  test('keeps caller spellings and puts custom headers after Host and Connection', async () => {
    const request = await captureFetch('/', {
      headers: [
        ['x-custom', '1'],
        ['user-agent', 'custom-agent'],
        ['connection', 'close'],
      ],
    });

    const names = request.headers.map(([name]) => name);

    assert.deepStrictEqual(names.slice(0, 3), ['Host', 'connection', 'x-custom']);
    assert.strictEqual(names.indexOf('user-agent'), names.indexOf('Upgrade-Insecure-Requests') + 1);
    assert.ok(!names.includes('Connection'), 'the caller value replaces keep-alive');
  });

  test('sends the profile without Chromium-only HTTP/1.1 changes for other browsers', async () => {
    const request = await captureFetch('/', { browser: 'firefox_151' });
    const names = request.headers.map(([name]) => name);

    assert.strictEqual(names[0], 'Host');
    assert.ok(!names.includes('Connection'), 'no reference capture for Firefox');
    assert.ok(names.includes('User-Agent'));
  });

  test('leaves the order to the caller without profile headers', async () => {
    const request = await captureFetch('/', {
      disableDefaultHeaders: true,
      headers: [['x-only', '1']],
    });

    const names = request.headers.map(([name]) => name);

    assert.strictEqual(names[0], 'x-only');
    assert.ok(!names.includes('Connection'));
  });

  test('sends a Chromium WebSocket handshake, not a navigation', async () => {
    const request = await captureHandshake({
      cookieJar,
      protocols: ['chat'],
      headers: { Origin: `http://${capture.getHost()}` },
    });

    const names = request.headers.map(([name]) => name);
    const value = (name: string) => request.headers.find(([header]) => header === name)?.[1];

    assert.strictEqual(request.requestLine, 'GET /socket HTTP/1.1');
    assert.deepStrictEqual(
      names,
      // wreq cannot negotiate permessage-deflate, so it never offers it.
      CHROMIUM_WEBSOCKET_HANDSHAKE.filter((name) => name !== 'Sec-WebSocket-Extensions')
    );

    assert.strictEqual(value('Pragma'), 'no-cache');
    assert.strictEqual(value('Cache-Control'), 'no-cache');
    assert.strictEqual(value('Accept-Encoding'), 'gzip, deflate, br, zstd');
    assert.strictEqual(value('Cookie'), 'first=1; second=22; third=x=y');
    assert.strictEqual(value('Sec-WebSocket-Protocol'), 'chat');
  });

  test('never invents an Origin and places custom handshake headers before the key', async () => {
    const request = await captureHandshake({ headers: { 'X-Token': 'abc' } });
    const names = request.headers.map(([name]) => name);

    assert.ok(!names.some((name) => name.toLowerCase() === 'origin'));
    assert.strictEqual(names[names.indexOf('Sec-WebSocket-Key') - 1], 'X-Token');
  });

  test('drops navigation-only headers from other browsers handshakes', async () => {
    const request = await captureHandshake({ browser: 'firefox_151' });
    const names = request.headers.map(([name]) => name.toLowerCase());

    assert.ok(names.includes('user-agent'));
    assert.ok(!names.includes('sec-fetch-user'));
    assert.ok(!names.includes('upgrade-insecure-requests'));
  });

  test('gives the caller full control of the handshake without profile headers', async () => {
    const request = await captureHandshake({
      disableDefaultHeaders: true,
      headers: [['x-only', '1']],
    });

    const names = request.headers.map(([name]) => name.toLowerCase());

    assert.strictEqual(names[0], 'x-only');
    assert.ok(!names.includes('user-agent'));
    assert.ok(!names.includes('pragma'));
  });

  async function captureClientHello(connect: (url: string) => Promise<unknown>) {
    capture.takeClientHellos();

    await connect(`${capture.getHost()}/`).catch(() => {});

    const [hello] = capture.takeClientHellos();

    assert.ok(hello, 'the ClientHello should reach the capture server');

    return {
      alpn: hello.alpn,
      alps: hello.extensionTypes.some((type) => ALPS_EXTENSION_TYPES.includes(type)),
    };
  }

  test('offers ALPS only together with h2', async () => {
    const browserDefault = await captureClientHello((host) =>
      fetch(`https://${host}`, { retry: 0 })
    );

    const http1Only = await captureClientHello((host) =>
      fetch(`https://${host}`, { retry: 0, http1Only: true })
    );

    const http2Only = await captureClientHello((host) =>
      fetch(`https://${host}`, { retry: 0, http2Only: true })
    );

    const webSocket = await captureClientHello((host) => websocket(`wss://${host}`));

    assert.deepStrictEqual(browserDefault, { alpn: ['h2', 'http/1.1'], alps: true });
    assert.deepStrictEqual(http1Only, { alpn: ['http/1.1'], alps: false });
    assert.deepStrictEqual(http2Only, { alpn: ['h2'], alps: true });
    assert.deepStrictEqual(webSocket, { alpn: ['http/1.1'], alps: false });
  });

  test('treats browser.http2: false like a browser with HTTP/2 switched off', async () => {
    const http2Disabled = await captureClientHello((host) =>
      fetch(`https://${host}`, { retry: 0, browser: { http2: false } })
    );

    assert.deepStrictEqual(http2Disabled, { alpn: ['http/1.1'], alps: false });

    await assert.rejects(
      fetch(`https://${capture.getHost()}/`, { browser: { http2: false }, http2Only: true }),
      /browser\.http2: false conflicts with http2Only/
    );
  });
});
