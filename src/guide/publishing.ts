export default `Merging into \`main\` starts verification. Mainworks deploys verified commits directly from main without a release branch. After a healthy self-deploy, the coordinator pushes a \`vYYYY.M.D-<sha12>\` tag. Both the coordinator and deployment records must identify the official repository. Either record can still use its original name after the rename.

The tag starts the Publish workflow on GitHub Actions. It pushes both GHCR images (\`mainworks\`, \`mainworks-trial\`) with \`GITHUB_TOKEN\`, then publishes \`@cryptob1/mainworks\` with npm OIDC provenance. Publishing runs apart from merge and deploy, and the host holds no publish token. Check the workflow result and \`mainworks lead status\` for npm's latest version.

One-time owner setup:

1. From your npm login, publish a \`@cryptob1/mainworks\` placeholder \`0.0.0\` with \`npm publish --access public\`.
2. In npm package settings, add a **Trusted Publisher**: GitHub Actions, **cryptob1/mainworks**, workflow **publish.yml**.
3. In each GHCR package (**mainworks**, **mainworks-trial**), grant **cryptob1/mainworks** Actions write access.

## The verified ref

Every commit the batch gate verifies is published as \`refs/mainworks/verified\` on Mainworks's canonical upstream, from an install whose coordinator record names the official repository as \`cryptob1/mainworks\` or by its original name; a fork publishes neither the ref nor a tag. Read the exact commit back with:

    git ls-remote https://github.com/cryptob1/mainworks refs/mainworks/verified

The SHA is the commit every install's deploy watch adopts; it is never main's unverified tip. The coordinator reads the ref back once per verified commit and again on each cycle a push is still owed: a remote holding none or an older commit is brought to the verified commit, a remote already holding a newer one is left alone, and an existing release tag is never rewritten. A refused push is one line in the master loop's journal quoting the remote, and is retried until it lands.

## Installs still on the original ref

Before the rename the verified commit was published under the former name, as \`refs/<former-name>/verified\`. That ref is no longer moved and no release writes to it: an install running a release from before the rename keeps polling it and stays on its last verified commit until someone migrates it. Publishing \`refs/mainworks/verified\` changes nothing for such an install; no install moves to a newer release without its own validation.

Find them per host and per install:

- Both refs: \`git ls-remote https://github.com/cryptob1/mainworks 'refs/*/verified'\`. The line that is not \`refs/mainworks/verified\` is the original ref; only the first moves from now on.
- No watcher: \`systemctl --user list-units --all '*-deploy.service'\` lists no deploy unit for the install, and it has no \`.mainworks/control-plane.json\` nor a control-plane record under the former name's state directory. Nothing updates it; \`mainworks upgrade\` by hand does.
- A current watcher: a \`mainworks-deploy.service\` whose \`.mainworks/control-plane.json\` shows a fresh \`checkedAt\`. It adopts the verified commit on its next pass by itself.
- A watcher on a stale source: a \`<former-name>-deploy.service\`, or a control-plane record under the former name's state directory, whose \`checkedAt\` keeps moving while \`verified\` never leaves the original ref's commit. It polls the original ref and never sees a newer release.

Migrate each stale watcher separately, and only after that install passes its own compatibility check: \`mainworks db status\` for its schema; \`mainworks db backup FILE\`, \`mainworks db verify FILE\` and a restore of that file on a scratch database; and the rollback decided first — a release from before the rename cannot reopen the newer schema (\`mainworks db status\` names it; 68 at this release is closed to the 65 and 67 releases before it), so rolling back is restoring the backup with the leases and pending work of the moment it was taken, never starting the old binaries on the newer database. The migration itself is that install's \`mainworks upgrade\` to the current release: from there its watch reads \`refs/mainworks/verified\`.`;
