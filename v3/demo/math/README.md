# Exact roots workbench

Run the V1 artifact checks with one real V3 Builder. This is a local adaptation. It does not create a V1 team or single-mode receipt. It does not compare models or team speeds.

The setup needs the legacy Git objects including commit 680607b5d5a145669cbd301f109f8e43f5e954bb and its installed JavaScript dependencies, uv, Linux with Bubblewrap, Python, recent Node, Chromium at /usr/bin/chromium and a logged-in Codex CLI. Use a dedicated trusted pilot user. Only the Builder wrapper selects the account. The V3 Coordinator does not pass database credentials into the Builder. The original agent instructions assume an old submission command. The wrapper handles Git submission and V3 completion.

Start in the V3 root with a private pilot database. Supply a direct path to an installed Codex executable. The setup stage extracts files from local Git, installs the verifier's pinned Python dependencies in a separate environment and creates a bare repository. Set MW_PROJECT explicitly after setup.

```sh
python3 demo/math/setup.py ../graphyard .local/roots "$(command -v codex)"
export MW_PROJECT=$PWD/.local/roots/project.json
id=$(bin/mw add -title 'Build the exact roots workbench v1' -criteria 'Original BigInt exact arithmetic, polynomial square-free decomposition, certified Sturm isolation, all multiplicities and reduced disjoint intervals at 64 bits. Complete browser adapter. Meet every requirement of CONTRACT.md, including degree 32, 256-bit coefficients and clusters. No CAS.' -feature 13)
bin/mw run "$id"
bin/mw state
```

Run only within an approved model budget. Stop after two repairs or one hour for the V1 comparison window. The pilot command timeout applies per assignment. Observe elapsed time separately. Keep the setup directory private, especially agent.log. The review script checks scope and module presence. Inspect the implementation separately for adherence to the exact-arithmetic rule.

Run the original checker on all three seeds. It compares the CLI results with the pinned external SymPy verifier, checks the HTTP batch against the CLI and drives Chromium through four UI journeys per seed. Require all eight samples per seed on the candidate and again on the release. A second run on the same inputs is a deployment check, not another 24 distinct cases. Keep the commit, event times, per-seed results, tool versions, retries and human interventions with any report. The frozen inputs are public in the legacy repository. This is a correctness exercise, not a blind evaluation.

For extra checks run the extracted probe.py with the installed release directory as its current working directory. It creates 53 deterministic cases outside the frozen score and sends the CLI answers to the original independent oracle.

For a fast check of the Coordinator itself, without a model, legacy data or network, run `TestLeadMathDelivery` as described in the [V3 README](../../README.md#lead-arithmetic-smoke-test). It drives a tiny signed calculator through the same Lead, review, merge, deployment and live gates with deterministic adapters and measures nothing about model quality.
