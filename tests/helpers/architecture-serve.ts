import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { after } from 'node:test';
import { serveOnce, serveRecordPath, type ServeDeclaration } from '../../src/serve-app.js';

// GY-4975: moves what a checkout serves through the real serve pass (serveOnce), so served.json and
// serve-history.jsonl are written exactly as the loop writes them; the started "app" answers its commit.
export function servingFixture(root: string) {
  let app: Server | null = null;
  after(() => { app?.close(); app?.closeAllConnections(); });
  return async (commit: string) => {
    const result = await serveOnce(serveRecordPath(root), {
      fetch: async () => commit,
      declaration: async () => ({ id: 'app', kind: 'node', directory: '.', build: null, start: 'node serve.js' }) as unknown as ServeDeclaration,
      checkout: async () => {}, install: async () => {}, build: async () => {},
      restart: async (_declaration, port) => {
        if (app) { const closed = once(app, 'close'); app.close(); app.closeAllConnections(); await closed; }
        app = createServer((_request, response) => { response.end(commit); }).listen(port, '127.0.0.1');
        await once(app, 'listening');
        return { pid: null, started: null };
      },
    }, () => {});
    if (result !== 'served') throw new Error(`serving ${commit.slice(0, 12)} answered ${result}`);
  };
}
