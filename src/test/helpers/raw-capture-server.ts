import { Buffer } from 'node:buffer';
import { createServer, type Server, type Socket } from 'node:net';
import { after, before } from 'node:test';

export type CapturedRequest = {
  requestLine: string;
  headers: Array<[string, string]>;
};

export type CapturedClientHello = {
  alpn: string[];
  extensionTypes: number[];
};

/** ALPS (application_settings), old and new codepoints. */
export const ALPS_EXTENSION_TYPES = [0x4469, 0x44cd];

const ALPN_EXTENSION_TYPE = 0x0010;

function parseRequestHead(head: string): CapturedRequest {
  const [requestLine = '', ...lines] = head.split('\r\n');

  return {
    requestLine,
    headers: lines.map((line) => {
      const colon = line.indexOf(':');

      return [line.slice(0, colon), line.slice(colon + 1).trim()];
    }),
  };
}

/** Returns the ClientHello once the whole first TLS record is buffered, otherwise `undefined`. */
function parseClientHello(buffer: Buffer): CapturedClientHello | undefined {
  if (buffer.length < 5) {
    return undefined;
  }

  if (buffer[0] !== 0x16) {
    throw new Error(`not a TLS handshake record: ${buffer[0]}`);
  }

  const recordEnd = 5 + buffer.readUInt16BE(3);

  if (buffer.length < recordEnd) {
    return undefined;
  }

  // Handshake header (4), legacy version (2), random (32).
  let offset = 5 + 4 + 2 + 32;

  offset += 1 + buffer[offset];
  offset += 2 + buffer.readUInt16BE(offset);
  offset += 1 + buffer[offset];

  const extensionsEnd = offset + 2 + buffer.readUInt16BE(offset);
  const extensionTypes: number[] = [];
  const alpn: string[] = [];

  offset += 2;

  while (offset < extensionsEnd) {
    const type = buffer.readUInt16BE(offset);
    const length = buffer.readUInt16BE(offset + 2);
    const data = buffer.subarray(offset + 4, offset + 4 + length);

    extensionTypes.push(type);

    if (type === ALPN_EXTENSION_TYPE) {
      let cursor = 2;

      while (cursor < data.length) {
        const protocolLength = data[cursor];

        alpn.push(data.subarray(cursor + 1, cursor + 1 + protocolLength).toString('latin1'));
        cursor += 1 + protocolLength;
      }
    }

    offset += 4 + length;
  }

  return { alpn, extensionTypes };
}

/**
 * A plain TCP server that records exactly what a client puts on the wire: the head of an
 * HTTP/1.1 request (names keep their spelling and order) or the first TLS ClientHello. It answers
 * a request with `400` and drops TLS connections, so clients see an error.
 */
export function setupRawCaptureServer() {
  let server: Server | undefined;
  let port = 0;
  const requests: CapturedRequest[] = [];
  const clientHellos: CapturedClientHello[] = [];
  const sockets = new Set<Socket>();

  before(async () => {
    server = createServer((socket) => {
      let buffer = Buffer.alloc(0);

      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);

        if (buffer[0] === 0x16) {
          const hello = parseClientHello(buffer);

          if (hello) {
            clientHellos.push(hello);
            socket.destroy();
          }

          return;
        }

        const end = buffer.indexOf('\r\n\r\n');

        if (end === -1) {
          return;
        }

        requests.push(parseRequestHead(buffer.subarray(0, end).toString('latin1')));
        socket.end('HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
      });
    });

    await new Promise<void>((resolve) => {
      server!.listen(0, '127.0.0.1', resolve);
    });

    const address = server.address();

    port = typeof address === 'object' && address ? address.port : 0;
  });

  after(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }

    await new Promise<void>((resolve) => {
      server?.close(() => resolve());
    });
  });

  return {
    getHost: () => `127.0.0.1:${port}`,
    /** Returns and forgets the requests captured so far. */
    takeRequests: () => requests.splice(0),
    /** Returns and forgets the ClientHellos captured so far. */
    takeClientHellos: () => clientHellos.splice(0),
  };
}
