# Automatic V3 updates

`scripts/auto-upgrade` installs a newer published Mainworks V3 bundle only when it is a strictly newer minor or patch release on the same channel and platform. It never builds anything. It never installs a major release, downgrades, replaces the same version or switches between stable and `-dev` versions. Each run checks once and exits. A systemd user timer repeats it.

The script uses only the Python 3 standard library. It calls the trusted `mw-upgrade apply` command installed beside it. That command replaces the binary and help deck, restarts the service and restores the prior version on failure. It ships separately, so install both from the same reviewed release.

## Publish a bundle

Use a local directory that only the operator account can read and write, for example `/srv/mainworks/feed` with mode 700. Never publish from a candidate checkout, and never let a worker, agent or network process write to it. Each release is an immutable directory named after its full commit.

```text
/srv/mainworks/feed/latest.json
/srv/mainworks/feed/REVISION/SHA256SUMS
/srv/mainworks/feed/REVISION/mw
/srv/mainworks/feed/REVISION/help-deck/...
```

Build `mw` from the reviewed commit on a trusted host, then publish it as the operator.

```sh
rev=0123456789abcdef0123456789abcdef01234567
feed=/srv/mainworks/feed
mkdir -m 700 "$feed/$rev"
install -m 755 /path/to/reviewed/mw "$feed/$rev/mw"
cp -R /path/to/reviewed/help-deck "$feed/$rev/help-deck"
chmod -R go-w "$feed/$rev"
cd "$feed/$rev"
find mw help-deck -type f -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS
./mw version --json
sum=$(sha256sum SHA256SUMS | cut -d' ' -f1)
printf '{"version":"3.1.8-dev","revision":"%s","os":"linux","arch":"amd64","sha256":"%s"}\n' "$rev" "$sum" > "$feed/latest.json.new"
mv "$feed/latest.json.new" "$feed/latest.json"
```

Copy `version`, `os` and `arch` exactly from the bundle's `mw version --json`. Publish `latest.json` last with a rename. Never change a published revision directory. To withdraw a release, publish a fixed higher patch. Pointing `latest.json` at an older version is refused as a downgrade.

## What one run does

1. Checks that PROJECT is a bare installation name such as `opensdr`, and that `MW_PROJECT` (the absolute config path) and `MW_DATABASE_URL` are inherited from the environment. Both are passed unchanged to `./mw` and `mw-upgrade`. If either is missing the run is refused with exit status 2.
2. Takes a local `flock` on `.mw-auto-upgrade.lock` in the working directory. An overlapping run exits without changes.
3. Requires FEED to be an absolute directory owned by the operator with mode 700. Symlinks and files that other users can write are refused.
4. Compares the numeric `x.y.z` or `x.y.z-dev` version in `latest.json` with `./mw version --json`. Only a strictly newer minor or patch within V3, on the same channel, `os` and `arch`, continues.
5. Hashes `SHA256SUMS` against the pinned `sha256` and checks every listed file, including `mw` and `help-deck/`. Only then does it run the bundle's `mw version --json`, which must report the same version, revision, os and arch.
6. Reads `./mw state`. A `work` that is `null` or absent, as an empty installation reports, means no work. A boolean `paused` is always required. Assigned work, an assignment awaiting recovery or work at approved, merged or released defers the run. It never interrupts work or overrides recovery.
7. If dispatch is running, pauses it and reads the state again. Work claimed in the meantime defers the run and dispatch resumes. An installation that was already paused stays paused throughout.
8. Runs `mw-upgrade apply --project PROJECT --port PORT --bundle DIR --manifest DIR/SHA256SUMS --manifest-sha256 HASH --revision SHA`.
9. Requires `./mw version --json` and `http://127.0.0.1:PORT/api/version` to report the new revision. It resumes only a pause it made, and only after a successful upgrade or a confirmed healthy restoration of the prior version.

Exit status 0 means upgraded, already current, deferred or refused by policy. Exit status 1 means verification failed or the upgrade did not complete. Exit status 2 means a usage or environment error. The reason is in the journal.

