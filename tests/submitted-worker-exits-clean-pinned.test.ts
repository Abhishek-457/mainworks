import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { runTests } from './helpers/run-tests.js';

// The submission is committed before its response reaches the worker. A renewal can
// observe that commit and stop the worker before it writes its local marker.
// Hold only that response: the real submit, renew, stop and refusal paths still run.
const seam = `
import { ServerResponse } from 'node:http';
const end = ServerResponse.prototype.end;
ServerResponse.prototype.end = function (...args) {
  if (this.req?.url?.endsWith('/submit') && this.statusCode === 200) {
    console.log('GY-4826: held committed submit response');
    return this;
  }
  return end.apply(this, args);
};
`;

test('unit:submitted-worker-exits-clean-pinned — submission survives the supervisor stopping the worker before its submit response arrives', async () => {
  const preload = join(await temporaryDirectory('submitted-worker-pinned'), 'preload.mjs');
  await writeFile(preload, seam);
  const result = await runTests({
    args: ['tests/submitted-worker-exits-clean.test.ts'],
    stdio: 'pipe',
    environment: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(preload).href}`.trim() },
  });
  assert.match(result.stdout, /GY-4826: held committed submit response/, 'the response seam must exercise a real committed submission');
  assert.equal(result.code, 0, `${result.stderr}\n${result.stdout}`);
});

// GY-4836: watch must start up and reach its first heartbeat before the 3s lease expires.
// Inject a late watch startup by delaying watch's pre-heartbeat GET /api/status past the 3s TTL.
const lateStartupSeam = `
import { ServerResponse } from 'node:http';
const end = ServerResponse.prototype.end;
ServerResponse.prototype.end = function (...args) {
  const auth = String(this.req?.headers?.authorization ?? '');
  if (this.req?.method === 'GET' && this.req?.url === '/api/status' && auth.startsWith('Bearer worker-token-') && this.statusCode === 200) {
    console.log('GY-4836: delayed watch startup past lease TTL');
    setTimeout(() => end.apply(this, args), 3500);
    return this;
  }
  return end.apply(this, args);
};
`;

test('unit:submitted-worker-exits-clean-pinned — late watch startup past the 3s lease TTL still hands off cleanly without lease expiry', { timeout: 60_000 }, async () => {
  const preload = join(await temporaryDirectory('submitted-worker-late-startup'), 'preload.mjs');
  await writeFile(preload, lateStartupSeam);
  const result = await runTests({
    args: ['tests/submitted-worker-exits-clean.test.ts'],
    stdio: 'pipe',
    environment: { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(preload).href}`.trim() },
  });
  assert.match(result.stdout, /GY-4836: delayed watch startup past lease TTL/, 'the startup seam must delay watch before its first heartbeat');
  assert.equal(result.code, 0, `${result.stderr}\n${result.stdout}`);
});
