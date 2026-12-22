# Preserve the Mainworks release gate in V3

Run the adapter in the candidate branch of the operator-installed
`ScenarioProducer`. Use an approved Mainworks installation with its own
dependencies and the official trial image on a dedicated trial host.
The V3 coordinator supplies a private checkout, the candidate revision,
the environment and the required proofs. Set the verified SHA from the
last trusted release record. Never take it from the proposed change.
Install and update that installation with `mw-candidate-worker` as in
[the candidate worker guide](candidate-worker.md). Set the worker SHA
from the worker's release record.

```sh
if [ "$MW_ENVIRONMENT" = candidate ]; then
    /opt/mainworks-ops/bin/mw-candidate-worker preflight --root /opt/mainworks-candidate --expect "$worker_sha" || exit 75
    (cd /opt/mainworks-candidate/current/tree && node --import tsx scripts/v3-candidate-gate.ts "$verified_sha") || exit $?
fi
exec /opt/mainworks-ops/observe
```

Keep the existing protected observer in place of the example `observe`.
It still writes the evidence receipt and checks the deployed revision
on live runs. Set required proofs so V3 runs the producer for each item.
Keep the original migration source checks and Test Runner enabled.
Allow time for the 45-minute release trial plus the observer.

The adapter checks that the candidate descends from the verified commit.
It runs the V2 build and the union of both revisions’ core cases, including
the feature map where configured. It includes the web guard on web changes
and the item's `e2e:` proofs. Include any deferred cases among those proofs.
V3 verifies pinned case definitions before calling the producer.

The installed harness launches trial containers. The proposal receives
neither host credentials nor the Docker socket. Cases requiring secrets
or a separate named environment need a dedicated producer. The adapter
stops if it encounters one.

Exit 0 means all selected cases ran and passed. Exit 1 means a failed
build, failed test or incomplete case results. Exit 75 means the adapter
could not start or finish the trial. Only exit 0 continues to the observer.

On exit 1 the adapter prints the failed names on stderr, then one line
per case that did not pass. It says `missing evidence` when the trial
returned no result or the case file is absent, `deferred evidence` when
the case was deferred, and `not run` when it never started. An actual
failure says `failed at` with its failing step and the last few output
lines. Each line drops terminal escapes, masks credentials with the
shared redaction rule and is cut to a fixed length. Keep this stderr in
the private producer log. Never publish it.
