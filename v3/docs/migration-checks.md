# Run legacy checks offline

Each source check and the Test Runner get separate network and mount namespaces, a read-only candidate at `/work`, and a fresh 512 MiB temporary filesystem at `/tmp`. Projects that need offline packages can set `MigrationSandbox` alongside `RehearsalChecks` or `MigrationChecks`.

```json
{
  "MigrationSandbox": {
    "Dependencies": "/private/mainworks/deps.tgz",
    "SHA256": "<64 lowercase hex digits from sha256sum>",
    "ScratchRoot": "/private/mainworks/scratch",
    "TempMiB": 2048
  }
}
```

The operator prepares a dependency bundle from the approved lockfile. Include only files the candidate is allowed to read. Exclude credentials, private caches and host configuration. For a Node project, build the bundle in a clean directory containing the approved package manifests and an available offline npm cache.

```sh
npm ci --offline --ignore-scripts --no-audit --no-fund
sha256sum package-lock.json > lock.sha256
tar -czf deps.tgz node_modules lock.sha256
sha256sum deps.tgz
```

Before running checks, the runner copies the bundle into the private job directory and verifies its SHA256. Missing or changed bytes stop the job before any check runs. Every check gets that same copy mounted read-only at `/dependencies`. A project that needs only more temporary space may omit both bundle fields. The upper limit is 8192 MiB per check. The bundle path, digest and size setting are part of the project policy hash.

Some installer tests require a checkout on disk. Set the optional `ScratchRoot` to an existing private directory on a dedicated filesystem with a disk quota. The runner mounts a new empty subdirectory at `/scratch` and removes it after each check. The size setting above limits only `/tmp`. When the bundle is present, the runner provides a local user entry for embedded PostgreSQL without sharing the host account list.

For a check that writes build output, start its command with the following setup. Run it again in each separate check.

```sh
mkdir /scratch/repo
cp -a /work/. /scratch/repo/
cd /scratch/repo
tar -xzf /dependencies
sha256sum -c lock.sha256 || exit 75
npm run typecheck
```

The example covers type checking only. Preserve the original test suite, required scenarios and release checks separately. Run the complete policy in rehearsal before handoff. Update the bundle and policy together whenever dependencies change.
