import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

// GY-5063: each handoff case in tests/headless-claude-usage-limit.test.ts closed dispatch's startup observation on the
// helper's 5 s clock. On a slow trial host the spent account's limit exit came after it, so dispatch listed the limit run
// as live and returned on the spent runtime ('opencode' for 'codex'), or before the run had even started (ENOENT on its
// starts file). A handoff ends its window on the run instead (startupOn, GY-4825): the spent account's run by exiting,
// however slow the host, and only the successor's by its started file. A spent account named in a startupOn would end
// its own window on starting, before its limit exit, and bring the fault back.
test('unit:e2e-headless-claude-usage-limit-pinned — every usage-limit handoff dispatch ends its startup window on the run, never on a clock', async () => {
  const source = await readFile(new URL('./headless-claude-usage-limit.test.ts', import.meta.url), 'utf8');
  const dispatches = [...source.matchAll(/\.dispatch\((.+)\);/g)];
  assert.ok(dispatches.length >= 3, 'the file holds its handoff dispatches');
  for (const [, args] of dispatches) {
    assert.match(args!, /^work, startupOn\(/, `dispatch ends its startup window on the run, not on a clock: dispatch(${args})`);
    const [, successor] = args!.match(/^work, startupOn\(account => account === '([\w-]+)' \? join\((?:\w+\.)?homes\.get\('\1'\)!, 'started\.json'\) : null\)$/) ?? [];
    assert.ok(successor, `only the successor's started file ends the window, so the spent account's run ends it by exiting: dispatch(${args})`);
    assert.ok(source.includes(`{ name: '${successor}', kind: 'codex', wait: true }`), `${successor} is the account that stays live after the handoff`);
    assert.ok(!/spent/.test(successor), 'a spent account is never the account whose start ends the window');
  }
  assert.doesNotMatch(source, /\.dispatch\(\s*\w+\s*,\s*\d/, 'no handoff dispatch passes a clock as its startup window');
});
