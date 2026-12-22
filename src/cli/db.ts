import { resolve } from 'node:path';
import { defineCommands } from './registry.js';

/**
 * Server-side maintenance over DATABASE_URL, never over the HTTP API: these commands run
 * where the database is reachable (the control-plane container or its host) and need no
 * Mainworks credential, so they never read the repository connection file. A backup is as
 * sensitive as the database itself.
 */
export const dbCommands = defineCommands([
  {
    name: 'db',
    readsConnection: () => false,
    help: [
      '  db migrate|status            Migrate or inspect the database named by DATABASE_URL (server host)',
      '  db backup FILE               Write a verified logical backup of the whole ledger, gzipped when FILE ends in .gz (server host)',
      '  db verify FILE               Check a backup\'s digest and schema generation without restoring',
      '  db restore FILE              Restore a backup into an empty, migrated database (server host)',
      '  db fence [--release]         Make the database read-only for every writer before a migration\'s backup',
    ],
    async run(context) {
      const { id, args, print } = context;
      const url = process.env.DATABASE_URL;
      if (!url) throw new Error('Set DATABASE_URL to the Mainworks database; db commands run on the control-plane host, not through the API');
      const [{ databaseFenced, fenceDatabase, ledgerCounts, restoreBackupFile, verifyBackupFile, writeBackupFile }, { Store }, { releaseInfo, schemaVersion }] = await Promise.all([
        import('../backup.js'), import('../store.js'), import('../release.js'),
      ]);
      const store = new Store(url);
      try {
        if (id === 'migrate') { await store.init(); return print({ migrated: true, schema: await store.schema(), release: releaseInfo() }); }
        if (id === 'status') return print({ schema: await store.schema(), expectedSchema: schemaVersion, release: releaseInfo(), counts: await ledgerCounts(store.pool) });
        if (id === 'backup' && args.length === 1) {
          const backup = await writeBackupFile(store.pool, resolve(args[0]));
          return print({ file: args[0], ...backup, note: 'Treat the file like the database: it holds private artifacts, evidence and credential hashes' });
        }
        if (id === 'verify' && args.length === 1) { const backup = await verifyBackupFile(resolve(args[0])); return print({ file: args[0], valid: true, takenAt: backup.takenAt, mainworksVersion: backup.mainworksVersion, schema: backup.schemaVersion, rows: backup.rows }); }
        if (id === 'restore' && args.length === 1) {
          const file = resolve(args[0]);
          await verifyBackupFile(file);
          await store.init();
          const result = await restoreBackupFile(store.pool, file);
          return print({ ...result, counts: await ledgerCounts(store.pool) });
        }
        if (id === 'fence' && (args.length === 0 || args.length === 1 && args[0] === '--release')) {
          const result = await fenceDatabase(store.pool, { release: args[0] === '--release' });
          // A fresh session proves the setting took: it is what every reconnecting writer gets.
          const check = new Store(url);
          try { return print({ ...result, readOnlyForNewSessions: await databaseFenced(check.pool) }); } finally { await check.close(); }
        }
        throw new Error('Use db migrate | db status | db backup FILE | db verify FILE | db restore FILE | db fence [--release]');
      } finally { await store.close(); }
    },
  },
]);
