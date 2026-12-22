// Installed AccountProbe wrapper supplies the policy path. Only V3 registry fields go to stdout.
import { readFileSync } from 'node:fs';
import { localRegistry } from '../src/v3-account-probe.js';

try {
  console.log(JSON.stringify(await localRegistry(JSON.parse(readFileSync(process.argv[2], 'utf8')))));
} catch {
  console.error('Cannot read local account policy or health');
  process.exitCode = 75;
}
