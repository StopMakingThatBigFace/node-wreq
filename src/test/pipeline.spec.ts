import type { AddressInfo } from 'node:net';
import assert from 'node:assert';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { after, before, describe, test } from 'node:test';
import {
  type BeforeRequestContext,
  type CookieJar,
  Headers,
  HTTPError,
  Request as WreqRequest,
  createClient,
  fetch,
} from '../node-wreq';

type EchoBody = {
  url: string;
  cookie: string | null;
  rawHeaders: string[];
};

function memoryJar(initial: Record<string, string> = {}): CookieJar & {
  store: Map<string, string>;
} {
  const store = new Map(Object.entries(initial));

  return {
    store,
    getCookies: () => [...store.entries()].map(([name, value]) => ({ name, value })),
    setCookie: (cookie: string) => {
      const [pair] = cookie.split(';');
      const separator = pair.indexOf('=');

      store.set(pair.slice(0, separator), pair.slice(separator + 1));
    },
  };
}

function sendEcho(request: IncomingMessage, response: ServerResponse): void {
  const cookie = request.headers.cookie;
  const body: EchoBody = {
    url: request.url ?? '',
    cookie: cookie ?? null,
    rawHeaders: request.rawHeaders,
  };

  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}

async function drain(request: IncomingMessage): Promise<void> {
  for await (const _chunk of request) {
    // Read the request body so the response can be written cleanly.
  }
}

function setupPipelineServers() {
  const servers: Server[] = [];
  const baseUrls: string[] = [];
  const hits = new Map<string, number>();
  const closed = new Map<string, Promise<void>>();

  const handler = (request: IncomingMessage, response: ServerResponse) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const key = url.searchParams.get('key') ?? '';

      hits.set(key, (hits.get(key) ?? 0) + 1);

      switch (url.pathname) {
        case '/echo':
          sendEcho(request, response);

          return;

        case '/redirect-to':
          response.writeHead(Number(url.searchParams.get('status') ?? 302), {
            location: url.searchParams.get('url') ?? '/echo',
          });

          response.end();

          return;

        case '/dance':
          if ((request.headers.cookie ?? '').includes('visited=1')) {
            sendEcho(request, response);

            return;
          }

          response.writeHead(302, { location: '/dance/set' });
          response.end();

          return;

        case '/dance/set':
          response.writeHead(302, { location: '/dance', 'set-cookie': 'visited=1; Path=/' });
          response.end();

          return;

        case '/flaky': {
          const fails = Number(url.searchParams.get('fails') ?? 1);

          if ((hits.get(key) ?? 0) <= fails) {
            await drain(request);
            response.writeHead(503, { 'content-type': 'text/plain' });
            response.end('try again');

            return;
          }

          sendEcho(request, response);

          return;
        }

        case '/hang':
          setTimeout(() => {
            if (!response.writableEnded) {
              response.writeHead(200);
              response.end('late');
            }
          }, 5_000).unref();

          return;

        case '/stream-forever':
          closed.set(
            key,
            once(response, 'close').then(() => undefined)
          );

          response.writeHead(Number(url.searchParams.get('status') ?? 200), {
            'content-type': 'text/plain',
            ...(url.searchParams.has('location')
              ? { location: url.searchParams.get('location') ?? '/echo' }
              : {}),
            ...(url.searchParams.has('setcookie') ? { 'set-cookie': 'from=server' } : {}),
          });

          response.write('first chunk\n');

          return;

        default:
          response.writeHead(404);
          response.end();
      }
    })();
  };

  before(async () => {
    for (let index = 0; index < 2; index += 1) {
      const server = createServer(handler);

      server.listen(0, '127.0.0.1');

      await once(server, 'listening');
      servers.push(server);
      baseUrls.push(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    }
  });

  after(async () => {
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
  });

  return {
    base: () => baseUrls[0],
    otherOrigin: () => baseUrls[1],
    hits: (key: string) => hits.get(key) ?? 0,
    closed: (key: string) => closed.get(key),
  };
}

