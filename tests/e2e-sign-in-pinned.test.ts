import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { connect, type Socket } from 'node:net';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Principal } from '../src/model.js';
import type { server } from '../src/server.js';
import { useTestStore } from './helpers/test-store.js';

// GY-5533: tests/goal-review-signs-in.test.ts passed in 66 s and then hung until its 300 s file bound. Its
// pacing proxy has no 'upgrade' listener, so Node handed it each WebSocket handshake of the Lead page's
// terminal as an ordinary GET, and it forwarded that to the control plane 1.5 s late with the upgrade
// headers still on. The control plane upgraded the connection and opened the terminal stream; the
// proxy's own client, with no upgrade handler either, hung up; and the server kept the half-closed socket
// and the stream's refresh timer for good: it released a stream on 'close' and 'error', never when the
// peer only hangs up. Here a client hangs up on an upgraded terminal socket the same way.

const owner: Principal = { id: 'owner', role: 'admin' };
const token = `owner-token-${'x'.repeat(32)}`;
let url: string, http: ReturnType<typeof server>;
useTestStore('e2e_sign_in_pinned', { credentials: [{ ...owner, token }] }, ctx => { url = ctx.url; http = ctx.http; });

/** The terminal's WebSocket handshake on a raw TCP socket: every byte after the server's 101 head goes to ON, and it resolves once that head has arrived. */
const upgraded = (port: number, on: (bytes: string) => void) => new Promise<Socket>((resolve, reject) => {
  const raw = connect(port, '127.0.0.1');
  raw.once('error', reject);
  let text = '', head = false;
  raw.on('data', (chunk: Buffer) => {
    if (head) return on(chunk.toString('latin1'));
    text += chunk.toString('latin1');
    const at = text.indexOf('\r\n\r\n');
    if (at < 0) return;
    assert.match(text.slice(0, at), /^HTTP\/1\.1 101 Switching Protocols\r\n/);
    head = true; on(text.slice(at + 4)); resolve(raw);
  });
  raw.write(['GET /api/terminal?cols=80&rows=24 HTTP/1.1', `Host: 127.0.0.1:${port}`, 'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13', `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`, `Sec-WebSocket-Protocol: mainworks, ${token}`, '', ''].join('\r\n'));
});

/** The opcodes of the whole frames in TEXT, the server's frames being unmasked, walked from its start. */
const opcodes = (text: string) => {
  const found: number[] = [];
  for (let at = 0; text.length - at >= 2;) {
    const length = text.charCodeAt(at + 1) & 127, offset = length < 126 ? 2 : length === 126 ? 4 : 10;
    if (text.length - at < offset + length) break;
    found.push(text.charCodeAt(at) & 15); at += offset + length;
  }
  return found;
};

test('unit:e2e-sign-in-pinned — a terminal socket whose peer hangs up is closed with its stream, so no half-closed upgrade keeps the process alive', async () => {
  // An upgraded socket outlives closeAllConnections: it is dropped after the test whatever it showed.
  const sockets = new Set<Duplex>();
  http.on('upgrade', (_req: IncomingMessage, socket: Duplex) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  let shown = '';
  const raw = await upgraded(Number(new URL(url).port), bytes => { shown += bytes; });
  try {
    const until = async (ready: () => boolean, what: string) => {
      for (const end = Date.now() + 5_000; !ready(); await new Promise(done => setTimeout(done, 20))) assert.ok(Date.now() < end, what);
    };
    // The stream is live: its first frame is the session hello (a text frame), and the socket stays open while its peer holds it.
    await until(() => opcodes(shown).length > 0, 'the terminal stream sent no frame');
    assert.equal(opcodes(shown)[0], 1, 'the first frame after the handshake is the session hello');
    await new Promise(done => setTimeout(done, 300));
    assert.equal(raw.readableEnded, false, 'the upgraded socket stays open while its peer holds it');
    // The peer hangs up: it sends FIN and keeps reading, as the sign-in test's proxy client does.
    raw.end();
    // The server closes its own side within the bound: a close frame, then FIN.
    await until(() => raw.readableEnded, 'the server kept the half-closed terminal socket open');
    assert.ok(opcodes(shown).includes(8), 'the server answers the hang-up with a close frame');
  } finally { raw.destroy(); for (const socket of sockets) socket.destroy(); }
});
