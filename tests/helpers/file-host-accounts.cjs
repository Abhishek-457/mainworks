// GY-5004: accounts that name no home read their runtime's one default login home, and host-level
// account records are keyed by login home, so two test files with such accounts would share one
// record under the suite's host-accounts directory. Each test file process keeps its own; a process
// it starts inherits that directory, as the real host's sessions share theirs.
// GY-5130: a merge trial runs every shard in its own container, so pids start over in each while the
// one run directory — the suite's host-accounts tree inside it — is mounted in all of them: named by
// the pid alone, a file's directory was whichever other shard's file carried that pid. The random
// suffix keeps a file's directory its own.
if (process.env.NODE_TEST_CONTEXT && process.env.MAINWORKS_HOST_ACCOUNTS && !process.env.MAINWORKS_HOST_ACCOUNTS_FILE) {
  process.env.MAINWORKS_HOST_ACCOUNTS_FILE = String(process.pid);
  process.env.MAINWORKS_HOST_ACCOUNTS = require('node:path').join(process.env.MAINWORKS_HOST_ACCOUNTS, `file-${process.pid}-${require('node:crypto').randomUUID().slice(0, 8)}`);
}
