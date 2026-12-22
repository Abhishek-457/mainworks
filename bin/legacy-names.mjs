/** The sole module that spells the former product name: installations created under it keep working through it (GY-5025). */
export const legacyName = 'graphyard';
export const legacyPrefix = 'GRAPHYARD';
/** Read an existing install's setting without changing the environment inherited by its children. */
export function installedSetting(name, env) {
    const bare = name.replace(/^(?:GRAPHYARD|MAINWORKS)_/, '');
    return env[`MAINWORKS_${bare}`] ?? env[`GRAPHYARD_${bare}`];
}
/** The original unit prefix remains valid while a running install reuses its units. */
export const installedMasterUnit = new RegExp(`^(?:${legacyName}|mainworks)-master[A-Za-z0-9@._-]*\\.service$`);
export const installedUnitPrefix = new RegExp(`^(${legacyName}|mainworks)-master`);
export const oldLoopUnit = `${legacyName}-master.service`;
export const oldExecutorUnit = `${legacyName}-executor@.service`;
export const oldTrialImage = `${legacyName}-trial:local`;
/** Existing PostgreSQL identities belong to the data, not to the release being installed. */
export function installedDatabaseIdentity(url) {
    if (url) {
        const parsed = new URL(url);
        if (parsed.username === legacyName && parsed.pathname === `/${legacyName}`)
            return { user: legacyName, database: legacyName };
    }
    return { user: 'mainworks', database: 'mainworks' };
}
/** A cluster initialised before the rename (an upgraded local install, a review snapshot) holds only the old role and database. */
export const legacyDatabaseIdentity = { user: legacyName, database: legacyName };
/** Keep an existing Compose project's volume and database together on its first renamed deployment. */
export function installedComposeNames(text, installId) {
    const old = new RegExp(`^name:\\s*${legacyName}-`, 'm').test(text);
    const prefix = old ? legacyName : 'mainworks';
    return { project: `${prefix}-${installId}`, volume: `${prefix}-data`, user: prefix, database: prefix };
}
export const oldRepositoryConfigName = `${legacyName}.json`;

/** The pinned upgrader invokes its old path after npm ci. Only that in-flight
 * upgrade gets a temporary entry, which immediately runs the current command. */
export async function prepareForwardHandover(root) {
    const { existsSync } = await import('node:fs');
    const { mkdir, readFile, writeFile } = await import('node:fs/promises');
    const { join, resolve, dirname } = await import('node:path');
    const { execFileSync } = await import('node:child_process');
    root = resolve(root);
    if (![legacyName, 'mainworks'].some(name => root.includes(`/.${name}/cli-releases/`)) && !existsSync(join(root, `.${legacyName}`, 'upgrade.json'))) return false;
    const name = `bin/${legacyName}.mjs`;
    await writeFile(join(root, name), "#!/usr/bin/env node\nimport './mainworks.mjs';\n", { mode: 0o755 });
    const exclude = execFileSync('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'], { encoding: 'utf8' }).trim();
    await mkdir(dirname(exclude), { recursive: true });
    const before = await readFile(exclude, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
    if (!before.split('\n').includes(`/${name}`)) await writeFile(exclude, `${before}${before.endsWith('\n') || !before ? '' : '\n'}/${name}\n`);
    return true;
}

/** Carry a signed-in browser and its preferences across the rename once. */
export function migrateBrowserStorage(storage) {
    for (const key of Object.keys(storage)) {
        if (!key.startsWith(`${legacyName}-`) && !key.startsWith(`${legacyName}.`)) continue;
        const current = `mainworks${key.slice(legacyName.length)}`;
        if (storage.getItem(current) === null) storage.setItem(current, storage.getItem(key));
        storage.removeItem(key);
    }
}

/** Run under the existing schema migration transaction and advisory lock. The view
 * lets an older release see the newer generation and refuse an unsafe rollback. */
export const migrateSchemaNamesSql = `DO $$ BEGIN
  IF to_regclass('mainworks_schema') IS NULL AND to_regclass('${legacyName}_schema') IS NOT NULL THEN
    ALTER TABLE ${legacyName}_schema RENAME TO mainworks_schema;
    ALTER TABLE mainworks_schema RENAME COLUMN ${legacyName}_version TO mainworks_version;
    CREATE VIEW ${legacyName}_schema AS SELECT version, applied_at, mainworks_version AS ${legacyName}_version FROM mainworks_schema;
  END IF;
END $$;`;
export async function readPreviousSchema(db) {
    const found = (await db.query(`SELECT to_regclass('${legacyName}_schema') AS oid`)).rows[0].oid;
    if (!found) return null;
    return (await db.query(`SELECT COALESCE(MAX(version),0) AS version, (SELECT ${legacyName}_version FROM ${legacyName}_schema ORDER BY version DESC LIMIT 1) AS release, obj_description(to_regclass('${legacyName}_schema'),'pg_class') AS digest FROM ${legacyName}_schema`)).rows[0];
}

/** Backups stay readable by the releases before the rename, which a rollback restores with. */
export const backupFormat = `${legacyName}-backup-v1`;
export const backupVersionField = `${legacyName}Version`;
