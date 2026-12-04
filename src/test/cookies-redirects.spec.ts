import assert from 'node:assert';
import { once } from 'node:events';
import { createSecureServer, type IncomingHttpHeaders, type ServerHttp2Stream } from 'node:http2';
import { describe, test } from 'node:test';
import { createClient, fetch } from '../node-wreq';
import { testCaPem, testServerCertPem, testServerKeyPem } from './fixtures/mtls';
import { setupLocalTestServer } from './helpers/local-server';

function cookieFields(rawHeaders: string[]): string[] {
  const values: string[] = [];

  for (let index = 0; index < rawHeaders.length; index += 2) {
    if (rawHeaders[index].toLowerCase() === 'cookie') {
      values.push(rawHeaders[index + 1]);
    }
  }

  return values;
}

describe('cookies and redirects', () => {
  const { getBaseUrl } = setupLocalTestServer();

  test('should integrate cookieJar across requests', async () => {
    const jarStore = new Map<string, string>();
    const cookieJar = {
      getCookies: () =>
        [...jarStore.entries()].map(([name, value]) => ({
          name,
          value,
        })),
      setCookie: (cookie: string) => {
        const [pair] = cookie.split(';');
        const [name, value = ''] = pair.split('=');

        jarStore.set(name, value);
      },
    };

    const setResponse = await fetch(`${getBaseUrl()}/cookies/set`, {
      cookieJar,
    });

    assert.strictEqual(setResponse.status, 200, 'cookie source request should succeed');
    assert.strictEqual(
      jarStore.get('session'),
      'abc123',
      'cookieJar should persist response cookies'
    );

    const echoResponse = await fetch(`${getBaseUrl()}/cookies/echo`, {
      cookieJar,
    });

    const body = await echoResponse.json<{ cookie: string }>();

    assert.ok(
      body.cookie.includes('session=abc123'),
      'stored cookies should be sent on the next request'
    );
  });

  test('should persist multiple raw set-cookie headers through cookieJar', async () => {
    const rawCookies: string[] = [];
    const cookieJar = {
      getCookies: () =>
        rawCookies.map((cookie) => {
          const [pair] = cookie.split(';');
          const [name, value = ''] = pair.split('=');

          return { name, value };
        }),
      setCookie: (cookie: string) => {
        rawCookies.push(cookie);
      },
    };

    const response = await fetch(`${getBaseUrl()}/cookies/set-multiple`, {
      cookieJar,
    });

    assert.strictEqual(response.status, 200, 'multiple set-cookie response should succeed');
    assert.deepStrictEqual(
      rawCookies,
      ['session=abc123; Path=/', 'csrf=token123; Path=/'],
      'cookieJar should receive each raw Set-Cookie value separately'
    );

    const echoResponse = await fetch(`${getBaseUrl()}/cookies/echo`, {
      cookieJar,
    });

    const body = await echoResponse.json<{ cookie: string }>();

    assert.ok(body.cookie.includes('session=abc123'), 'first cookie should be replayed');
    assert.ok(body.cookie.includes('csrf=token123'), 'second cookie should be replayed');
  });

  test('should send cookies as one combined field over HTTP/1.1', async () => {
    const cookieJar = {
      getCookies: () => [
        { name: 'a', value: '1' },
        { name: 'bb', value: '22' },
        { name: 'ccc', value: 'x=y' },
      ],
      setCookie: () => {},
    };

    const jarResponse = await fetch(`${getBaseUrl()}/headers/raw`, { cookieJar });
    const jarBody = await jarResponse.json<{ rawHeaders: string[] }>();

    assert.deepStrictEqual(cookieFields(jarBody.rawHeaders), ['a=1; bb=22; ccc=x=y']);

    const manualResponse = await fetch(`${getBaseUrl()}/headers/raw`, {
      headers: [
        ['X-Before', '1'],
        ['Cookie', 'm=1;n=2'],
        ['X-After', '2'],
      ],
    });

    const manualBody = await manualResponse.json<{ rawHeaders: string[] }>();
    const names = manualBody.rawHeaders.filter((_, index) => index % 2 === 0);

    assert.deepStrictEqual(
      cookieFields(manualBody.rawHeaders),
      ['m=1;n=2'],
      'a manual Cookie header should be forwarded untouched'
    );

    assert.deepStrictEqual(
      names.slice(names.indexOf('Accept-Language')),
      ['Accept-Language', 'Cookie'],
      'the Cookie header should keep its spelling and come last, where Chromium puts it on HTTP/1.1'
    );

    assert.deepStrictEqual(names.slice(0, 4), ['Host', 'Connection', 'X-Before', 'X-After']);
  });

  test('should send each cookie as its own field over HTTP/2', async () => {
    const server = createSecureServer({ key: testServerKeyPem, cert: testServerCertPem });

    server.on(
      'stream',
      (
        stream: ServerHttp2Stream,
        _headers: IncomingHttpHeaders,
        _flags: number,
        rawHeaders: string[]
      ) => {
        stream.respond({ ':status': 200, 'content-type': 'application/json' });
        stream.end(JSON.stringify({ rawHeaders }));
      }
    );

    server.listen(0, '127.0.0.1');

    await once(server, 'listening');

    const address = server.address();

    assert.ok(address && typeof address !== 'string');

    const url = `https://localhost:${address.port}/`;
    const client = createClient({
      proxy: false,
      retry: 0,
      ca: { cert: testCaPem, includeDefaultRoots: false },
    });

    try {
      const jarResponse = await client.fetch(url, {
        cookieJar: {
          getCookies: () => [
            { name: 'a', value: '1' },
            { name: 'bb', value: '22' },
            { name: 'ccc', value: 'x=y' },
          ],
          setCookie: () => {},
        },
      });

      const jarBody = await jarResponse.json<{ rawHeaders: string[] }>();

      assert.deepStrictEqual(
        cookieFields(jarBody.rawHeaders),
        ['a=1', 'bb=22', 'ccc=x=y'],
        'cookieJar cookies should be split into one field per pair, in jar order'
      );

      const manualResponse = await client.fetch(url, {
        headers: [
          ['x-before', '1'],
          ['cookie', 'm=1;n=2'],
          ['x-after', '2'],
        ],
      });

      const manualBody = await manualResponse.json<{ rawHeaders: string[] }>();
      const names = manualBody.rawHeaders.filter((_, index) => index % 2 === 0);

      assert.deepStrictEqual(
        cookieFields(manualBody.rawHeaders),
        ['m=1', 'n=2'],
        'a manual Cookie header should be split the same way'
      );

      assert.deepStrictEqual(
        names.slice(names.indexOf('accept-language'), names.indexOf('priority') + 1),
        ['accept-language', 'cookie', 'cookie', 'priority'],
        'cookie fields should sit between accept-language and priority, as in Chromium'
      );
    } finally {
      client.close();

      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('should follow redirects manually and run beforeRedirect hooks', async () => {
    const cookieJar = {
      store: new Map<string, string>(),
      getCookies(this: { store: Map<string, string> }) {
        return [...this.store.entries()].map(([name, value]) => ({
          name,
          value,
        }));
      },
      setCookie(this: { store: Map<string, string> }, cookie: string) {
        const [pair] = cookie.split(';');
        const [name, value = ''] = pair.split('=');

        this.store.set(name, value);
      },
    };

    const response = await fetch(`${getBaseUrl()}/redirect/start`, {
      cookieJar,
      hooks: {
        beforeRedirect: [
          ({ request, redirectCount, nextUrl }) => {
            assert.strictEqual(redirectCount, 1);
            assert.strictEqual(nextUrl, `${getBaseUrl()}/redirect/final`);
            request.headers.set('X-Redirect-Hook', 'active');
          },
        ],
      },
    });

    assert.strictEqual(response.status, 200, 'redirect chain should resolve to final response');
    assert.strictEqual(response.redirected, true, 'final response should be marked redirected');
    assert.strictEqual(response.wreq.redirectChain.length, 1, 'redirect chain should be recorded');

    const body = await response.json<{
      method: string;
      cookie: string;
      hookHeader: string;
    }>();

    assert.strictEqual(body.method, 'GET', 'GET redirect should preserve method');
    assert.ok(
      body.cookie.includes('redirect_session=1'),
      'intermediate set-cookie should affect the next redirect hop'
    );

    assert.strictEqual(
      body.hookHeader,
      'active',
      'beforeRedirect should be able to mutate next request'
    );
  });

  test('should release intermediate response bodies before following redirects', async () => {
    const client = createClient({
      baseURL: getBaseUrl(),
      poolMaxSize: 1,
      timeout: 1_000,
    });

    try {
      const response = await client.get('/redirect/start');

      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.redirected, true);
      assert.strictEqual((await response.json<{ method: string }>()).method, 'GET');
    } finally {
      client.close();
    }
  });

  test('should rewrite POST to GET on 302 redirects', async () => {
    const response = await fetch(`${getBaseUrl()}/redirect/post-start`, {
      method: 'POST',
      body: 'hello',
    });

    const body = await response.json<{ method: string }>();

    assert.strictEqual(body.method, 'GET', '302 redirect from POST should be rewritten to GET');
  });

  test('should return 300 Multiple Choices without following Location', async () => {
    const response = await fetch(`${getBaseUrl()}/redirect/multiple-choices`);

    assert.strictEqual(response.status, 300);
    assert.strictEqual(response.headers.get('location'), '/redirect/final');
    assert.strictEqual(response.redirected, false);
    assert.deepStrictEqual(response.wreq.redirectChain, []);
  });

  test('should apply response Referrer-Policy across redirects', async () => {
    const sameOriginReferrer = `${getBaseUrl()}/private/path?token=secret#fragment`;
    const crossOriginReferrer = 'https://source.example/private/path?token=secret#fragment';
    const cases = [
      { policy: 'no-referrer', referrer: sameOriginReferrer, expected: '' },
      { policy: 'no-referrer-when-downgrade', referrer: crossOriginReferrer, expected: '' },
      {
        policy: 'same-origin',
        referrer: sameOriginReferrer,
        expected: `${getBaseUrl()}/private/path?token=secret`,
      },
      { policy: 'origin', referrer: crossOriginReferrer, expected: 'https://source.example/' },
      { policy: 'strict-origin', referrer: crossOriginReferrer, expected: '' },
      {
        policy: 'origin-when-cross-origin',
        referrer: crossOriginReferrer,
        expected: 'https://source.example/',
      },
      { policy: 'strict-origin-when-cross-origin', referrer: crossOriginReferrer, expected: '' },
      {
        policy: 'unsafe-url',
        referrer: crossOriginReferrer,
        expected: 'https://source.example/private/path?token=secret',
      },
    ];

    for (const { policy, referrer, expected } of cases) {
      const start = new URL('/redirect/start', getBaseUrl());

      start.searchParams.set('referrerPolicy', policy);

      const response = await fetch(start, {
        headers: { Referer: referrer },
      });

      const body = await response.json<{ referrer: string }>();

      assert.strictEqual(body.referrer, expected, policy);
    }
  });

  test('should strip credentials and cookies on cross-origin redirects', async () => {
    const target = new URL('/redirect/final', getBaseUrl());

    target.hostname = 'localhost';

    const start = new URL('/redirect/start', getBaseUrl());

    start.searchParams.set('target', target.toString());

    const response = await fetch(start, {
      headers: {
        authorization: 'Bearer secret',
        cookie: 'manual_session=secret',
        'proxy-authorization': 'Basic secret',
      },
    });

    const body = await response.json<{
      authorization: string;
      cookie: string;
      proxyAuthorization: string;
    }>();

    assert.strictEqual(body.authorization, '');
    assert.strictEqual(body.cookie, '');
    assert.strictEqual(body.proxyAuthorization, '');
  });

  test('should support manual redirect mode', async () => {
    const response = await fetch(`${getBaseUrl()}/redirect/start`, {
      redirect: 'manual',
    });

    assert.strictEqual(
      response.status,
      302,
      'manual redirect mode should return the redirect response'
    );

    assert.strictEqual(
      response.headers.get('location'),
      '/redirect/final',
      'manual redirect mode should expose Location'
    );

    assert.strictEqual(
      response.redirected,
      false,
      'manual redirect response should not be marked redirected'
    );
  });

  test('should support redirect error mode', async () => {
    await assert.rejects(
      async () => {
        await fetch(`${getBaseUrl()}/redirect/start`, {
          redirect: 'error',
        });
      },
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes('Redirect encountered') &&
        'code' in (error as object),
      'redirect error mode should throw on first redirect response'
    );
  });

  test('should reject when maxRedirects is exceeded', async () => {
    await assert.rejects(
      async () => {
        await fetch(`${getBaseUrl()}/redirect/chain?count=2`, {
          maxRedirects: 1,
        });
      },
      (error: unknown) =>
        error instanceof Error &&
        'code' in (error as object) &&
        (error as { code?: unknown }).code === 'ERR_TOO_MANY_REDIRECTS'
    );
  });

  test('should end redirect loops at the redirect limit', async () => {
    await assert.rejects(
      async () => {
        await fetch(`${getBaseUrl()}/redirect/loop-a`);
      },
      (error: unknown) =>
        error instanceof Error &&
        'code' in (error as object) &&
        (error as { code?: unknown }).code === 'ERR_TOO_MANY_REDIRECTS'
    );
  });
});
