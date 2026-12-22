import { legacyName } from '../../bin/legacy-names.mjs';
import { trialCpuMonitor, trialOverloadPrefix } from './trial-cpu.js';
// Concern: GY-3189 — what a trial container start waits for: one machine-wide count of running
// containers, the hottest CPU sensor and the disk floor. Merge trials, the batch gate and workers'
// verification runs share the launcher (trial-container.ts); trials also divide their CPU lanes.
import { readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { availableParallelism, homedir } from 'node:os';
import { join } from 'node:path';
import { stateDirectory } from '../install/layout.js';

/** The free space every volume Mainworks writes keeps, when master.json sets no `run.diskFloorGb`. */
export const defaultDiskFloorGb = 30;
export const diskFloorBytes = (config: { run: { diskFloorGb?: number } }) => (config.run.diskFloorGb ?? defaultDiskFloorGb) * 1e9;

/** One lane per allocated core (GY-3352); sharing keeps at least two lanes unless files or memory cap it. */
export const trialShardLanes = (cores: number) => Math.max(2, Math.floor(cores));
/** The trials that can each hold a serve and a session container at once: a smaller cap would leave them all waiting on each other. */
export const minimumTrialContainers = 6;
/** Scale the normal cap by CPU not stolen, leaving room for a serve/session pair. */
export const trialContainerCap = (cores = availableParallelism(), usable = cores) => Math.max(2, Math.floor(Math.max(minimumTrialContainers, Math.floor(cores / 2)) * usable / cores));
/** The hwmon sensor names that read a CPU, for the trial guard here and the loop's launch guard (GY-3373). */
export const cpuSensorNames = ['coretemp', 'k10temp', 'zenpower', 'cpu_thermal'];
/** GY-3376, GY-3416: a start waits while a CPU sensor reads the lower of this and 3C under its own critical (else max) temperature — a laptop at 95-98C against a 102C crit-3 was never held; this alone is the limit for a sensor that reports neither. */
export const trialHotCelsius = 85;
/** GY-4255: AMD Zen 4 desktop CPUs (k10temp Tctl) run up to 95 °C by design; others keep `trialHotCelsius` (85 °C). */
export const k10tempTctlHotCelsius = 92;
/** GY-3532: the heat rule compares the mean of the package samples over this window with the limit, once it holds `heatMinSamples`. */
export const heatWindowMs = 120_000;
const heatMinSamples = 4;
/** The [epoch ms, degrees] samples of the window as the heat rule reads them: the rounded mean with at least 4 samples, else the latest sample; null with none. */
export function heatReading(samples: readonly (readonly [number, number])[]): { latest: number; mean: number | null; celsius: number } | null {
  if (!samples.length) return null;
  const latest = samples[samples.length - 1]![1];
  const mean = samples.length >= heatMinSamples ? Math.round(samples.reduce((sum, [, value]) => sum + value, 0) / samples.length) : null;
  return { latest, mean, celsius: mean ?? latest };
}
/** The CPU package sensor under `hwmon` in whole degrees (the hottest core where no package sensor exists); null where none is readable. */
export async function cpuCelsius(hwmon = '/sys/class/hwmon'): Promise<number | null> {
  const read = (path: string) => readFile(path, 'utf8').then(text => text.trim(), () => '');
  const readings = (await Promise.all((await readdir(hwmon).catch(() => [] as string[])).map(async sensor => {
    if (!cpuSensorNames.includes(await read(join(hwmon, sensor, 'name')))) return [];
    const inputs = (await readdir(join(hwmon, sensor)).catch(() => [] as string[])).filter(name => name.startsWith('temp') && name.endsWith('_input'));
    return (await Promise.all(inputs.map(async name => ({ text: await read(join(hwmon, sensor, name)), label: await read(join(hwmon, sensor, name.replace('_input', '_label'))) }))))
      .filter(({ text }) => /^\d+$/.test(text)).map(({ text, label }) => ({ celsius: Math.floor(Number(text) / 1000), package: /^(Package id|Tctl|Tdie)/.test(label) }));
  }))).flat();
  const packages = readings.filter(reading => reading.package), chosen = packages.length ? packages : readings;
  return chosen.length ? Math.max(...chosen.map(reading => reading.celsius)) : null;
}

/** The merge trial's per-file bound (`--file-timeout`): a test file still running after it fails. */
export const trialFileTimeoutMs = 300_000;
/** The batch gate's key in the trial, a proofless pseudo-item. */
export const gateTrialKey = 'batch-gate';
/** GY-3474: the owner a trial's container starts carry in their wait markers: the install and the commit it trials. */
export const trialStartOwner = (root: string, commit: string) => `${root} ${commit}`;
/** GY-4490: default trial containers' CPU weight (well below Docker's default 1024), so the control plane and database always get CPU first. */
export const trialCpuShares = 128;
/** GY-4929: e2e and browser trial containers' CPU weight: five shards' worth, so on a host of 8 cores or more an e2e container keeps at least 4 cores even at the host's container cap (8 cores cap at 6: 8 × 640 / (640 + 5 × 128) = 4); still below Docker's default 1024, so the control plane and database get CPU first. */
export const e2eCpuShares = 640;
/** GY-3444: the gate's containers' CPU weight (Docker's default is 1024), so under load its checks run ahead of merge trials and worker verification. */
export const gateCpuShares = 4096;
/** Who starts first once a start can go: the lower number. GY-3444: the batch gate's checks first, so a loaded host never starves the deploy path. */
export const trialStartOrder = { gate: 0, merge: 1, verification: 2 } as const;
/** GY-5810: the start class of a gate trial's container: only the release check holds the gate's half of the slots; a post-verify sweep queues with the merge trials. */
export const trialStartWho = (key: string | undefined, sweep: boolean | undefined): keyof typeof trialStartOrder => key === gateTrialKey && !sweep ? 'gate' : 'merge';

/**
 * GY-3332: how long a start waits on host pressure (heat, the disk floor) before it fails as a trial-host
 * fault, with no verdict on its head. A wait for a slot under the cap is capacity, not a fault (GY-3390):
 * every start waits its turn, bounded only by its own run's deadline (a worker verification's 55 minutes).
 */
export const trialPressureBoundSeconds = 10 * 60;

/** What the launcher reads to admit a container. `slots` is per machine, not per install: any install's containers load the same CPUs. */
export interface TrialLoad { slots: string; cap: number; order: number; /** GY-3444: Docker --cpu-shares, set for the gate alone; GY-4929: also for a trial's e2e containers (e2eTrialLoad here, run-e2e in the host helper). */ cpuShares?: number; /** GY-3444: the gate's cap while the CPU is hot: it starts within it instead of waiting on heat. */ hotCap?: number; /** GY-3474: whose start this is — the install root and commit — written into its wait marker, so the gate counts its own check's wait alone. */ owner?: string; /** GY-5810: the name a waiting start shows for this holder (a release check, a sweep, a merge trial): the real holder of the slot it waits for. */ holder?: string; /** GY-5810: a post-verify sweep's start: it never takes the release check's half of the slots, so a release check always finds one free. */ sweep?: boolean; hotCelsius: number; /** GY-4255: explicit per-host heat limit override from the host list; overrides the per-CPU limit. */ hotCelsiusOverride?: number; floorBytes: number; hwmon: string; /** GY-4348: /proc/meminfo path override for tests. */ meminfo?: string; /** GY-4348: /proc/pressure/memory path override for tests. */ memoryPressure?: string; pressureBoundSeconds: number; /** Retry interval in seconds while waiting; defaults to 0.2 (GY-4333: a start waiting on the cap began up to 1 s after a slot freed). */ pollSeconds?: number }

/** The load of one start for `root`'s install; `run.diskFloorGb` is the one setting it reads. */
const hostCpu = trialCpuMonitor();
export async function trialLoad(root: string, who: keyof typeof trialStartOrder, usable = hostCpu.cores(), cores = availableParallelism()): Promise<TrialLoad> {
  const run = await readFile(join(stateDirectory(root), 'master.json'), 'utf8').then(text => JSON.parse(text).run ?? {}, () => ({}));
  return { slots: trialSlots(), cap: trialContainerCap(cores, usable), order: trialStartOrder[who], cpuShares: who === 'gate' ? gateCpuShares : trialCpuShares, ...(who === 'gate' ? { hotCap: Math.max(1, Math.floor(trialContainerCap(cores, usable) / 2)) } : {}), hotCelsius: trialHotCelsius, floorBytes: diskFloorBytes({ run }), hwmon: '/sys/class/hwmon',
    pressureBoundSeconds: trialPressureBoundSeconds };
}
/** GY-5810: the load of one trial's container starts — a merge trial's, a release check's or a post-verify sweep's — over the machine's own cap: every launcher on a host reads one cap, so a sweep's merge half is the half the release check finds free. A trial's share of the cores sizes its lanes and its deadline, never the cap: a release check reading half of a 24-core host saw six slots under sweeps holding six of their twelve. `machine` is this host's reading (all its cores less CPU steal); a test names its own. */
export async function trialStartLoad(root: string, trial: { key?: string; sweep?: boolean; mergeSha: string }, machine: { usable?: number; cores?: number } = {}): Promise<TrialLoad> {
  return { ...await trialLoad(root, trialStartWho(trial.key, trial.sweep), machine.usable, machine.cores), owner: trialStartOwner(root, trial.mergeSha),
    holder: `${trial.key === gateTrialKey ? (trial.sweep ? 'sweep' : 'release check') : 'merge trial'} ${trial.mergeSha.slice(0, 12)}`, ...(trial.sweep ? { sweep: true } : {}) };
}
const trialSlots = (home = homedir()) => join(home, '.gy', 'trial-slots');

const launcherLine = 'mainworks trial container: ', waitingLine = `${launcherLine}waiting`, startingLine = `${launcherLine}starting`;
/** GY-3744: a host helper prepared before the rename prints these words under the old name; both are the launcher's. */
const launcherWords = `(?:${legacyName}|mainworks) trial container: `, launcherPattern = new RegExp(`^${launcherWords}`);
/** GY-3535: the line a launcher prints when a heat wait ends, followed by its seconds. */
const heatLine = `${waitingLine}: a CPU sensor held this start `;
/** GY-3535: the seconds every container start in `output` waited for the CPU to cool, summed. */
export const heatWaitSeconds = (output: string) => [...output.matchAll(new RegExp(`${launcherWords}waiting: a CPU sensor held this start (\\d+)s`, 'g'))].reduce((sum, match) => sum + Number(match[1]), 0);
/** GY-3535, GY-3803: a step that failed or timed out after its containers waited over a minute on heat: the host's overload, so the same head is trialled again, never reworked; carries any failed test files so a batch gate reruns only them. */
export class TrialHeatError extends Error {
  constructor(readonly step: string, readonly seconds: number, readonly files: readonly string[] = []) {
    super(`${trialOverloadPrefix} trial slowed by heat: ${step} failed after its containers waited ${seconds}s for the CPU to cool`);
    this.name = 'TrialHeatError';
  }
}
/** The words a launcher that gave up waiting ends with: `Trial-host fault: …`, the trial's own host-fault prefix. */
export const trialFaultLine = `${launcherLine}Trial-host fault: `;
const faultLine = trialFaultLine;
/** The launcher's Python: `admit()` returns once a container may start, holding its slot in the fd it returns. */
export const trialAdmission = String.raw`
load = spec.get('load')
cpu_sensors = ${JSON.stringify(cpuSensorNames)}
def read(path):
    try:
        with open(path) as file:
            return file.read().strip()
    except OSError:
        return ''
def limit(path, sensor_name, label):
    # GY-4255: a per-host override applies directly; else k10temp Tctl uses 92C and others use hotCelsius (85C),
    # capped by 3C under the sensor's own critical (else max) temperature (GY-3416).
    override = load.get('hotCelsiusOverride')
    if override is not None:
        return int(override)
    base = max(load['hotCelsius'], ${k10tempTctlHotCelsius}) if sensor_name == 'k10temp' and label == 'Tctl' else load['hotCelsius']
    for kind in ('_crit', '_max'):
        value = read(path.replace('_input', kind))
        if value.isdigit() and int(value) > 0:
            return min(base, int(value) // 1000 - 3)
    return base
def hottest():
    # (reading, limit, sensor) of the first CPU sensor at or over its own limit, else None.
    for path in glob.glob(load['hwmon'] + '/*/temp*_input'):
        reading = read(path)
        sensor_name = read(os.path.dirname(path) + '/name')
        if reading.isdigit() and sensor_name in cpu_sensors:
            label = read(path.replace('_input', '_label'))
            lim = limit(path, sensor_name, label)
            if int(reading) // 1000 >= lim:
                sensor = (sensor_name + ' ' + label).strip()
                return int(reading) // 1000, lim, sensor
    return None
def free(path):
    try:
        return int(subprocess.check_output(['df', '--output=avail', '-B1', path], stderr=subprocess.DEVNULL).split()[-1])
    except (OSError, ValueError, IndexError, subprocess.CalledProcessError):
        return None
def gb(size):
    return '%.1f GB' % (size / 1e9)
def cap():
    # GY-3444: a hot CPU never holds the batch gate's start: it starts within half the cap instead.
    return load['hotCap'] if load.get('hotCap') and hottest() else load['cap']
def slot_parts(name):
    # GY-5810: a slot holds its start order first, then the holder's name.
    text = read(os.path.join(load['slots'], name))
    order, _, holder = text.partition(' ')
    return order, holder.strip()
def memory_pressure():
    psi = read(load.get('memoryPressure') or '/proc/pressure/memory')
    match = re.search(r'^some\b[^\n]*\bavg60=([0-9]+(?:\.[0-9]+)?)', psi, re.M)
    if match and float(match.group(1)) >= 50:
        return 'memory is ' + str(round(float(match.group(1)))) + '% busy'
    meminfo = read(load.get('meminfo') or '/proc/meminfo')
    total = re.search(r'^MemTotal:\s+(\d+)\s+kB', meminfo, re.M)
    avail = re.search(r'^MemAvailable:\s+(\d+)\s+kB', meminfo, re.M)
    if total and avail:
        total_b, avail_b = int(total.group(1)) * 1024, int(avail.group(1)) * 1024
        floor_b = min(max(total_b // 10, 2 << 30), total_b // 2)
        if avail_b < floor_b:
            return 'only ' + gb(avail_b) + ' memory free of ' + gb(floor_b) + ' kept free'
    return None
def pressure():
    hot = hottest()
    if hot and not load.get('hotCap'):
        return 'a CPU sensor reads ' + str(hot[0]) + 'C, at or over its ' + str(hot[1]) + 'C limit (' + hot[2] + ')', None
    for source, target, readonly in spec['mounts']:
        space = None if readonly else free(source)
        if space is not None and space < load['floorBytes']:
            return source + ' is under the disk floor: ' + gb(space) + ' free of the ' + gb(load['floorBytes']) + ' kept free', 'floor'
    mem = memory_pressure()
    if mem:
        return mem, 'memory'
    return None, None
def locked(name, flags):
    fd = os.open(os.path.join(load['slots'], name), os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, flags)
        return fd
    except BlockingIOError:
        os.close(fd)
        return None
def gate_cap(allowed):
    # GY-4166: while a release check runs, merge trials keep at least half of the trial slots.
    # A cap of 1 leaves the one slot to the gate; any cap >= 2 caps the gate at floor(cap / 2),
    # leaving ceil(cap / 2) >= half for merge trials without raising the total cap.
    return min(allowed, max(1, load['cap'] // 2))
def held_by(holders):
    # GY-5810: a wait names the real holders it waits for, never just the cap.
    names = [holder or 'an unnamed trial' for holder in holders]
    return ' (held by ' + '; '.join(names[:4]) + (', and ' + str(len(names) - 4) + ' more' if len(names) > 4 else '') + ')' if names else ''
def take_slot():
    # A lower cap must count containers already holding higher-numbered slots. Serialize
    # counting and claiming, so simultaneous starts cannot both spend the same free capacity.
    admission = locked('admission', fcntl.LOCK_EX)
    spare = None
    try:
        names = set(os.path.basename(path) for path in glob.glob(os.path.join(load['slots'], 'slot-*')))
        allowed = cap()
        names.update('slot-' + str(slot) for slot in range(allowed))
        occupied = 0
        gate_occupied = 0
        holders = []
        orders = []
        gate_holders = []
        for name in sorted(names):
            fd = locked(name, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if fd is None:
                occupied += 1
                order, holder = slot_parts(name)
                holders.append(holder)
                orders.append(order)
                if order == '0':
                    gate_occupied += 1
                    gate_holders.append(holder)
            elif spare is None:
                spare = fd
            else:
                os.close(fd)
        gate_limit = gate_cap(allowed)
        if load['order'] == 0 and gate_occupied >= gate_limit:
            if spare is not None:
                os.close(spare)
            why = 'the machine-wide cap of ' + str(allowed) + ' trial containers is reached' if gate_limit >= allowed else 'the gate half of the ' + str(allowed) + ' trial containers is reached'
            return None, why + held_by(gate_holders)
        for earlier in range(load['order']):
            # GY-4166: a waiting gate already at its half-cap cannot claim merge's half,
            # so merge trials start in their reserved half instead of waiting behind it.
            if earlier == 0 and load['order'] == 1 and gate_occupied >= gate_limit:
                continue
            probe = locked('waiting-' + str(earlier), fcntl.LOCK_EX | fcntl.LOCK_NB)
            if probe is None:
                if spare is not None:
                    os.close(spare)
                return None, 'an earlier start is waiting'
            os.close(probe)
        if load.get('sweep') and allowed >= 2 and occupied - gate_occupied >= allowed - gate_limit:
            # GY-5810: a sweep queues in the merge trials' half: the release check's half stays free for its next start.
            if spare is not None:
                os.close(spare)
            return None, 'the release check keeps ' + str(gate_limit) + ' of the ' + str(allowed) + ' trial containers' + held_by([holder for holder, order in zip(holders, orders) if order != '0'])
        if occupied < allowed and spare is not None:
            os.ftruncate(spare, 0)
            os.lseek(spare, 0, os.SEEK_SET)
            os.write(spare, (str(load['order']) + ' ' + (load.get('holder') or '')).encode())
            return spare, None
        if spare is not None:
            os.close(spare)
        return None, 'the machine-wide cap of ' + str(allowed) + ' trial containers is reached' + held_by(holders)
    finally:
        os.close(admission)

def admit():
    # The kernel drops a flock with its last holder, so a killed launcher leaves no slot and no place in the queue.
    os.makedirs(load['slots'], exist_ok=True)
    # A start waiting on the disk floor or memory pressure says so here, for master status; a killed launcher's note names a dead pid.
    note = os.path.join(load['slots'], 'floor-' + str(os.getpid()))
    mem_note = os.path.join(load['slots'], 'memory-' + str(os.getpid()))
    # GY-3444: any wait says so too, by start order, so the batch gate's bound leaves the wait out.
    waiting = os.path.join(load['slots'], 'wait-' + str(load['order']) + '-' + str(os.getpid()))
    queued = None
    said = None
    began = time.time()
    hot_since = None
    try:
        while True:
            why, kind = pressure()
            # GY-3535: a heat wait says how long it held the start when it ends and every 30s, so a trial killed mid-wait can still tell heat from the head.
            hot = why is not None and why.startswith('a CPU sensor')
            if hot and hot_since is None:
                hot_since = time.time()
            elif hot_since is not None and (not hot or time.time() - hot_since >= 30):
                print('${heatLine}' + str(int(time.time() - hot_since)) + 's', file=sys.stderr, flush=True)
                hot_since = time.time() if hot else None
            slot, slot_why = (None, None) if why else take_slot()
            if kind == 'floor' and why != said:
                with open(note, 'w') as file:
                    file.write(why)
            elif kind != 'floor' and os.path.exists(note):
                os.remove(note)
            if kind == 'memory' and why != said:
                with open(mem_note, 'w') as file:
                    file.write(why)
            elif kind != 'memory' and os.path.exists(mem_note):
                os.remove(mem_note)
            if slot is not None:
                if queued is not None:
                    os.close(queued)
                if said:
                    print('${startingLine}', file=sys.stderr, flush=True)
                return slot
            if why:
                # A start held by host pressure keeps no place in the queue: later-ordered starts go on without it.
                if queued is not None:
                    os.close(queued)
                    queued = None
                bound = load['pressureBoundSeconds']
            else:
                why = slot_why or 'the machine-wide cap of ' + str(cap()) + ' trial containers is reached'
                if queued is None:
                    queued = locked('waiting-' + str(load['order']), fcntl.LOCK_SH)
                # A slot wait is capacity, never a fault: it has no bound, and only pressure that follows it is timed.
                bound = None
                began = time.time()
            if why != said:
                if said is None:
                    with open(waiting, 'w') as file:
                        file.write(load.get('owner', ''))
                print('${waitingLine}: ' + why, file=sys.stderr, flush=True)
                said = why
            if bound is not None and time.time() - began >= bound:
                print('${faultLine}the trial container waited ' + str(int(time.time() - began)) + 's to start and gave up: ' + why, file=sys.stderr, flush=True)
                sys.exit(75)
            time.sleep(load.get('pollSeconds', 0.2))
    finally:
        for path in (note, mem_note, waiting):
            if os.path.exists(path):
                os.remove(path)
`;

/** The launcher's own lines from `chunks` of its stderr, each passed to `line` as it arrives (GY-3332): what a waiting start shows its caller. */
/** GY-5810: a container start's wait, naming the holders it waits for, becomes the trial's step; its start puts back the step it waited in. */
export const containerWaitSteps = (onStep: ((step: string) => void) | undefined, step: () => string) => launcherLines(line => {
  if (line.startsWith('waiting: ')) onStep?.(`waiting for a trial container: ${line.slice('waiting: '.length)}`);
  else if (line === 'starting') onStep?.(step());
});
export function launcherLines(line: (text: string) => void): (chunk: string) => void {
  let rest = '';
  return chunk => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop()!;
    for (const text of lines) { const words = launcherPattern.exec(text); if (words) line(text.slice(words[0].length)); }
  };
}
/** The trial-host fault a launcher or shim reported before starting the container, from its output; null when it never did. */
export const trialContainerFault = (output: string): string | null =>
  [...output.matchAll(new RegExp(`^${launcherWords}(Trial-host fault: [^\\n]*)`, 'gm'))].at(-1)?.[1] ?? null;

