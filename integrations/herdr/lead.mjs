import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readBinding } from './config.mjs';

// The private Lead conversation runs in this pane through the terminal
// fallback, mw lead. Coordinator settings come from a private MW_ env file,
// never from config.json, so the database password stays out of it.
const binding = await readBinding();
const env = { ...process.env };
if (binding.mwEnvFile) {
  for (const line of readFileSync(binding.mwEnvFile, 'utf8').split('\n')) {
    const match = /^\s*(MW_[A-Z0-9_]+)=(.*)$/.exec(line);
    if (match) env[match[1]] = match[2].replace(/^'(.*)'$|^"(.*)"$/, '$1$2');
  }
}
const mw = binding.mwPath || process.env.MW_CLI || 'mw';
console.log('Mainworks Lead. Plain text asks a question, /goal hands over work, /quit closes and keeps the conversation.');
const result = spawnSync(mw, ['lead'], { stdio: 'inherit', env });
if (result.error) console.error(`Could not start ${mw} lead (${result.error.code}). Set mwPath in the Herdr plugin config.json, or run mw lead in a terminal on the Coordinator.`);
process.exit(result.status ?? 1);
