import { Store } from '../../src/store.js';
import { Engine } from '../../src/engine.js';
import { server } from '../../src/server.js';
import { gitRunnerFor } from '../../src/merge-writer/local-observation.js';
import { listen } from './http-server.js';
import { checkedSubmissions } from './builder-check.js';

/**
 * GY-4901: an empty project's real control plane for e2e:release-stage-settings: argv is the database
 * URL, the directory whose dist/ holds the built dashboard, and the repository whose main the plane
 * reads. Credentials: the owner Alex (test-human-operator) and the loop's coordinator (test-coordinator).
 */
const [database, site, repository] = process.argv.slice(2) as [string, string, string];
const store = new Store(database);
const engine = new Engine(store, 120, 'owner/project');
checkedSubmissions(engine);
engine.gitRunner = gitRunnerFor(repository);
const http = server(engine, [
  { id: 'operator', role: 'admin', sessionKind: 'human', displayName: 'Alex', token: 'test-human-operator' },
  { id: 'control-plane', role: 'coordinator', token: 'test-coordinator' },
]);
process.chdir(site);
const { url, close } = await listen(http, 0);
process.on('message', () => { void close().then(() => store.close()).finally(() => process.exit(0)); });
process.send!({ url });