/** GY-4160: detect a launcher- or shim-reported missing-image / pull-denied container fault, naming the image in one line. */
export function missingImageFault(output: string): { image: string | null; reason: string } | null {
  const fault = trialContainerFault(output);
  if (!fault) return null;
  const match = /^Trial-host fault: (missing image ([^\s]+)(?: \(pull access denied\))?)$/.exec(fault);
  return match ? { image: match[2]!, reason: match[1]! } : null;
}
/** GY-3332, GY-4348: the pressure readings live launchers on this machine wait on now, one per start. */
function trialPressureNotes(prefix: 'floor' | 'memory', slots = trialSlots()): string[] {
  let names: string[];
  try { names = readdirSync(slots); } catch { return []; }
  const pattern = new RegExp(`^${prefix}-(\\d+)$`);
  return names.flatMap(name => {
    const pid = pattern.exec(name)?.[1];
    if (!pid) return [];
    try { process.kill(Number(pid), 0); return [readFileSync(join(slots, name), 'utf8')]; }
    catch { try { unlinkSync(join(slots, name)); } catch { /* another reader took it */ } return []; } // a killed launcher's note
  });
}

/** GY-3444: whether a live launcher on this machine waits to start a container of start order `who` now; GY-3474: with `owner`, only that owner's start. */
export function trialStartWaiting(who: keyof typeof trialStartOrder, slots = trialSlots(), owner?: string): boolean {
  let names: string[];
  try { names = readdirSync(slots); } catch { return false; }
  return names.some(name => {
    const pid = new RegExp(`^wait-${trialStartOrder[who]}-(\\d+)$`).exec(name)?.[1];
    if (!pid) return false;
    try { process.kill(Number(pid), 0); }
    catch { try { unlinkSync(join(slots, name)); } catch { /* another reader took it */ } return false; } // a killed launcher's note
    if (owner === undefined) return true;
    try { return readFileSync(join(slots, name), 'utf8') === owner; } catch { return false; }
  });
}

