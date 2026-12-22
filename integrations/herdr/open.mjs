import { spawnSync } from 'node:child_process';
import { readBinding } from './config.mjs';
const binding = await readBinding();
// Only the known panes open: the work ledger, or the private Lead conversation.
const entrypoint = process.argv[2] === 'lead' ? 'lead' : 'ledger';
const result = spawnSync(process.env.HERDR_BIN_PATH || 'herdr', ['plugin', 'pane', 'open', '--plugin', 'mainworks', '--entrypoint', entrypoint, '--placement', 'tab', '--focus', ...(binding.workspace ? ['--workspace', binding.workspace] : [])], { stdio: 'inherit' });
process.exit(result.status ?? 1);
