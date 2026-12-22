## Hard math in 4 minutes 34 seconds

On December 13, 2026, one Codex Builder started with an incomplete exact-roots app. V3 recorded a successful check of its installed copy **274.27 seconds** after the task was created. The original starter failed the checker for missing roots. No repair assignment was needed on the submitted version.

| Milestone | Elapsed from creation | Result |
|---|---|---|
| Builder hands off the commit | 4m 15.85s | Original BigInt arithmetic, square-free factors, Sturm isolation and a browser form. All 11 local tests passed. |
| Test Runner finishes | 4m 19.39s | Fresh checkout, build, repeat the 11 tests and check four independent examples. |
| Code Reviewer finishes | 4m 19.45s | Scripted file scope, interface presence and disallowed dependency checks. This was a narrow review. |
| Validator approves | 4m 26.99s | All 24 generated cases passed the exact checker. CLI and API agreed. Chromium checked the displayed values and invalid input. |
| Local main advances | 4m 27.01s | The approved revision became main in the disposable benchmark repository. |
| Deployer publishes | 4m 27.07s | Installed the revision in a fresh local directory and tagged it mw-2. |
| Validator checks the installation | 4m 34.27s | Repeated all three seeds against the installed copy. All passed again. |

**Where time went.** The Builder took 255.82 seconds. The remaining 18.42 seconds included queue time, repeat tests, review, two complete validations and publication. The clock excludes preparing the pilot environment. The Builder could not bind a TCP port in its sandbox. The independent Validator launched the real server and Chromium.

**What was tested.** The original frozen V1 generator made eight cases per seed for seeds 1, 2 and 3. They include degree 32, coefficients up to 251 bits, repeated roots, nearby roots, zero and no real roots. The independent SymPy checker checks root count, exact multiplicity, reduced rationals, disjointness and interval width of at most 2⁻⁶⁴. For each seed the browser exercises four selected cases plus invalid input. A separate follow-up passed 53 of 53 additional CLI cases. They do not contribute to the frozen score.

**Read the screenshot.** For (x² − 2)² the correct answer has two distinct roots, each repeated twice. The browser preserves the exact fractions around each root.

![Browser result for the two double roots](roots.png)

Open the math replay and step evidence

**Limits.** This is one V3 run of the original artifact checks. It uses the existing seed CLI, HTTP server and parser. It is neither a V1 team comparison nor evidence that V3 is faster. A speed comparison needs repeated matched trials with equal model, budget, inputs, tools and machine conditions. Include failed and unfinished trials.

**Provenance.** The legacy source was 680607b5d5a. Profile, generator, contract and oracle digests matched the frozen manifest. The submitted commit, approved candidate, local main and release tag all resolve to c93f81136baa8cf90bcf7bda8c8ff1063b097202. The benchmark used a single sandboxed Codex CLI 0.177.4 Builder on build-host. Its work is separate from Graphyard production.

## Two independent deliveries through one shared runner

[benchmark-two-deliveries.md](benchmark-two-deliveries.md) describes a
repeatable offline Go benchmark that drives two independent, nonconflicting
changes through the shared runner with two automatic dispatch workers and a
real disposable PostgreSQL. It records every actual test start with its base
and candidate, stale results, serial publication order, elapsed wall time and
the number of changes delivered live, and reports redundant tests per
delivered change. The audit fails on missing test or live evidence,
mismatched tested and published revisions, concurrent publication or
incomplete deliveries, and negative tests prove it rejects tampered logs.
One- and two-lane variants exercise the shared test lock against two
dispatch slots. The fixture is reusable for #6012.