The timer does not check QA setup. After an upgrade, run `./mw qa-setup` from the transfer directory with `dashboard.env` loaded to check browser QA readiness for the new engine. It is read-only and changes no policy or sharing setting. See [Check readiness](qa.md#check-readiness).

## Install the timer

Install `auto-upgrade` and `mw-upgrade` side by side outside every checkout, for example in `/srv/mainworks/bin`. Run the service in the legacy transfer working directory that contains `./mw`. Load the same environment file as the dashboard service: `dashboard.env` in that transfer directory, which the prod unit must load and which `mw-upgrade` rewrites for `MW_HELP_DECK`. It must set `MW_PROJECT` to the absolute config path and set `MW_DATABASE_URL`. The script keeps both as inherited and never derives them from PROJECT. PROJECT is the bare installation name, such as `opensdr`, that `mw-upgrade` uses to find the installation and its service. PORT is the loopback dashboard port that `mw-upgrade` restarts.

`~/.config/systemd/user/mainworks-auto-upgrade.service`

```ini
[Unit]
Description=Install a verified Mainworks V3 minor or patch update

[Service]
Type=oneshot
WorkingDirectory=/srv/mainworks/transfer
EnvironmentFile=/srv/mainworks/transfer/dashboard.env
ExecStart=/usr/bin/python3 /srv/mainworks/bin/auto-upgrade opensdr 18754 /srv/mainworks/feed
```

`~/.config/systemd/user/mainworks-auto-upgrade.timer`

```ini
[Unit]
Description=Check the trusted Mainworks feed daily

[Timer]
OnCalendar=*-*-* 04:00:00
RandomizedDelaySec=30m
Persistent=true

[Install]
WantedBy=timers.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now mainworks-auto-upgrade.timer
loginctl enable-linger "$USER"
journalctl --user -u mainworks-auto-upgrade.service
```

Stop automatic updates with `systemctl --user disable --now mainworks-auto-upgrade.timer`. No other service is needed.

## Major upgrades are opt-in

A new major version is logged as refused and is never installed automatically. Read its release notes. Save the database, configuration and prior binary as described in [operations](operations.md#4-upgrade-this-pilot). Pause and drain, then run the same `mw-upgrade apply` command by hand with that bundle's directory, manifest digest and revision, using the same environment file. This script automates V3 only. Once another major version is installed, it refuses to run until a matching updater is installed.

## Failure and rollback

`mw-upgrade apply` owns the switch and the automatic restoration. After a failure, the script checks that the prior version and revision are installed and served. If they are, it resumes any dispatch it paused and exits 1. Otherwise dispatch stays paused. Dispatch also stays paused when a reported success does not serve the new revision. Investigate with `mw state`, the `mw-upgrade` output in the journal and the [release recovery steps](rollout.md#recover-a-switch). Run `mw resume` only after confirming the served revision. Later runs never replace the same version, and they defer while work is assigned.

An automatic upgrade can succeed and later prove bad. Disable the timer before rolling it back. Otherwise the next run finds the older version installed while `latest.json` still names the newer release, and installs that release again.

```sh
systemctl --user disable --now mainworks-auto-upgrade.timer
cd /srv/mainworks/transfer
set -a; . ./dashboard.env; set +a
./mw pause
./mw state
/srv/mainworks/bin/mw-upgrade rollback --project opensdr --port 18754
```

Run the rollback from the transfer directory. `mw-upgrade rollback` needs a paused, idle installation, so wait until `./mw state` shows no assigned work or pending deploy. It restores the `./mw` and `./dashboard.env` saved by the last apply and leaves the project paused. Confirm `/api/version` serves the prior revision, then run `./mw resume`.

Keep the timer disabled while `latest.json` points at the withdrawn release. Publish a fixed higher patch, point `latest.json` at it, and only then re-enable the timer with `systemctl --user enable --now mainworks-auto-upgrade.timer`.

## Detect unpublished changes in the same dev version

The updater never replaces a version. A reviewed change that goes live under the same `3.x.y-dev` version as the published bundle therefore never reaches installations. The publisher detects this drift on its own trusted host and commissions the next patch. It never edits the published version.

Run it with the project's environment loaded, like any other `mw` command. VERIFIED is the version and full revision that passed independent code review and live verification, for example `/api/version` of the live service after `mw-release live` succeeded. PUBLISHED is the `version` and `revision` from `latest.json`.

```sh
./mw release-drift 3.1.9-dev "$verified_rev" 3.1.9-dev "$published_rev"
./mw release-drift -commission 3.1.9-dev "$verified_rev" 3.1.9-dev "$published_rev"
```

It prints one JSON decision. `action` is one of

- `none`: both pairs are identical. Nothing to do.
- `unpublished`: the same 3.x dev version has a different verified revision. `next` names the single next patch, for example `3.1.10-dev`, and `goal` is `Release Mainworks 3.1.10-dev`.
- `refused`: the channels differ, the major is not 3, or a stable version drifted. Stable versions are never replaced or re-planned. Investigate by hand.
- `other-version`: the versions differ. Publish the verified version through the normal procedure above.

Without `-commission` nothing is written. With it, an `unpublished` decision creates one release work item through the same goal plan as `mw plan GOAL < outcomes.json` with the printed `outcomes`. The goal and outcomes name only versions, never a revision, so repeated polls and later verified revisions return the same `ids` and add no work. While dispatch is paused nothing is created and the decision reports `"paused": true`, even when the goal was already commissioned before the pause: it still reports the existing `ids` and adds no work. The pause check runs under the dispatch lock, so a concurrent `mw pause` cannot be overtaken. Run it again after `mw resume`.

The commissioned item travels through the Builder, independent Code Reviewer, validation, deploy and live gates like any other work, and rollback stays available. The command never writes Git, the feed or a bundle. Once the new patch is live and verified, publish its bundle as described in [Publish a bundle](#publish-a-bundle). The updater contract is unchanged: it still installs only a strictly newer version and never replaces the same one.

Publishers written in Go can call `publish.Plan` and `publish.Commission` from `internal/publish` directly. Its tests cover an identical pair, a repeated poll, a later revision, a mismatched channel, a paused project and planning against a real isolated database. Run them from `v3/` with `go test ./internal/publish ./internal/ledger ./cmd/mw`. The database tests use `MW_TEST_DATABASE_URL` or start a private local PostgreSQL cluster, and skip without one unless `MW_REQUIRE_DATABASE_TESTS=1`.

## Test

```sh
python3 tests/auto-upgrade.py
```

Run from `v3/`. The test uses fake `mw` and `mw-upgrade` commands, a temporary feed and a local HTTP stub. The fake `mw-upgrade` enforces the real CLI contract: a bare `--project` name, the exact flag set, a manifest inside the bundle, and inherited `MW_PROJECT` and `MW_DATABASE_URL`. The cases are 3.0 to 3.1, a patch, a dev patch, 3.1.7-dev to 3.1.8-dev, 3.1.8-dev to 3.1.9-dev and 3.1.9-dev to 3.1.10-dev, null and absent work, refusals for major, downgrade and channel changes, a path or malformed name as PROJECT, a missing environment, assigned, recovering and deploying work, a claim during the pause, a paused installation, a tampered, mispinned or mislabeled bundle, equal versions including 3.1.10-dev refusing to replace itself, a rollback, an unrecovered failure and an overlapping run.