/** Whether a launcher's output says its container is still waiting to start: that time is no serve command's to answer in. */
export const trialContainerWaiting = (output: string) => output.lastIndexOf(waitingLine) > output.lastIndexOf(startingLine);
/** The one master status attention line while any trial start on this machine waits on the disk floor; none otherwise. */
export function trialFloorAttention(slots = trialSlots()) {
  const waits = trialPressureNotes('floor', slots);
  return waits.length ? [{ subject: 'trial disk floor', text: `${waits.length} trial start(s) wait on the disk floor: ${waits[0]}`,
    next: `Free space on that volume, or lower run.diskFloorGb in .mainworks/master.json; a start that waits ${trialPressureBoundSeconds / 60} minutes fails as a trial-host fault` }] : [];
}
/** GY-4348: the one master status attention line while any trial start on this machine waits on memory pressure; none otherwise. */
export function trialMemoryAttention(slots = trialSlots()) {
  const waits = trialPressureNotes('memory', slots);
  return waits.length ? [{ subject: 'trial memory pressure', text: `${waits.length} trial start${waits.length === 1 ? ' waits' : 's wait'}: ${waits[0]}`,
    next: `Wait for running trials to free memory; a start that waits ${trialPressureBoundSeconds / 60} minutes fails as a trial-host fault` }] : [];
}
