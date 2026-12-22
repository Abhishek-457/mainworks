import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { headlessWorkers } from './helpers/headless-workers.js';

// Real database, claim, dispatch, runtime processes, preserved work and submission.
test('integration:expired-login-fails-over — a builder whose login expired hands its real work to a second account within one dispatch', { timeout: 120_000 }, async () => {
  const workers = await headlessWorkers('expired-builder');
  try {
    await workers.configure([
      { name: 'expired', kind: 'claude', failure: 'Login expired · Please run /login', smokePass: true },
      { name: 'next', kind: 'muse', wait: true },
    ]);
    const work = await workers.readyItem('GY-9792');
    const launched = await workers.dispatch(work, 5000, { accounts: ['expired', 'next'] });
    assert.equal(await readFile(join(workers.homes.get('expired')!, 'starts'), 'utf8'), '1');
    assert.ok(await workers.started('next'));
    assert.equal(launched.epoch, 2);
    const held = (await workers.registry.snapshot(workers.hostId)).accounts.find(account => account.name === 'expired')!;
    assert.equal(held.loggedIn, false);
    assert.equal(held.eligible, false);
    const stored = await workers.stored(work.id);
    assert.equal(stored.capacity?.exhaustions?.find(entry => entry.epoch === 1)?.partialWork?.state, 'committed');
    await writeFile(join(workers.homes.get('next')!, 'release'), '');
    await workers.submitted(work.id, 2);
    const coordinator = { id: 'mainworks-master', role: 'coordinator' as const };
    await workers.registry.observe(coordinator, { host: workers.hostId, observations: [{ account: 'expired', quota: { loggedIn: true, state: 'available', since: new Date(Date.now() + 1).toISOString() } }] }, randomUUID());
    assert.equal((await workers.registry.snapshot(workers.hostId)).accounts.find(account => account.name === 'expired')!.loggedIn, true);
  } finally { await workers.stop(); }
});