async function assertClosesSoon(promise: Promise<void> | undefined, message: string) {
  assert.ok(promise, `${message}: server never saw the request`);

  let timer: NodeJS.Timeout | undefined;

  try {
    await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), 3_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe('request pipeline', () => {
  const server = setupPipelineServers();

  describe('cookie jar and manual Cookie header', () => {
    test('merges manual cookies with jar cookies, jar first and winning on a clash', async () => {
      const cookieJar = memoryJar({ session: 'jar' });
      const response = await fetch(`${server.base()}/echo`, {
        cookieJar,
        headers: { cookie: 'manual=1; session=stale' },
      });

      const body = await response.json<EchoBody>();

      assert.strictEqual(body.cookie, 'session=jar; manual=1');
    });

    test('keeps a manual cookie when the jar has nothing for the URL', async () => {
      const response = await fetch(`${server.base()}/echo`, {
        cookieJar: memoryJar(),
        headers: { cookie: 'manual=1' },
      });

      assert.strictEqual((await response.json<EchoBody>()).cookie, 'manual=1');
    });

    test('does not duplicate jar cookies across retries', async () => {
      const response = await fetch(`${server.base()}/flaky?key=cookie-retry&fails=2`, {
        cookieJar: memoryJar({ session: 'jar' }),
        headers: { cookie: 'manual=1' },
        retry: 2,
      });

      const body = await response.json<EchoBody>();

      assert.strictEqual(response.status, 200);
      assert.strictEqual(body.cookie, 'session=jar; manual=1');
    });

    test('keeps the manual cookie on same-origin hops and drops it cross-origin', async () => {
      const sameOrigin = await fetch(
        `${server.base()}/redirect-to?url=${encodeURIComponent('/echo')}`,
        { cookieJar: memoryJar({ session: 'jar' }), headers: { cookie: 'manual=1' } }
      );

      assert.strictEqual((await sameOrigin.json<EchoBody>()).cookie, 'session=jar; manual=1');

      // The jar here is not origin-aware, so its cookie follows; the hand-written one must not.
      const crossOrigin = await fetch(
        `${server.base()}/redirect-to?url=${encodeURIComponent(`${server.otherOrigin()}/echo`)}`,
        { cookieJar: memoryJar({ session: 'jar' }), headers: { cookie: 'manual=1' } }
      );

      assert.strictEqual((await crossOrigin.json<EchoBody>()).cookie, 'session=jar');
    });
  });

  describe('redirect loops', () => {
    test('follows a redirect back to the same URL once a cookie was set', async () => {
      const cookieJar = memoryJar();
      const response = await fetch(`${server.base()}/dance`, { cookieJar });

      assert.strictEqual(response.status, 200);
      assert.strictEqual((await response.json<EchoBody>()).cookie, 'visited=1');
      assert.deepStrictEqual(
        response.wreq.redirectChain.map((entry) => new URL(entry.toUrl).pathname),
        ['/dance/set', '/dance']
      );
    });

    test('ends a loop where nothing changes at the redirect limit, like a browser', async () => {
      await assert.rejects(fetch(`${server.base()}/dance`), { code: 'ERR_TOO_MANY_REDIRECTS' });
    });

    test('keeps maxRedirects enforced', async () => {
      await assert.rejects(fetch(`${server.base()}/dance`, { maxRedirects: 1 }), {
        code: 'ERR_TOO_MANY_REDIRECTS',
      });
    });
  });

  describe('aborts and retries', () => {
    test('does not retry an aborted request even when ERR_ABORTED is listed', async () => {
      let retries = 0;
      const controller = new AbortController();

      setTimeout(() => controller.abort(), 100);

      await assert.rejects(
        fetch(`${server.base()}/hang?key=abort-listed`, {
          signal: controller.signal,
          retry: { limit: 3, errorCodes: ['ERR_ABORTED'] },
          hooks: { beforeRetry: [() => void (retries += 1)] },
        }),
        { name: 'AbortError' }
      );

      assert.strictEqual(retries, 0);
    });

    test('does not retry AbortSignal.timeout()', async () => {
      let retries = 0;

      await assert.rejects(
        fetch(`${server.base()}/hang?key=abort-timeout`, {
          signal: AbortSignal.timeout(100),
          retry: 3,
          hooks: { beforeRetry: [() => void (retries += 1)] },
        }),
        { name: 'AbortError' }
      );

      assert.strictEqual(retries, 0);
    });

    test('aborting during the backoff delay rejects immediately', async () => {
      const controller = new AbortController();
      const started = Date.now();

      await assert.rejects(
        fetch(`${server.base()}/flaky?key=abort-backoff&fails=5`, {
          signal: controller.signal,
          retry: {
            limit: 2,
            backoff: () => {
              setTimeout(() => controller.abort(), 50);

              return 10_000;
            },
          },
        }),
        { name: 'AbortError' }
      );

      assert.ok(Date.now() - started < 3_000, 'abort should not wait for the backoff to finish');
      assert.strictEqual(server.hits('abort-backoff'), 1);
    });

    test('matches retry.methods case-insensitively', async () => {
      const response = await fetch(`${server.base()}/flaky?key=lower-methods&fails=1`, {
        retry: { limit: 1, methods: ['get'] },
      });

      assert.strictEqual(response.status, 200);
    });

    test('calls shouldRetry once per failed attempt', async () => {
      let calls = 0;

      await assert.rejects(
        fetch(`${server.base()}/flaky?key=should-retry-once&fails=5`, {
          throwHttpErrors: true,
          retry: {
            limit: 2,
            shouldRetry: () => {
              calls += 1;

              return false;
            },
          },
        }),
        (error: unknown) => error instanceof HTTPError && error.status === 503
      );

      assert.strictEqual(calls, 1);
    });

    test('does not retry a consumed stream body and returns the real outcome', async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('payload'));
          controller.close();
        },
      });

      const response = await fetch(`${server.base()}/flaky?key=stream-body&fails=5`, {
        method: 'POST',
        body,
        retry: { limit: 2, methods: ['POST'] },
      });

      assert.strictEqual(response.status, 503);
      assert.strictEqual(await response.text(), 'try again');
      assert.strictEqual(server.hits('stream-body'), 1);
    });
  });

  describe('response bodies on failing callbacks', () => {
    test('cancels the body when onStats throws', async () => {
      await assert.rejects(
        fetch(`${server.base()}/stream-forever?key=stats-throws`, {
          onStats: () => {
            throw new Error('stats failed');
          },
        }),
        { message: 'stats failed' }
      );

      await assertClosesSoon(server.closed('stats-throws'), 'body was not cancelled');
    });

    test('cancels the body when the cookie jar throws', async () => {
      await assert.rejects(
        fetch(`${server.base()}/stream-forever?key=jar-throws&setcookie=1`, {
          cookieJar: {
            getCookies: () => [],
            setCookie: () => {
              throw new Error('jar failed');
            },
          },
        }),
        { message: 'jar failed' }
      );

      await assertClosesSoon(server.closed('jar-throws'), 'body was not cancelled');
    });

    test('cancels the redirect body when beforeRedirect throws', async () => {
      await assert.rejects(
        fetch(`${server.base()}/stream-forever?key=redirect-throws&status=302&location=/echo`, {
          hooks: {
            beforeRedirect: [
              () => {
                throw new Error('redirect hook failed');
              },
            ],
          },
        }),
        { message: 'redirect hook failed' }
      );

      await assertClosesSoon(server.closed('redirect-throws'), 'redirect body was not cancelled');
    });

    test('keeps the body readable on an HTTPError', async () => {
      const error = await fetch(`${server.base()}/flaky?key=http-error&fails=5`, {
        throwHttpErrors: true,
      }).then(
        () => assert.fail('expected HTTPError'),
        (caught: unknown) => caught as HTTPError
      );

      assert.ok(error instanceof HTTPError);
      assert.strictEqual(await error.response?.text(), 'try again');
    });
  });

  describe('option merging', () => {
    test('keeps a Request input’s headers next to client default headers', async () => {
      const client = createClient({ headers: { 'x-default': 'd' } });

      try {
        for (const request of [
          new WreqRequest(`${server.base()}/echo`, { headers: { 'x-request': 'wreq' } }),
          new globalThis.Request(`${server.base()}/echo`, { headers: { 'x-request': 'global' } }),
        ]) {
          const body = await (await client.fetch(request)).json<EchoBody>();
          const headers = new Headers(
            Array.from({ length: body.rawHeaders.length / 2 }, (_, index) => [
              body.rawHeaders[index * 2],
              body.rawHeaders[index * 2 + 1],
            ])
          );

          assert.strictEqual(headers.get('x-default'), 'd');
          assert.ok(headers.get('x-request'), 'request headers should be sent');
        }
      } finally {
        client.close();
      }
    });

    test('ignores explicit undefined per-call options instead of erasing defaults', async () => {
      const client = createClient({ throwHttpErrors: true, retry: { limit: 1 } });

      try {
        await assert.rejects(
          client.fetch(`${server.base()}/flaky?key=undefined-option&fails=5`, {
            throwHttpErrors: undefined,
          }),
          (error: unknown) => error instanceof HTTPError
        );

        const retried = await client.fetch(`${server.base()}/flaky?key=undefined-retry&fails=1`, {
          retry: { limit: undefined, statusCodes: [503] },
        });

        assert.strictEqual(retried.status, 200);
      } finally {
        client.close();
      }
    });

    test('Headers.set replaces an existing header in place', () => {
      const headers = new Headers([
        ['x-first', '1'],
        ['x-second', '2'],
        ['x-first', 'dup'],
      ]);

      headers.set('X-First', 'replaced');
      headers.set('x-third', '3');

      assert.deepStrictEqual(headers.toTuples(), [
        ['X-First', 'replaced'],
        ['x-second', '2'],
        ['x-third', '3'],
      ]);

      assert.deepStrictEqual([...headers.keys()], ['X-First', 'x-second', 'x-third']);
    });

    test('a hook overriding a header keeps the caller’s wire order', async () => {
      const response = await fetch(`${server.base()}/echo`, {
        disableDefaultHeaders: true,
        headers: [
          ['x-first', '1'],
          ['x-second', '2'],
        ],
        hooks: {
          beforeRequest: [
            ({ request }: BeforeRequestContext) => request.headers.set('x-first', 'hook'),
          ],
        },
      });

      const { rawHeaders } = await response.json<EchoBody>();
      const names = rawHeaders
        .filter((_, index) => index % 2 === 0)
        .map((name) => name.toLowerCase());

      assert.ok(names.indexOf('x-first') < names.indexOf('x-second'));
      assert.strictEqual(rawHeaders[rawHeaders.indexOf('x-first') + 1], 'hook');
    });

    test('client header merging keeps per-request order and duplicate values', () => {
      // Merging happens per call; exercise it through extend(), which uses the same rules.
      const extended = createClient({
        headers: [
          ['x-a', 'default'],
          ['x-b', 'default'],
        ],
      }).extend({
        headers: [
          ['x-b', 'one'],
          ['x-b', 'two'],
        ],
      });

      assert.deepStrictEqual(extended.defaults.headers, [
        ['x-a', 'default'],
        ['x-b', 'one'],
        ['x-b', 'two'],
      ]);

      extended.close();
    });
  });

  describe('query parameters', () => {
    test('keeps the existing query as written and places new params before the hash', async () => {
      const response = await fetch(`${server.base()}/echo?a=b%20c&flag&list=1,2#frag`, {
        query: { y: 1, a: 'z', skipped: undefined },
      });

      assert.strictEqual((await response.json<EchoBody>()).url, '/echo?flag&list=1,2&y=1&a=z');
    });

    test('adds a query to a URL that ends with a bare ?', async () => {
      const response = await fetch(`${server.base()}/echo?`, { query: { x: 'a b' } });

      assert.strictEqual((await response.json<EchoBody>()).url, '/echo?x=a+b');
    });
  });
});
