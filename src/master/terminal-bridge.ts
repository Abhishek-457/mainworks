// Concern: the host side of the Master page's terminal on a compose install (GY-3241) — the loop, which runs beside Herdr, streams panes for a server that cannot —
// and of the item page's worker run logs (GY-3259), which only this host holds.
import { terminalStream, type SessionReader, type TerminalStream } from './terminal-session.js';
import { readRunLog } from '../headless-session.js';
import { saveInboxFile } from './inbox.js';
/**
 * Keeps one WebSocket open to the control plane's /api/terminal-host with the loop's coordinator
 * credential, reconnecting until SIGNAL aborts (CONNECTED is told of each connection). For each `open` the server sends, it runs the herdr
 * terminal stream here and relays its lines back; `command` writes to that stream and `close` ends it.
 * A `log` asks for one bounded chunk of a worker run's log under ROOT, answered once.
 *
 * The stream is a long-lived interactive child, not a run-to-completion call, so it cannot go
 * through src/child-runner.ts; like the loop's own restart in loop-restart.ts it takes `spawn`
 * by dynamic import, and nothing in src/master/ imports node:child_process.
 */
export async function bridgeTerminals(url: string, token: string, signal: AbortSignal, connected: () => void = () => {}, session?: SessionReader, root?: string, refreshMs = 1_000, openStream: typeof terminalStream = terminalStream) {
  const connect = () => {
    if (signal.aborted) return;
    const socket = new WebSocket(`${url.replace(/^http/, 'ws')}/api/terminal-host`, ['mainworks', token]);
    const streams = new Map<string, TerminalStream>();
    const send = (value: unknown) => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value)); };
    socket.onmessage = event => {
      let message: any; try { message = JSON.parse(String(event.data)); } catch { return; }
      if (message.type === 'log') send({ id: message.id, answer: root ? readRunLog(root, String(message.run), Number(message.cursor) || 0) : null });
      if (message.type === 'upload') send({ id: message.id, answer: root ? saveInboxFile(root, String(message.name), Buffer.from(String(message.data), 'base64')) : null });
      if (message.type === 'open') streams.set(String(message.id), openStream(message, { line: line => send({ id: message.id, line }), exit: reason => { streams.get(String(message.id))?.end(); streams.delete(String(message.id)); send({ id: message.id, exit: reason }); } }, session, undefined, refreshMs));
      const child = streams.get(String(message.id));
      if (message.type === 'command' && child) child.send(message.command);
      if (message.type === 'close' && child) { child.end(); streams.delete(String(message.id)); }
    };
    socket.onopen = connected;
    socket.onerror = () => {};
    const abort = () => { for (const child of streams.values()) child.end(); streams.clear(); socket.close(); };
    socket.onclose = () => {
      signal.removeEventListener('abort', abort);
      for (const child of streams.values()) child.end();
      if (!signal.aborted) setTimeout(connect, 1_000).unref();
    };
    signal.addEventListener('abort', abort, { once: true });
  };
  connect();
}
