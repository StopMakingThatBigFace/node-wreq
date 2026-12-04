import assert from 'node:assert';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createNetServer, type Server as NetServer, type Socket } from 'node:net';
import { after, before, describe, test } from 'node:test';
import {
  createBindingLoadError,
  detectLinuxLibc,
  loadFirstBinding,
  resolveNativeTargets,
  type LibcProbes,
} from '../native/binding';
import { fetch } from '../node-wreq';
import { setupProxyTestServer } from './helpers/proxy-server';

function listen(server: HttpServer | NetServer): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();

      if (!address || typeof address === 'string') {
        reject(new Error('Failed to bind test server'));

        return;
      }

      resolve(address.port);
    });
  });
}

function close(server: HttpServer | NetServer): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

async function unusedPort(): Promise<number> {
  const server = createNetServer();
  const port = await listen(server);

  await close(server);

  return port;
}

function isTransportError(name: string, code: string) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof Error, `expected an Error, got ${String(error)}`);
    assert.strictEqual(error.name, name, error.message);
    assert.strictEqual((error as { code?: unknown }).code, code, error.message);

    return true;
  };
}

function isOptionTypeError(fragment: string) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof Error, `expected an Error, got ${String(error)}`);

    const cause = (error as { cause?: unknown }).cause;

    assert.ok(cause instanceof TypeError, `expected a TypeError cause, got ${String(cause)}`);
    assert.ok(cause.message.includes(fragment), cause.message);

    return true;
  };
}

describe('transport error classification', () => {
  const sockets = new Set<Socket>();
  let httpServer: HttpServer;
  let httpBaseUrl = '';
  let resetServer: NetServer;
  let resetBaseUrl = '';
  let resetCount = 0;
  let resetOnce = false;

  before(async () => {
    httpServer = createHttpServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://localhost');

      if (url.pathname === '/slow') {
        const timer = setTimeout(() => response.end('late'), 5_000);

        response.on('close', () => clearTimeout(timer));

        return;
      }

      if (url.pathname === '/truncated') {
        response.writeHead(200, { 'content-length': '1000' });
        response.write('partial');
        setTimeout(() => response.socket?.destroy(), 50);

        return;
      }

      if (url.pathname === '/stalled-body') {
        response.writeHead(200, { 'content-length': '1000' });
        response.write('partial');

        return;
      }

      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('ok');
    });

    httpServer.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });

    httpBaseUrl = `http://127.0.0.1:${await listen(httpServer)}`;

    resetServer = createNetServer((socket) => {
      socket.once('data', () => {
        resetCount += 1;

        if (resetOnce && resetCount > 1) {
          socket.end('HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok');

          return;
        }

        socket.resetAndDestroy();
      });
    });

    resetBaseUrl = `http://127.0.0.1:${await listen(resetServer)}`;
  });

  after(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }

    await Promise.all([close(httpServer), close(resetServer)]);
  });

  test('reports a refused connection as ECONNREFUSED', async () => {
    const port = await unusedPort();

    await assert.rejects(
      fetch(`http://127.0.0.1:${port}/`, { proxy: false }),
      isTransportError('RequestError', 'ECONNREFUSED')
    );
  });

  test('reports a reset connection as ECONNRESET', async () => {
    resetCount = 0;
    resetOnce = false;

    await assert.rejects(
      fetch(`${resetBaseUrl}/`, { proxy: false }),
      isTransportError('RequestError', 'ECONNRESET')
    );
  });

  test('retries a reset connection with the default retry error codes', async () => {
    resetCount = 0;
    resetOnce = true;

    try {
      const response = await fetch(`${resetBaseUrl}/`, {
        proxy: false,
        retry: { limit: 1, backoff: () => 0 },
      });

      assert.strictEqual(response.status, 200);
      assert.strictEqual(await response.text(), 'ok');
      assert.strictEqual(resetCount, 2);
    } finally {
      resetOnce = false;
    }
  });

  test('reports a body cut short by the server as ECONNRESET', async () => {
    const response = await fetch(`${httpBaseUrl}/truncated`, { proxy: false });

    await assert.rejects(response.text(), isTransportError('RequestError', 'ECONNRESET'));

    const streamed = await fetch(`${httpBaseUrl}/truncated`, { proxy: false });

    await assert.rejects(
      async () => {
        for await (const _chunk of streamed.body!) {
          // drain
        }
      },
      isTransportError('RequestError', 'ECONNRESET')
    );
  });

  test('reports a slow server as TimeoutError with ERR_TIMEOUT', async () => {
    await assert.rejects(
      fetch(`${httpBaseUrl}/slow`, { proxy: false, timeout: 200 }),
      isTransportError('TimeoutError', 'ERR_TIMEOUT')
    );
  });

  test('reports a stalled body as TimeoutError with ERR_TIMEOUT', async () => {
    const response = await fetch(`${httpBaseUrl}/stalled-body`, {
      proxy: false,
      timeout: 0,
      readTimeout: 200,
    });

    await assert.rejects(response.text(), isTransportError('TimeoutError', 'ERR_TIMEOUT'));
  });

  test('does not classify errors by URL text', async () => {
    const ok = await fetch(`${httpBaseUrl}/timeout-settings?mode=timeout`, { proxy: false });

    assert.strictEqual(ok.status, 200);
    assert.strictEqual(await ok.text(), 'ok');

    const port = await unusedPort();

    await assert.rejects(
      fetch(`http://127.0.0.1:${port}/timeout-settings?timed-out=1`, { proxy: false }),
      isTransportError('RequestError', 'ECONNREFUSED')
    );
  });

  test('reports DNS failures as ERR_DNS', async () => {
    await assert.rejects(
      fetch('http://node-wreq-timeout-dns.invalid/', { proxy: false, timeout: 5_000 }),
      isTransportError('RequestError', 'ERR_DNS')
    );
  });
});

