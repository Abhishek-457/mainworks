import { mkdir, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { cpuCelsius, heatReading, heatWindowMs, trialHotCelsius } from '../../src/merge-writer/trial-load.js';
import { temporaryDirectory } from './temp-dirs.js';

export type HwmonTemp = number | { celsius?: number; label?: string; crit?: number; max?: number };
export interface HwmonSensor { name: string; temps?: readonly HwmonTemp[] }

/**
 * Write a fake /sys/class/hwmon tree (hwmon0, hwmon1, ...) under `root` (or a new temporary
 * directory when `root` is a label) and return its path.
 */
export async function hwmonFixture(root: string, sensors: readonly HwmonSensor[]): Promise<string> {
  const dir = isAbsolute(root) ? root : await temporaryDirectory(root);
  for (const [index, sensor] of sensors.entries()) {
    const sub = join(dir, `hwmon${index}`);
    await rm(sub, { recursive: true, force: true });
    await mkdir(sub, { recursive: true });
    await writeFile(join(sub, 'name'), `${sensor.name}\n`);
    for (const [slot, raw] of (sensor.temps ?? []).entries()) {
      const temp = typeof raw === 'number' ? { celsius: raw } : raw, prefix = join(sub, `temp${slot + 1}`);
      if (temp.label) await writeFile(`${prefix}_label`, `${temp.label}\n`);
      if (temp.celsius !== undefined) await writeFile(`${prefix}_input`, `${temp.celsius * 1000}\n`);
      if (temp.crit !== undefined) await writeFile(`${prefix}_crit`, `${temp.crit * 1000}\n`);
      if (temp.max !== undefined) await writeFile(`${prefix}_max`, `${temp.max * 1000}\n`);
    }
  }
  return dir;
}

/**
 * GY-3610: the wait before each new test file of a coordinator run — while the CPU package reads at
 * or over the trial launcher's heat limit (its own rule: the mean over the window once it holds four
 * samples, else the latest), no new file starts; it resumes once the reading drops. No sensor: no wait.
 */
export function heatGate(read: () => Promise<number | null> = () => cpuCelsius(), options: { pollMs?: number; onHold?: (celsius: number) => void } = {}) {
  const samples: [number, number][] = [];
  // One line per hold, however many lanes wait on it.
  let told = false;
  return async () => {
    for (;;) {
      const at = Date.now(), sample = await read();
      if (sample === null) return;
      while (samples.length && at - samples[0]![0] >= heatWindowMs) samples.shift();
      samples.push([at, sample]);
      const heat = heatReading(samples)!;
      if (heat.celsius < trialHotCelsius) { told = false; return; }
      if (!told) { told = true; options.onHold?.(heat.celsius); }
      await new Promise(done => setTimeout(done, options.pollMs ?? 5_000));
    }
  };
}
