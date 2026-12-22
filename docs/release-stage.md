# A test stage before production

Today each commit that passes the release check on main deploys to UAT and then production. A project with real users can instead stop each commit on a test stage, let people try it, and send it to production only once someone approves.

## Turn it on

Open Settings › Release and fill in:

- **Test stage before production**: the switch.
- **Test address** and **Live address**: where each stage runs.
- **Who may approve**: names, separated by commas, as they show when signed in.

Save. Turning the switch off brings back the old behaviour at once.

The project's `mainworks.json` declares the two deploy commands as before: `delivery.deploy.uat` deploys to the test stage and `delivery.deploy.production` to live. Both get the same `$MAINWORKS_CANDIDATE_SHA`, so the build people tried is the one that goes live.

Each address answers `/version` with the commit it runs, as JSON `commit` or `sha`, or plain text.

## What happens

1. A commit passes the release check on main. It deploys to the test stage only.
2. The Release section shows it on test and waiting for approval.
3. A person named under Who may approve presses Approve.
4. Within a minute the same commit deploys to live.

After each deploy Mainworks reads `/version` from the stage. If the stage runs another commit, the Release section shows one line saying so.

## The rules

- The test and live pointers name commits on main; there are no release branches.
- Only the control plane moves a pointer, and only forward. Builders, reviewers and the Lead are refused.
- Live only takes the commit on test, after a named approver approved it.
- Every move and approval is kept with who, when and why under History.