describe('option type validation', () => {
  const proxyServer = setupProxyTestServer();
  let server: HttpServer;
  let baseUrl = '';

  before(async () => {
    server = createHttpServer((_request, response) => {
      response.end('ok');
    });

    baseUrl = `http://127.0.0.1:${await listen(server)}`;
  });

  after(async () => {
    server.closeAllConnections();

    await close(server);
  });

  test('accepts a URL object as proxy', async () => {
    proxyServer.resetHits();

    const response = await fetch(`${baseUrl}/`, {
      proxy: new URL(proxyServer.getBaseUrl()),
    });

    assert.strictEqual(await response.text(), 'ok');
    assert.strictEqual(proxyServer.getHits(), 1, 'request should go through the proxy');
  });

  test('rejects wrong-typed options instead of ignoring them', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ proxy: 8080 }, 'proxy must be a string, URL, or false'],
      [{ proxy: true }, 'proxy must be a string, URL, or false'],
      [{ localAddress: 127 }, 'localAddress must be a string'],
      [{ interface: ['eth0'] }, 'interface must be a string'],
      [{ localAddresses: '127.0.0.1' }, 'localAddresses must be an object'],
      [{ dns: { servers: 53 } }, 'dns.servers must be a string or an array of strings'],
      [{ dns: { hosts: { 'a.test': 1 } } }, 'dns.hosts["a.test"]'],
      [{ dns: 'one.one.one.one' }, 'dns must be an object'],
      [
        { tlsDanger: { certVerification: 'false' } },
        'tlsDanger.certVerification must be a boolean',
      ],
      [{ tlsDebug: { peerCertificates: 1 } }, 'tlsDebug.peerCertificates must be a boolean'],
      [{ ca: { cert: 42 } }, 'ca.cert must be a string, Buffer'],
      [{ tlsOptions: 'chrome' }, 'tlsOptions must be an object'],
      [{ compress: 'false' }, 'compress must be a boolean'],
      [{ http1Only: 1 }, 'http1Only must be a boolean'],
      [{ forbidConnectionReuse: 'yes' }, 'forbidConnectionReuse must be a boolean'],
      [{ disableDefaultHeaders: 'yes' }, 'disableDefaultHeaders must be a boolean'],
      [{ poolMaxSize: '4' }, 'poolMaxSize must be a number'],
      [{ browser: { platform: 7 } }, 'browser.platform must be a string'],
    ];

    for (const [options, fragment] of cases) {
      await assert.rejects(
        fetch(`${baseUrl}/`, { proxy: false, ...options } as never),
        isOptionTypeError(fragment),
        JSON.stringify(options)
      );
    }
  });

  test('keeps treating undefined and null as unset', async () => {
    const response = await fetch(`${baseUrl}/`, {
      proxy: false,
      localAddress: undefined,
      compress: undefined,
      tlsDanger: { certVerification: undefined },
      http1Only: null,
      forbidConnectionReuse: null,
    } as never);

    assert.strictEqual(await response.text(), 'ok');
  });

  test('rejects interface binding where the platform cannot honour it', async (context) => {
    const supported = ['android', 'linux', 'darwin', 'sunos', 'ios'].includes(process.platform);

    if (supported) {
      context.skip('interface binding is supported on this platform');

      return;
    }

    await assert.rejects(
      fetch(`${baseUrl}/`, { proxy: false, interface: 'eth0' }),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes('`interface` is not supported on this platform')
    );
  });
});

