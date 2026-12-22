import type { HostShareProbe } from './hosts.js';

export interface HostReading { name: string; cores: number; busy: number; steal: number; celsius: number | null; limit: number; sensor?: string; hotCelsiusOverride?: number; away: boolean; reason?: string; compose?: boolean; sandbox?: boolean; verbs?: readonly string[]; /** GY-4812: the digest the host's helper printed; a host on another one takes this release's before its first shard. */ shim?: string | null; share?: HostShareProbe | null }
export interface PlacedHost<R> { name: string; room: number; reading: HostReading; remote?: R }
export interface ShardPlacement { ran: string[]; queuedWhileIdle: number; dropped: string[] }

/** `notHost` (GY-5833): `transport`, its SSH connection dropped or never opened on the way there, which says nothing about whether the host can run a Builder session. */
export class HostDroppedError extends Error { constructor(readonly host: string, readonly reason: string, readonly notHost: 'transport' | null = null) { super(`host ${host} dropped a shard: ${reason}`); this.name = 'HostDroppedError'; } }
/** GY-5860: a Builder check's build machine went away while it waited to take it back: the check ends, retryable, and nothing of it falls back to this machine. */
export class HostGoneError extends Error { constructor(readonly host: string) { super(`${host} went away while this check waited to take it back: run check trial again`); this.name = 'HostGoneError'; } }
export class HostBusyError extends Error { constructor(readonly host: string) { super(`host ${host} is at its heavy-job share`); this.name = 'HostBusyError'; } }

export const realFreeCores = (reading: HostReading) => Math.max(0, reading.cores - reading.busy - reading.steal * reading.cores);
export const underHeatLimit = (reading: HostReading) => !reading.away && (reading.celsius === null || reading.celsius < reading.limit);
export const underLoadLimit = (reading: HostReading) => !reading.away && reading.busy <= reading.cores;
/** GY-4512: the one host-selection test (cool enough and not overloaded) and the reason a host fails it. */
export const readyHost = (reading: HostReading) => underHeatLimit(reading) && underLoadLimit(reading);

/** GY-4315 / GY-4574: load-generating test files (at most one per machine, never alongside a browser shard) and browser-launching test files (capped per machine). */
export const loadTestFiles: readonly string[] = [
  'tests/browser-burst-cause-pinned.test.ts', 'tests/db-speed-tests-assert-plans.test.ts', 'tests/events-retention-bounded.test.ts',
  'tests/human-decisions-pinned.test.ts', 'tests/image-lock-step-under-load.test.ts', 'tests/locked-read-holds-under-db-load.test.ts', 'tests/master-page-ux-flakes-pinned.test.ts',
  'tests/master-page-ux-load-bounded.test.ts', 'tests/master-page-ux-pane-change-under-load.test.ts', 'tests/master-page-ux-stable.test.ts', 'tests/pane-change-injected-delays.test.ts',
  'tests/reconcile-contention.test.ts', 'tests/session-fair-share-live.test.ts',
];
const loadTestFileSet = new Set(loadTestFiles), browserTestPattern = /\bchromium\.launch\b|\bbrowser:\s*true\b|@playwright\/test\/cli|master-page-ux-(?:stable|pane-change-under-load)\.test\.ts/;
export const isLoadTestFile = (file: string) => loadTestFileSet.has(file), maxBrowserShardsPerHost = 2, isBrowserTestFile = (file: string, text: string) => /^browser-tests\/.*\.spec\.[cm]?[jt]sx?$/i.test(file) || browserTestPattern.test(text);

