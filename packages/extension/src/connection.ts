import net, { type Socket } from 'node:net';
import { randomBytes } from 'node:crypto';
import { proof, receiveFrames, sendFrame, type HelperEvent } from './transport.js';
import type { HarnessSession } from './harnessSession.js';

export type Health = ReturnType<HarnessSession['health']>;

export type ServerMessage = HelperEvent | Health | { type: 'stopping' };

export function connect(
  address: { host: string; port: number; key: string },
  receive: (event: ServerMessage) => void,
): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const { host, port, key } = address;
    const socket = net.connect(port, host);
    socket.setTimeout(5000, () => socket.destroy(new Error('Helper handshake timed out')));
    socket.on('error', reject);
    socket.once('close', () => reject(new Error('Helper closed the connection')));
    let expected: string | undefined;
    let authenticated = false;
    receiveFrames(socket, line => {
      const frame = JSON.parse(line);
      if (authenticated) {
        receive(frame);
      } else if (expected) {
        if (frame.proof !== expected) throw new Error('Vexil helper authentication failed');
        authenticated = true;
        socket.setTimeout(0);
        resolve(socket);
      } else {
        if (!/^[0-9a-f]{64}$/.test(frame.challenge)) throw new Error('Invalid Vexil challenge');
        const nonce = randomBytes(32).toString('hex');
        expected = proof(key, 'server', frame.challenge + nonce);
        sendFrame(socket, { nonce, proof: proof(key, 'client', frame.challenge + nonce) });
      }
    }, 256 * 1024 * 1024);
  });
}
