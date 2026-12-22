// A disposable master loop for the watchdog tests: the real `runDaemon`, reporting the supervisor
// beats a loop under systemd sends (`ready`, then a keep-alive per cycle), and either hanging its
// first snapshot or failing every snapshot with a read timeout through the production retry.
//
// Usage: master-watchdog-child.ts hang|fail   (WATCHDOG_USEC names the watchdog window, as systemd sets it)
import { runDaemon } from '../../src/daemon/run.js';
import { retriedSnapshot } from '../../src/daemon/effects.js';
import { loopConfig, loopEffects, loopState } from '../helpers/loop-fixture.js';

const mode = process.argv[2] === 'hang' ? 'hang' : 'fail';
const config = loopConfig({ hostId: 'watchdog-child' });
const state = loopState(config);
const hung = new Promise<never>(() => {});
const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
const send = (message: object) => new Promise<void>((resolve, reject) => (process.send ? process.send(message, error => (error ? reject(error) : resolve())) : resolve()));

// Production keeps handles that outlive a hung snapshot (timers, sockets, signals). Hold this
// process open the same way so a never-settling read is a hung process, not an unresolved await.
const keepAlive = setInterval(() => {}, 1_000);
const result = await runDaemon(config, state, loopEffects({
  snapshot: mode === 'hang' ? () => hung : retriedSnapshot(() => Promise.reject(timeout)),
  notify: async beat => { await send({ beat, at: Date.now() }); },
}), {
  intervalMs: 100,
  identity: { pid: process.pid, host: 'watchdog-child' },
  environment: { NOTIFY_SOCKET: '/run/systemd/notify', WATCHDOG_USEC: process.env.WATCHDOG_USEC ?? '400000' },
  signals: ['SIGTERM'],
  log: line => { void send({ log: line }); },
});
clearInterval(keepAlive);
await send({ done: result.stopped ? 'stopped' : 'completed' });