const sleepMs = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** Place `count` shards across `hosts` (local first) heaviest `weights` first, on cool remote hosts with most free CPU; local runs only `pinned` shards while a remote host is ready, unless `shareLead` lets it take overflow. Isolates `load` and `browser` shards. */
export async function runShardsOnHosts<R>(input: { count: number; hosts: readonly PlacedHost<R>[]; breadth: number; run: (host: PlacedHost<R>, index: number) => Promise<void>; stopped?: () => boolean; pinned?: readonly boolean[]; load?: readonly boolean[]; browser?: readonly boolean[]; maxBrowserPerHost?: number; weights?: readonly number[]; shareLead?: boolean }): Promise<ShardPlacement> {
  const local = input.hosts[0], queue = Array.from({ length: input.count }, (_, index) => index).sort((a, b) => (input.weights?.[b] ?? 0) - (input.weights?.[a] ?? 0)), ran: string[] = [], dropped = new Set<string>(), busy = new Set<string>();
  const browserCap = Math.max(1, input.maxBrowserPerHost ?? maxBrowserShardsPerHost), slots = new Map(input.hosts.map(host => [host.name, { run: 0, load: 0, browser: 0 }])), inFlight = new Set<Promise<void>>();
  let queuedWhileIdle = 0, failure: { error: unknown } | null = null;
  const usable = (host: PlacedHost<R>) => host === local || !dropped.has(host.name) && !busy.has(host.name) && readyHost(host.reading);
  // A shared-slot refusal is temporary capacity pressure, not a reason to spill onto the lead.
  const remoteReady = () => !input.shareLead && input.hosts.some(host => host !== local && host.room > 0 && !dropped.has(host.name) && readyHost(host.reading));
  const left = (host: PlacedHost<R>) => realFreeCores(host.reading) - slots.get(host.name)!.run * input.breadth;
  const pick = (index: number) => {
    const isLoad = Boolean(input.load?.[index]), isBrowser = !isLoad && Boolean(input.browser?.[index]), lead = input.pinned?.[index] || !remoteReady(), open = input.hosts.filter(host => { const slot = slots.get(host.name)!; return usable(host) && (host === local ? lead : !input.pinned?.[index]) && slot.run < host.room && (!isLoad || !slot.load && !slot.browser) && (!isBrowser || !slot.load && slot.browser < browserCap); }), others = open.filter(host => host !== local);
    return (others.length ? others : open).reduce<PlacedHost<R> | undefined>((best, host) => !best || left(host) > left(best) ? host : best, undefined);
  };
  const start = (host: PlacedHost<R>, index: number) => {
    const isLoad = Boolean(input.load?.[index]), isBrowser = !isLoad && Boolean(input.browser?.[index]), slot = slots.get(host.name)!;
    slot.run++; if (isLoad) slot.load++; if (isBrowser) slot.browser++;
    const flight: Promise<void> = input.run(host, index).then(() => { ran[index] = host.name; busy.clear(); }, error => {
      if (error instanceof HostBusyError && host !== local) { busy.add(host.name); queue.unshift(index); }
      else if (error instanceof HostDroppedError && host !== local) { dropped.add(host.name); busy.clear(); queue.unshift(index); }
      else failure ??= { error };
    }).finally(() => { slot.run--; if (isLoad) slot.load--; if (isBrowser) slot.browser--; inFlight.delete(flight); });
    inFlight.add(flight);
  };
  while (queue.length || inFlight.size) {
    if (queue.length && !failure && !input.stopped?.()) {
      let host: PlacedHost<R> | undefined;
      const pos = queue.findIndex(index => Boolean(host = pick(index)));
      if (pos >= 0) { start(host!, queue.splice(pos, 1)[0]!); continue; }
      if (queue.some(index => !input.pinned?.[index]) && input.hosts.some(other => usable(other) && slots.get(other.name)!.run === 0 && (other !== local || !remoteReady()))) queuedWhileIdle++;
    }
    if (inFlight.size) await Promise.race(inFlight);
    else if (!busy.size || failure || input.stopped?.()) break;
    else { busy.clear(); await sleepMs(250); }
  }
  if (failure) throw (failure as { error: unknown }).error;
  return { ran: ran.filter(Boolean), queuedWhileIdle, dropped: [...dropped] };
}
