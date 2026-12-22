# Run one test job on a local or remote Docker host

`mw-test` is an optional Test Runner command for a trusted Linux pilot. The Coordinator still owns the assignment and the result. Only this job can move to another host. Building, review, validation, merge and release use their existing commands.

## Set up a disposable trial

1. Build with `go build -o bin/mw-test ./cmd/mw-test`. Use the absolute executable path in the project's `TestRunner` field.
2. Preload the same Linux test image on every eligible Docker daemon. Pin the complete `repository@sha256:…` digest or the full local image ID `sha256:…`. The adapter never pulls images. Use an image without declared volumes, with dependencies already installed and with `/bin/sh`, `mkdir`, `tar`, `cat` and `timeout -s KILL` in PATH. Test as UID and GID 65534.
3. Use only machines approved to receive the repository contents. Verify SSH host keys and noninteractive access ahead of time. The Coordinator uses a temporary HOME and does not forward an SSH agent. Both the local host and ordinary SSH aliases such as `worker-east` use `docker`. The exact alias `worker-west` uses `sudo -n -u gy-compute -H docker -H unix:///run/user/1001/docker.sock`. Missing authorization makes that host unavailable.
4. Set the project time limit above the container deadline plus six seconds per placement probe and at least fifteen seconds for transport and cleanup. Finish outstanding work before editing project commands. Use a separate pilot project for comparison.

For a direct trial in a disposable checkout, set `IMAGE` to the pinned identifier and replace the executable path and test command as appropriate.

```sh
MW_REVISION="$(git rev-parse HEAD)" /absolute/path/bin/mw-test \
  -hosts worker-east,worker-west,local -image "$IMAGE" \
  -cpus 2 -memory 2g -scratch 1g -timeout 5m \
  -min-free-gib 10 -max-psi 20 -- 'node --test'
```

In the project command, write the pinned identifier literally and omit the `MW_REVISION` assignment. The Coordinator supplies the candidate commit. The argument after `--` is one trusted shell command.

## How placement works

The default host is `local`. The adapter probes the supplied list in order, recording available space on `/home` and Linux I/O pressure (`some avg10`, the percentage of time at least one task waited for I/O over the last ten seconds). By default it skips hosts below 10 GiB free or above 20% pressure. Unreachable machines, missing readings, missing images and images declaring volumes are also skipped. The first passing host receives the job. Free space on `/home` is a proxy and may differ from Docker's backing filesystem. This check makes no reservations across projects.

The adapter verifies that HEAD matches the full candidate ID. It pipes `git archive` of that ID into the container over standard input. Uncommitted files, Git metadata, credentials from the Coordinator environment and host mounts are excluded. Git archive honors `export-ignore` and `export-subst` and does not expand submodules. Use the adapter only when the archive includes all required test inputs. Never commit secrets or put credentials in command arguments.

The container has no external network, a read-only root filesystem, a 256-process limit and a bounded writable tmpfs under `/tmp`. Tests run in `/tmp/src` with HOME set to `/tmp`. Scratch space counts toward the memory limit. Docker must support the configured CPU and memory controls. Check cgroup support and Docker warnings on each host before relying on limits.

## Results and interruption

