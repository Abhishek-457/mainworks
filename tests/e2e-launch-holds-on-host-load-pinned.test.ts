import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// GY-5721: the batch gate failed e2e:launch-holds-on-host-load at its last step with "[TimeoutError: The
// operation was aborted due to timeout]". The case read /api/status and /api/work-snapshot once each under three
// times the cores of nice 10 load and bounded each by its bare wall clock, with a 5 s abort. On the gate the host
// was already busy (the case's first two steps ran 10 to 17 times slower than on an idle host), so a read waited
// for the CPU. A trial that took each read with the load paused and running showed the load itself adding 2 s
// (2409 ms against 384 ms paused): its container has a hard CPU quota that availableParallelism() does not see, so 72 niced threads
// on all 24 host CPUs spent the quota and throttled the control plane with them. The load and the control plane
// now share as many CPUs as the quota grants, three threads to each, where nice decides who runs. A bare cgroup v2
// host's root cgroup has no cpu.max, so the quota is read from the process's own cgroup and a missing file means none.
// Each read is still bounded by one second of wall clock under the load.
const source = readFileSync(new URL('./launch-holds-on-host-load.test.ts', import.meta.url), 'utf8');

test('unit:e2e-launch-holds-on-host-load-pinned — under three times the cores of niced load on the CPUs the quota grants, each API read answers within one second of wall clock', () => {
  const start = source.indexOf('const admin = harness.token');
  assert.ok(start > 0, 'the case reads its control plane under the load');
  const bound = source.slice(start, source.indexOf('} finally {', start));
  assert.match(bound, /join\('\/sys\/fs\/cgroup', readFileSync\('\/proc\/self\/cgroup'.*'cpu\.max'\)/, "the cores are the CPUs the process's own cgroup quota grants");
  assert.match(bound, /existsSync\(cpuMax\) \? readFileSync\(cpuMax, 'utf8'\)\.trim\(\)\.split\(' '\) : \['max'\]/, 'a host whose cgroup has no cpu.max runs without a quota');
  assert.match(bound, /taskset', \['-a', '-p', '-c', shared, String\(process\.pid\)\]/, 'the control plane runs on those CPUs');
  assert.match(bound, /spawn\('taskset', \['-c', shared, 'ionice', '-c', '3', 'nice', '-n', '10'/, 'the niced load runs on the same CPUs');
  assert.match(bound, /const burners = cores \* 3/, 'the load stays three times the cores');
  assert.match(bound, /performance\.now\(\) - start/, 'a read is measured by the wall clock');
  assert.doesNotMatch(bound, /cpuUsage|SIGSTOP/, 'a read is not measured by its CPU or against a paused load');
  assert.match(bound, /assert\.ok\(statusMs < 1_000,/, '/api/status answers within a second under the load');
  assert.match(bound, /assert\.ok\(snapshotMs < 1_000,/, '/api/work-snapshot answers within a second under the load');
  const burn = Number(/burnMs = ([\d_]+)/.exec(bound)?.[1]?.replaceAll('_', ''));
  const abort = Number(/AbortSignal\.timeout\(([\d_]+)\)/.exec(bound)?.[1]?.replaceAll('_', ''));
  assert.ok(abort > 0 && abort * 2 < burn, `both reads abort inside the load's lifetime (abort ${abort} ms, load ${burn} ms)`);
  assert.match(bound, /child\.exitCode, null, 'the load still runs after the last read'/, 'the load still runs after the last read');
});
