import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer, type AddressInfo, type Socket } from 'node:net';
import { describe, test } from 'node:test';
import { CloseEvent as WreqCloseEvent, fetch, WebSocket as WreqWebSocket } from '../node-wreq';

const WEBSOCKET_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Accepts a WebSocket handshake on a raw socket, then lets the test write arbitrary bytes. */
async function withRawWebSocketServer(
  afterHandshake: (socket: Socket) => void,
  run: (url: string) => Promise<void>
): Promise<void> {
  const server = createTcpServer((socket) => {
    let head = '';

    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      if (head.includes('\r\n\r\n')) {
        return;
      }

      head += chunk.toString('latin1');

      if (!head.includes('\r\n\r\n')) {
        return;
      }

      const key = /sec-websocket-key:\s*(\S+)/i.exec(head)?.[1] ?? '';
      const accept = createHash('sha1')
        .update(key + WEBSOCKET_GUID)
        .digest('base64');

      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );

      afterHandshake(socket);
    });
  });

  server.listen(0, '127.0.0.1');

  await once(server, 'listening');

  try {
    await run(`ws://127.0.0.1:${(server.address() as AddressInfo).port}/socket`);
  } finally {
    server.close();
  }
}

async function collectCloseSequence(url: string) {
  const socket = new WreqWebSocket(url);
  const events: string[] = [];
  let stateAtError: number | undefined;

  socket.addEventListener('error', () => {
    events.push('error');
    stateAtError = socket.readyState;
  });

  const [closeEvent] = (await once(socket, 'close')) as [WreqCloseEvent];

  events.push('close');

  return { events, stateAtError, closeEvent };
}

describe('standards behaviour', () => {
  test('readable() consumes the body like reading response.body', async () => {
    const server = createHttpServer((_request, response) => {
      response.end('streamed body');
    });

    server.listen(0, '127.0.0.1');

    await once(server, 'listening');

    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);

      const chunks: Buffer[] = [];

      for await (const chunk of response.wreq.readable()) {
        chunks.push(Buffer.from(chunk as Uint8Array));
      }

      assert.strictEqual(Buffer.concat(chunks).toString(), 'streamed body');
      assert.strictEqual(response.bodyUsed, true);

      await assert.rejects(response.text(), TypeError);
    } finally {
      server.close();
    }
  });

  test('fires error before close when the peer violates the protocol', async () => {
    await withRawWebSocketServer(
      // A frame with reserved bits set and no negotiated extension.
      (socket) => socket.write(Buffer.from([0xf1, 0x00])),
      async (url) => {
        const { events, stateAtError, closeEvent } = await collectCloseSequence(url);

        assert.deepStrictEqual(events, ['error', 'close']);
        assert.strictEqual(stateAtError, WreqWebSocket.CLOSED);
        assert.strictEqual(closeEvent.code, 1006);
        assert.strictEqual(closeEvent.wasClean, false);
      }
    );
  });

  test('fires only close when the connection just goes away', async () => {
    await withRawWebSocketServer(
      (socket) => socket.destroy(),
      async (url) => {
        const { events, closeEvent } = await collectCloseSequence(url);

        assert.deepStrictEqual(events, ['close']);
        assert.strictEqual(closeEvent.code, 1006);
        assert.strictEqual(closeEvent.wasClean, false);
      }
    );
  });
});