- Exit 0 means the test passed. An explicit test exit 1 reports a defect.
- Exit 76 means every listed host declined before launch only because all of its Test Runner slots (`MW_TEST_SLOTS`, default two) were held. Nothing ran. The Coordinator waits one minute without charging an attempt, then counts further 76 reports toward the retry limit. See [Per-host slot capacity](compute.md#per-host-slot-capacity).
- Other test exits, an unavailable fleet, a timeout or a lost connection return 75 for retry. A mix of busy slots and any other refusal, such as an unreachable host, disk or I/O pressure, a missing image, a missing `flock` or an unwritable lock directory, also returns 75. Once execution starts, the adapter never launches a second copy on another host. A disconnected job may still be running.
- The container runs its own deadline even after an SSH disconnect. Docker auto-removes it on exit. A host-side timeout and exit trap also request removal by unique name. A dead host or an unresponsive daemon can prevent immediate cleanup. Check for leftover `mw-test-` containers after an outage.

Run `go test -race ./cmd/mw-test` for real Git and tar tests using simulated Docker and SSH. These tests do not establish that a particular daemon enforces limits or that a fleet improves throughput.

## Let the V3 candidate gate use approved Docker workers

The V3 candidate gate (`scripts/v3-candidate-gate.ts`, see `v3-candidate-gate.md`) is not `mw-test`. It runs the installed release trial from the operator's `ScenarioProducer`. By default the whole trial runs on the producer machine. The gate never reads `mw-test` `-hosts` lists, `MW_FLEET` (the dashboard telemetry list read by `v3/internal/fleet`), the Mainworks `hosts.json` registry, candidate files or secrets to find workers. Only the trusted producer script names workers, with `MW_CANDIDATE_HOSTS`. The gate passes those aliases as the trial's `remote.hosts`, so the existing Docker shard and E2E case execution over SSH runs there. It adds no scheduler, transport or dependency.

### Operator setup

1. Choose machines approved to receive the repository contents. The trial sends its image through the shim when a worker lacks it.
2. Use the existing host shim, `mainworks-host-shim`. Its script is `src/host-shim-script.ts` and its verb checks are in `src/host-shim.ts`. Install or refresh it with `mainworks host add YOU@HOST` (`src/cli/hosts.ts`), or on a host with no SSH login run the script from `mainworks host prepare` once with sudo. Either creates the unprivileged `gy-compute` account with rootless Docker and writes the producer key into `~gy-compute/.ssh/authorized_keys` as a `restrict,command=` line that runs only `mainworks-host-shim`. The gate needs no `hosts.json` entry and changes neither the key line nor the shim. As an administrator on the worker, check that every key line in that file starts with `restrict,command=` and names `mainworks-host-shim`.
3. In the producer account's `~/.ssh/config`, add one protected alias per worker:

```
Host worker-east-compute
    HostName worker-east
    User gy-compute
    BatchMode yes
    StrictHostKeyChecking yes
```

4. Preconfigure the worker's host key. Copy `/etc/ssh/ssh_host_ed25519_key.pub` from the worker over a trusted channel and add it as `worker-east <key>` to the producer's `~/.ssh/known_hosts`. Add the same line to the `known_hosts` beside `hosts.json` in the Mainworks machine directory (`ownerMachineDirectory` in `src/hosts.ts`, or `MAINWORKS_CLUSTER_HOME` when set). Trial probes pass that file with `StrictHostKeyChecking=accept-new`, so a preloaded key means nothing is accepted on first use. Check with `ssh-keygen -F worker-east`.
5. Check the alias with `ssh -G worker-east-compute | grep -E '^(user|hostname|batchmode|stricthostkeychecking) '`. It must print `user gy-compute`, the worker host name, `batchmode yes` and `stricthostkeychecking true`.
6. Probe each alias through the shim with `ssh -o BatchMode=yes worker-east-compute probe`. The shim answers from the `probe)` branch of `src/host-shim-script.ts`, the reading `probeHost` in `src/hosts.ts` parses. A valid reading exits 0 and prints `shim` with a 64-character hex digest, a `verbs` line including `probe:3` and `run-shard:6`, `user` with a nonzero UID and no `docker` group, and `cores`, `load`, `runs` and `compose` lines. `mainworks-no-docker` or `docker-hung` means Docker is not answering. A refusal or nonzero exit means the alias is not ready. Never run `ssh … true`, `docker ps` or any other command against a shim-only host. The shim refuses them, so the refusal says nothing about the worker.
7. Write the list literally in the producer's candidate branch, separated by spaces:

```sh
if [ "$MW_ENVIRONMENT" = candidate ]; then
    (cd /opt/mainworks && MW_CANDIDATE_HOSTS='worker-east-compute' node --import tsx scripts/v3-candidate-gate.ts "$verified_sha") || exit $?
fi
```

Each entry must start with a letter or digit, contain only letters, digits, `.`, `_` and `-`, have at most 63 characters and appear once. Options such as `-oProxyCommand=…`, `user@host`, ports, URLs, paths, commas, tabs, `..` and the names `local` and `localhost` are refused. One invalid entry makes the installed command exit 75 before it creates a checkout or starts any trial. Put the user in the SSH alias, never in the list. Never build the list from a command, a candidate file or a secret.

### Local fallback

An unset or blank `MW_CANDIDATE_HOSTS` keeps the whole trial on the producer machine. The gate passes an empty host list and a host reader that answers no host. The trial's E2E compute-lane lookup may still see names from `hosts.json`, but it reads them through that reader, so no machine receives a probe, shard or case. With hosts configured, the gate passes exactly those aliases and a reader that probes only them. Any other name the trial asks about is reported away without contact. A named host that is unreachable, busy, too hot, overloaded or dropped mid-run hands its shards and cases back to the producer machine. The verdict rules do not change. Every required case must still run and pass, protected cases still stop the gate and the candidate revision is still checked.

### Verification

In the Mainworks checkout run `node --import tsx --test tests/v3-candidate-gate.test.ts`, `npm run typecheck` and `npm run build`. The tests cover the default path, configured aliases, the reader refusing ambient names through `computeLaneHosts`, malformed lists, the installed command's exit 75 and failing trials. One test drives the real `runMergeTrial` with `MW_FLEET` and a host registry set, unset and configured, and checks the hosts consulted and dispatched to. `tests/merge-trial-counts-remote-proofs.test.ts` shows a shard dispatched to a named host through the shim. Then probe each alias as above and run the producer once on a known candidate. The gate prints `Candidate gate passed` with the commit and cases, and the producer continues to the observer.

### Rollback

Remove the `MW_CANDIDATE_HOSTS=…` assignment from the producer script or set it to an empty string. The next run stays on the producer machine. Nothing else needs undoing. Leave the alias, host key and shim in place for other users. To retire a worker, delete its alias block and its `restrict,command=` line in `~gy-compute/.ssh/authorized_keys`. Trial containers are removed when their trial ends. After a worker outage, check for leftovers as an administrator on the worker console, never through the shim alias.

## Reuse trusted Go compiler layers

`v3/docker/go-test.Dockerfile` builds a fast Test Runner image for the V3 dashboard and guide Go tests. It runs through the unchanged `mw-test` adapter. It is a subset: keep every existing protected gate, history check and release requirement.

The BuildKit stages use the pinned Go base from `mainworks.trial.Dockerfile`. The first stage copies only `v3/go.mod` and `v3/go.sum` and downloads modules, so BuildKit reuses that layer until either file changes. The second stage copies `v3` to `/tmp/src/v3` and runs `go build ./...` to seed the compiler cache. The build never runs tests. The final stage keeps the module cache, the compiler cache seed at `/opt/mw-go/seed`, copies of `go.mod` and `go.sum` and the `mw-go-test` command. It has no source checkout, Git metadata, credentials or declared volumes and runs as UID and GID 65534.

Only the operator builds the image, from a clean checkout of a trusted released main commit. `RELEASE` is that full commit ID.

```sh
git -C /path/to/trusted/clone fetch origin
git -C /path/to/trusted/clone merge-base --is-ancestor "$RELEASE" origin/main
git -C /path/to/trusted/clone worktree add --detach /tmp/mw-go-test-build "$RELEASE"
cd /tmp/mw-go-test-build
test -z "$(git status --porcelain --ignored)"
DOCKER_BUILDKIT=1 docker build -f v3/docker/go-test.Dockerfile \
  --iidfile /tmp/mw-go-test.iid -t "mw-go-test:$RELEASE" .
IMAGE="$(cat /tmp/mw-go-test.iid)"
```

The context is the repository root. `v3/docker/go-test.Dockerfile.dockerignore` limits it to `v3` and excludes environment files, keys, `v3/bin` and `v3/.local`.

The final stage copies `go.mod` and `go.sum` with mode `0444`, so UID 65534 can read them even if the trusted checkout was created under a private umask such as `077`. Before distributing, smoke test from the build worktree that the image user can read both files and that they match the release. Both commands must succeed silently. A failure means every candidate would exit 75 as a dependency mismatch, so do not distribute that image.

```sh
docker run --rm --network none --read-only --user 65534:65534 --entrypoint cat "$IMAGE" /opt/mw-go/go.mod | cmp - v3/go.mod
docker run --rm --network none --read-only --user 65534:65534 --entrypoint cat "$IMAGE" /opt/mw-go/go.sum | cmp - v3/go.sum
```

Preload the image by its full ID on every eligible daemon. The adapter never pulls it.

```sh
docker save "$IMAGE" | ssh worker-east docker load
docker save "$IMAGE" | ssh worker-west sudo -n -u gy-compute -H docker -H unix:///run/user/1001/docker.sock load
ssh worker-east docker image inspect --format '{{.Id}}' "$IMAGE"
```

Each host must report the same full ID. A host that reports another ID, for example under a different image store, cannot use this pin. Leave it out of `-hosts`.

Run from a disposable checkout of the candidate, locally or over SSH.

```sh
MW_REVISION="$(git rev-parse HEAD)" /absolute/path/bin/mw-test \
  -hosts local -image "$IMAGE" -cpus 2 -memory 4g -scratch 2g -timeout 10m -- mw-go-test
```

Use `-hosts worker-east,worker-west,local` for SSH placement. In the project `TestRunner`, write the full ID literally. `mw-go-test` requires UID and GID 65534, checks that the candidate `go.mod` and `go.sum` equal the image copies, copies the seed to a fresh `/tmp/mw-go-cache` and runs `go test -count=1 -mod=readonly ./internal/dashboard ./internal/guide` in `/tmp/src/v3` with `GOPROXY=off`. The adapter supplies no network and a read-only root. The test exit status passes through, so a failing test or a candidate compile error reports a defect. A missing candidate, a dependency mismatch or an unusable seed exits 75 for retry.

### Cache trust and invalidation

- Later runs trust the seed. Never build the image from a candidate, a Builder checkout or a dirty tree. Builders receive no Docker access.
- Go keys compiler outputs by source content, toolchain, settings and directory. Changed candidate packages recompile in the private copy. Unchanged packages reuse the seed. `-count=1` disables cached test results. Nothing is written back to the image.
- The seed only matches candidates at `/tmp/src/v3` with the image's Go settings.
- A candidate that changes `go.mod` or `go.sum` exits 75. Build a new image after that change is released and replace the pin. Rebuild after releases for speed. An older image stays correct but compiles more.
- Updating the Go base requires the same digest in both Dockerfiles. `go test ./cmd/mw-test` enforces the match.
- Remove retired images by ID on each host. Run `docker builder prune` to drop BuildKit layers you no longer trust.

### Limitations

This path covers only two packages. It does not run `go vet`, `-race`, Node, Chromium or PostgreSQL. Database-backed cases skip because the container cannot reach a database. Size scratch and memory for the seed plus new compiler output. Measure the seed with `docker run --rm --entrypoint du "$IMAGE" -sh /opt/mw-go/seed`. Exhausting tmpfs during the test exits 1 and reads as a defect.

`go test ./cmd/mw-test` checks the pinned base, stage layout, context filter and command without Docker. On a Docker host, `docker image inspect --format '{{json .Config.Volumes}} {{.Config.User}}' "$IMAGE"` must print `null 65534:65534`.

Hostnames in the examples are placeholders. If one SSH host uses the
gy-compute account and its rootless Docker socket at UID 1001, add
`-rootless-host worker-west` to the mw-test command, substituting its SSH
alias. Other hosts use their default Docker endpoint. Before upgrading a
host that relied on built-in share limits, copy its existing limits to
`~/.mainworks/shares.json` under the compute account. The two examples in
`deploy/shares/` use anonymous hostnames. Keep site-specific copies outside Git.