describe('native binding loader', () => {
  const noProbes: LibcProbes = {
    readFile: () => undefined,
    lddVersion: () => undefined,
  };

  test('detects glibc from the process report', () => {
    assert.strictEqual(
      detectLinuxLibc({
        ...noProbes,
        report: () => ({ glibcVersionRuntime: '2.36', sharedObjects: [] }),
        lddVersion: () => 'musl libc (x86_64)',
      }),
      'gnu'
    );
  });

  test('detects musl from the process report shared objects', () => {
    assert.strictEqual(
      detectLinuxLibc({
        ...noProbes,
        report: () => ({ sharedObjects: ['/usr/bin/node', '/lib/ld-musl-x86_64.so.1'] }),
      }),
      'musl'
    );
  });

  test('falls back to ldd when the process report is unavailable', () => {
    assert.strictEqual(
      detectLinuxLibc({
        ...noProbes,
        report: () => {
          throw new Error('process.report is disabled');
        },
        readFile: (path) => (path === '/usr/bin/ldd' ? '#!/bin/sh\n# musl ldd\n' : undefined),
      }),
      'musl'
    );

    assert.strictEqual(
      detectLinuxLibc({
        ...noProbes,
        lddVersion: () => 'ldd (Debian GLIBC 2.36-9) 2.36\n',
      }),
      'gnu'
    );
  });

  test('does not assume musl when nothing is conclusive', () => {
    // e.g. a distroless glibc image: no report header, no ldd binary.
    assert.strictEqual(detectLinuxLibc(noProbes), undefined);
  });

  test('lists the other libc variant as a fallback', () => {
    assert.deepStrictEqual(
      resolveNativeTargets('linux', 'x64', 'musl').map((target) => target.packageName),
      ['@node-wreq/linux-x64-musl', '@node-wreq/linux-x64-gnu']
    );

    assert.deepStrictEqual(
      resolveNativeTargets('linux', 'arm64', undefined).map((target) => target.packageName),
      ['@node-wreq/linux-arm64-gnu', '@node-wreq/linux-arm64-musl']
    );

    assert.deepStrictEqual(
      resolveNativeTargets('darwin', 'arm64', undefined).map((target) => target.binaryName),
      ['node-wreq.darwin-arm64.node']
    );

    assert.deepStrictEqual(resolveNativeTargets('freebsd', 'x64', undefined), []);
  });

  test('loads the first candidate that works and keeps earlier failures', () => {
    const result = loadFirstBinding(['first', 'second', 'third'], (id) => {
      if (id !== 'second') {
        throw new Error(`cannot load ${id}`);
      }

      return id;
    });

    assert.strictEqual(result.binding, 'second');
    assert.deepStrictEqual(
      result.attempts.map((attempt) => attempt.id),
      ['first']
    );
  });

  test('surfaces every attempted candidate and the real load error', () => {
    const notFound = Object.assign(new Error("Cannot find module '@node-wreq/linux-x64-gnu'"), {
      code: 'MODULE_NOT_FOUND',
    });

    const glibcMismatch = Object.assign(
      new Error("/lib/x86_64-linux-gnu/libc.so.6: version `GLIBC_2.39' not found"),
      { code: 'ERR_DLOPEN_FAILED' }
    );

    const error = createBindingLoadError('linux', 'x64', [
      { id: '@node-wreq/linux-x64-gnu', error: notFound },
      { id: '/pkg/rust/node-wreq.linux-x64-gnu.node', error: glibcMismatch },
    ]) as Error & { cause?: unknown; errors?: unknown[] };

    assert.ok(error.message.includes('@node-wreq/linux-x64-gnu'));
    assert.ok(error.message.includes('GLIBC_2.39'));
    assert.strictEqual(error.cause, glibcMismatch);
    assert.strictEqual(error.errors?.length, 2);
  });
});
