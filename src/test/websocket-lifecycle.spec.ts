import { WebSocketServer } from 'ws';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { after, describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { Worker } from 'node:worker_threads';
import { CloseEvent as WreqCloseEvent, WebSocket as WreqWebSocket, websocket } from '../node-wreq';
import { onceEvent } from './helpers/local-server';

setFlagsFromString('--expose-gc');

const forceGc = runInNewContext('gc') as () => void;

// The repo's ambient `ws` typings only cover what the shared test server uses.
type Listener = (...args: never[]) => void;

interface Peer {
  readonly OPEN: number;
  readonly CLOSED: number;
  readonly readyState: number;
  send(data: string | Buffer): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: string, listener: Listener): void;
}

interface PeerServer {
  readonly clients: Set<Peer>;
  address(): { port: number };
  on(event: string, listener: Listener): void;
  once(event: string, listener: Listener): void;
  close(callback: () => void): void;
}

const PeerServerConstructor = WebSocketServer as unknown as new (options: {
  host: string;
  port: number;
}) => PeerServer;

async function startWsServer(
  options: { onHeaders?: (headers: string[]) => void } = {}
): Promise<{ server: PeerServer; url: string; peers: Peer[] }> {
  const server = new PeerServerConstructor({ host: '127.0.0.1', port: 0 });
  const peers: Peer[] = [];

  if (options.onHeaders) {
    server.on('headers', options.onHeaders);
  }

  server.on('connection', (peer: Peer) => peers.push(peer));

  await new Promise<void>((resolve) => server.once('listening', () => resolve()));

  const { port } = server.address() as { port: number };

  return { server, url: `ws://127.0.0.1:${port}/ws`, peers };
}

async function stopWsServer(server: PeerServer): Promise<void> {
  for (const client of server.clients) {
    client.terminate();
  }

  await new Promise<void>((resolve) => server.close(() => resolve()));
}

// Completes the opening handshake and then ignores everything, like a peer that vanished.
async function startSilentServer(): Promise<{ server: Server; url: string; sockets: Socket[] }> {
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);

    let head = '';

    const onData = (chunk: Buffer) => {
      head += chunk.toString('latin1');

      const match = /sec-websocket-key:\s*(\S+)/i.exec(head);

      if (!head.includes('\r\n\r\n') || !match) {
        return;
      }

      socket.off('data', onData);
      socket.on('data', () => undefined);

      const accept = createHash('sha1')
        .update(`${match[1]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');

      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
    };

    socket.on('data', onData);
    socket.on('error', () => undefined);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  const { port } = server.address() as { port: number };

  return { server, url: `ws://127.0.0.1:${port}/silent`, sockets };
}

function countThreads(): number | undefined {
  try {
    if (process.platform === 'linux') {
      const status = readFileSync('/proc/self/status', 'utf8');
      const match = /^Threads:\s+(\d+)/m.exec(status);

      return match ? Number(match[1]) : undefined;
    }

    if (process.platform === 'darwin') {
      const output = execFileSync('ps', ['-M', '-p', String(process.pid)], { encoding: 'utf8' });

      return output.trim().split('\n').length - 1;
    }
  } catch {
    return undefined;
  }

  return undefined;
}

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (condition()) {
      return true;
    }

    forceGc();

    await delay(20);
  }

  return condition();
}

async function openAndForget(url: string): Promise<void> {
  await websocket(url);
}

async function openWithListenerAndForget(url: string, received: string[]): Promise<void> {
  const socket = await websocket(url);

  socket.addEventListener('message', (event) => {
    received.push(String(event.data));
  });
}

const BACKPRESSURE_WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const { WebSocketServer } = require(workerData.wsPath);
const counter = new Int32Array(workerData.counter);
const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });

server.on('listening', () => parentPort.postMessage(server.address().port));
server.on('connection', (peer) => {
  peer.on('error', () => {});
  const payload = Buffer.alloc(workerData.messageSize, 7);

  for (let index = 0; index < workerData.messageCount; index += 1) {
    peer.send(payload, (error) => {
      if (!error) {
        Atomics.add(counter, 0, 1);
      }
    });
  }
});
`;

describe('websocket lifecycle', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  after(async () => {
    for (let index = cleanups.length - 1; index >= 0; index -= 1) {
      await cleanups[index]();
    }
  });

  test('should persist handshake Set-Cookie headers into the cookie jar before open', async () => {
    const { server, url } = await startWsServer({
      onHeaders: (headers) => {
        headers.push('Set-Cookie: session=abc; Path=/', 'Set-Cookie: theme=dark');
      },
    });

    cleanups.push(() => stopWsServer(server));

    const stored: Array<[string, string]> = [];
    const events: string[] = [];
    const socket = new WreqWebSocket(url, {
      cookieJar: {
        getCookies: () => [],
        setCookie: async (cookie: string, cookieUrl: string) => {
          await delay(5);
          events.push('setCookie');
          stored.push([cookie, cookieUrl]);
        },
      },
    });

    socket.addEventListener('open', () => events.push('open'));

    await socket.opened;

    assert.deepStrictEqual(stored, [
      ['session=abc; Path=/', url.replace('ws://', 'http://')],
      ['theme=dark', url.replace('ws://', 'http://')],
    ]);

    assert.deepStrictEqual(events, ['setCookie', 'setCookie', 'open']);

    const closed = onceEvent<WreqCloseEvent>(socket, 'close');

    socket.close();

    await closed;
  });

  test('should fail the connection when the cookie jar rejects a handshake cookie', async () => {
    const { server, url, peers } = await startWsServer({
      onHeaders: (headers) => {
        headers.push('Set-Cookie: session=abc');
      },
    });

    cleanups.push(() => stopWsServer(server));

    const socket = new WreqWebSocket(url, {
      cookieJar: {
        getCookies: () => [],
        setCookie: () => {
          throw new Error('cookie store failed');
        },
      },
    });

    const closed = onceEvent<WreqCloseEvent>(socket, 'close');

    await assert.rejects(socket.opened, /cookie store failed/);

    const closeEvent = await closed;

    assert.strictEqual(closeEvent.code, 1006);
    assert.strictEqual(socket.readyState, WreqWebSocket.CLOSED);
    assert.ok(
      await waitFor(() => peers.length === 1 && peers[0].readyState === peers[0].CLOSED, 3_000),
      'the native connection should be released'
    );
  });

  test('should give up on an unanswered closing handshake after closeTimeout', async () => {
    const { server, url, sockets } = await startSilentServer();

    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const socket of sockets) {
            socket.destroy();
          }

          server.close(() => resolve());
        })
    );

    const socket = new WreqWebSocket(url, { closeTimeout: 200 });

    await socket.opened;

    const events: string[] = [];

    socket.addEventListener('error', () => events.push('error'));

    const closed = onceEvent<WreqCloseEvent>(socket, 'close');
    const startedAt = Date.now();

    socket.close(1000, 'bye');
    assert.strictEqual(socket.readyState, WreqWebSocket.CLOSING);

    const closeEvent = await Promise.race([
      closed,
      delay(5_000).then(() => assert.fail('close event never fired')),
    ]);

    assert.ok(Date.now() - startedAt >= 150, 'should wait for the peer for closeTimeout');
    assert.strictEqual(closeEvent.code, 1006);
    assert.strictEqual(closeEvent.wasClean, false);
    assert.strictEqual(socket.readyState, WreqWebSocket.CLOSED);
    assert.deepStrictEqual(events, []);
  });

  test('should reject an invalid closeTimeout', async () => {
    const socket = new WreqWebSocket('ws://127.0.0.1:9/ws', { closeTimeout: -1 });

    await assert.rejects(
      socket.opened,
      (error: unknown) =>
        error instanceof TypeError &&
        error.message.includes('closeTimeout must be a finite non-negative number')
    );
  });

  test('should not fire events after close when sends race a server-initiated close', async () => {
    const { server, url } = await startWsServer();

    cleanups.push(() => stopWsServer(server));
    server.on('connection', (peer: Peer) => peer.close(1000, 'go away'));

    const socket = new WreqWebSocket(url);
    const events: string[] = [];

    socket.addEventListener('open', () => {
      events.push('open');

      for (let index = 0; index < 50; index += 1) {
        socket.send(`message ${index}`);
      }
    });

    socket.addEventListener('error', () => events.push('error'));
    socket.addEventListener('close', () => events.push('close'));

    await onceEvent(socket, 'close');
    // Let every queued native send settle.
    await delay(200);

    assert.deepStrictEqual(events, ['open', 'close']);
  });

  test('should stop reading the socket while JS is not consuming messages', async (t) => {
    if (process.platform === 'win32') {
      // The server sees backpressure only once its own kernel stops accepting data. Windows
      // loopback keeps accepting the whole flood, so this measurement cannot work there.
      t.skip('loopback send buffers on Windows hide the backpressure from the server');

      return;
    }

    const counter = new SharedArrayBuffer(4);
    const messageCount = 800;
    const worker = new Worker(BACKPRESSURE_WORKER, {
      eval: true,
      workerData: {
        counter,
        messageCount,
        messageSize: 128 * 1024,
        wsPath: require.resolve('ws'),
      },
    });

    cleanups.push(async () => {
      await worker.terminate();
    });

    const port = await new Promise<number>((resolve) => worker.once('message', resolve));
    const socket = new WreqWebSocket(`ws://127.0.0.1:${port}/flood`);
    const closed = onceEvent<WreqCloseEvent>(socket, 'close');

    await socket.opened;

    // Block this thread completely, like a consumer stuck in synchronous work. Only the native side
    // (and the server in its worker) keep running.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000);

    const delivered = Atomics.load(new Int32Array(counter), 0);

    assert.ok(
      delivered < messageCount / 2,
      `server could push ${delivered} of ${messageCount} 128 KiB messages into a blocked client`
    );

    await worker.terminate();
    await closed;
  });

  test('should not spawn an OS thread per pending read or send', async (t) => {
    if (countThreads() === undefined) {
      t.skip('thread count is not available on this platform');

      return;
    }

    const { server, url } = await startWsServer();

    cleanups.push(() => stopWsServer(server));
    server.on('connection', (peer: Peer) => peer.on('message', (data: Buffer) => peer.send(data)));

    // Warm up the shared runtime and the client.
    const warmup = await websocket(url);
    const warmupClosed = onceEvent(warmup, 'close');

    warmup.close();

    await warmupClosed;

    const before = countThreads() ?? 0;
    const sockets = await Promise.all(Array.from({ length: 24 }, () => websocket(url)));

    for (const socket of sockets) {
      for (let index = 0; index < 10; index += 1) {
        socket.send(`ping ${index}`);
      }
    }

    await delay(50);

    const during = countThreads() ?? 0;

    await Promise.all(
      sockets.map((socket) => {
        const closed = onceEvent(socket, 'close');

        socket.close();

        return closed;
      })
    );

    assert.ok(
      during - before < 12,
      `thread count grew from ${before} to ${during} with 24 idle sockets`
    );
  });

  test('should close a socket that was dropped without listeners once it is collected', async () => {
    const { server, url, peers } = await startWsServer();

    cleanups.push(() => stopWsServer(server));

    await openAndForget(url);

    assert.strictEqual(peers.length, 1);

    let closeCode: number | undefined;

    peers[0].on('close', (code: number) => {
      closeCode = code;
    });

    assert.ok(
      await waitFor(() => closeCode !== undefined, 5_000),
      'collected WebSocket should release its connection'
    );

    // Closed with a close frame (no status code), not just a dropped TCP connection.
    assert.strictEqual(closeCode, 1005);
  });

  test('should keep an unreferenced socket with message listeners alive', async () => {
    const { server, url, peers } = await startWsServer();

    cleanups.push(() => stopWsServer(server));

    const received: string[] = [];

    await openWithListenerAndForget(url, received);

    for (let index = 0; index < 10; index += 1) {
      forceGc();

      await delay(20);
    }

    assert.strictEqual(peers[0].readyState, peers[0].OPEN);

    peers[0].send('still here');

    assert.ok(await waitFor(() => received.length === 1, 3_000));
    assert.deepStrictEqual(received, ['still here']);
    peers[0].close();
  });
});
