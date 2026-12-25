import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 64 * 1024 * 1024;

export interface MinimalWebSocket {
  send(text: string): void;
  close(): void;
  readonly isOpen: boolean;
}

export function upgradeWebSocket(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  handlers: {
    onMessage: (text: string) => void;
    onClose: () => void;
  },
): MinimalWebSocket | undefined {
  const key = req.headers['sec-websocket-key'];
  if (!key || typeof key !== 'string') {
    socket.destroy();
    return undefined;
  }

  const accept = createHash('sha1')
    .update(key + WS_MAGIC_GUID)
    .digest('base64');

  socket.write(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '\r\n',
    ].join('\r\n'),
  );

  let closed = false;
  let buffer: Buffer = Buffer.alloc(0);
  let fragmentedChunks: Buffer[] = [];
  let fragmentedOpcode = 0;

  const markClosed = () => {
    if (closed) return;
    closed = true;
    handlers.onClose();
  };

  const writeFrame = (opcode: number, payload: Buffer) => {
    if (closed || socket.destroyed) return;
    const len = payload.length;
    let header: Buffer;
    if (len < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode;
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    socket.write(Buffer.concat([header, payload]));
  };

  const processBuffer = () => {
    while (buffer.length >= 2) {
      const b0 = buffer[0]!;
      const b1 = buffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        const big = buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME_BYTES)) {
          socket.destroy();
          return;
        }
        payloadLen = Number(big);
        offset = 10;
      }

      if (payloadLen > MAX_FRAME_BYTES) {
        socket.destroy();
        return;
      }

      const maskBytes = masked ? 4 : 0;
      const frameEnd = offset + maskBytes + payloadLen;
      if (buffer.length < frameEnd) return;

      let payload = buffer.subarray(offset + maskBytes, frameEnd);
      if (masked) {
        const mask = buffer.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i]! ^ mask[i & 3]!;
        }
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }

      buffer = buffer.subarray(frameEnd);

      if (opcode === 0x8) {
        // Close
        writeFrame(0x8, Buffer.alloc(0));
        socket.end();
        markClosed();
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        writeFrame(0xa, payload);
        continue;
      }
      if (opcode === 0xa) {
        // Pong
        continue;
      }

      if (opcode === 0x0) {
        fragmentedChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(fragmentedChunks);
          fragmentedChunks = [];
          if (fragmentedOpcode === 0x1) {
            handlers.onMessage(full.toString('utf8'));
          }
          fragmentedOpcode = 0;
        }
      } else if (opcode === 0x1) {
        if (fin) {
          handlers.onMessage(payload.toString('utf8'));
        } else {
          fragmentedOpcode = 0x1;
          fragmentedChunks = [payload];
        }
      }
    }
  };

  socket.on('data', (chunk: Buffer) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    processBuffer();
  });
  socket.on('close', markClosed);
  socket.on('error', markClosed);

  if (head.length > 0) {
    buffer = Buffer.from(head);
    processBuffer();
  }

  return {
    get isOpen() {
      return !closed && !socket.destroyed;
    },
    send(text: string) {
      writeFrame(0x1, Buffer.from(text, 'utf8'));
    },
    close() {
      if (closed) return;
      writeFrame(0x8, Buffer.alloc(0));
      socket.end();
      markClosed();
    },
  };
}
