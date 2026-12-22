# How Mainworks works

## Why Mainworks exists

A coding agent such as Claude Code or Codex is a robot arm: fast and precise, but it can't pick its next job, judge its own work, or recover when it stops. Mainworks is the factory that turns many arms into output nobody has to stand over.

| In a factory | Alone, an agent… | Mainworks… |
|---|---|---|
| A conveyor brings each arm its next part | waits for you to hand it work, and collides with other agents on the same files | hands out work so each change has one owner, a lease and its own workspace |
| Inspection at every station | grades its own work, with the blind spots that wrote it | has a different agent review each change and run its proof |
| Parts are checked in the assembled product | tests its branch, not main after other changes landed | tries every change on latest main and checks main again |
| A stop cord halts the line on a defect | keeps merging while main is broken | stops the line, reverts the change that broke main, and reopens it |
| A jammed arm's work moves to another | stops at a context limit, usage cap, crash or question | rotates sessions and accounts and resumes the work |
| The process sheet records what works | forgets what yesterday's session learned | keeps the product brief, lessons and each item's history |
| Shipping releases only inspected goods, and recalls bad ones | stops at the pull request | deploys only verified main, watches it and rolls back |

You own the plant: you set goals, spend money and grant access. Agents decide everything else.

## From goal to live today

Suppose you want customers to download their invoices. Here’s how Mainworks takes that request through a project with automatic deployment.

1. **You set a goal.** Describe the outcome. A customer should be able to download their own invoice as a PDF.
2. **The Lead plans the work.** It breaks the goal into tasks and defines what each one must prove. One check should confirm that a customer cannot read another customer’s invoice.
3. **The scheduler assigns a Builder.** It checks dependencies and machine capacity, then gives one agent a temporary claim on a task.
4. **The Builder writes and tests the change.** It works in a separate copy of the repository so other Builders can work at the same time.
5. **The Builder submits the commit.** Today, `complete` waits for the required check on that exact commit unless it already passed. A failure goes back to the Builder with the reason.
6. **A reviewer checks the work.** A different agent reads the change against the requirements. If the download works but exposes another customer’s invoice, the Builder gets a specific correction.
7. **The merge queue checks readiness.** It checks approval, required evidence and dependencies. A conflicting change goes back for repair.
8. **The merge writer updates main.** It combines the approved change with the latest `main`. At this point the change is merged. Customers may still be using the previous version.
9. **Mainworks checks the release.** It tests the combined changes on `main`. A failed release check holds deployment while Mainworks identifies what needs repair or reversal.
10. **The project deploys.** Mainworks runs the project’s configured staging checks and production deployment for a verified version.
11. **A reviewer checks the live result.** The reviewer tries the customer journey on the deployed version and records any remaining gaps for the Lead.

## What trade-offs did we make?

- **Planning** — One Lead sets priorities so agents share a plan. Decisions that need judgment can wait on the Lead.
- **Parallel work** — We slow new starts when checks pile up. Some agents may sit idle while the queue clears.
- **Task size** — A change should deliver something useful on its own. Tiny tasks repeat setup and review, while large ones make defects harder to isolate.
- **Test coverage** — Builders run relevant checks first. Some interactions only surface later when changes meet on `main`.
- **Independent review** — A second agent can spot a misunderstood requirement. That costs another session and adds review time.
- **Batch checks** — Several changes share an expensive release check. When it fails, finding the cause can take extra runs.
- **Compute limits** — Session limits protect machines from overload. A machine can still run out of slots while its CPU is quiet.
- **Release timing** — Keeping the last verified version live protects customers, but a broken release can delay unrelated improvements.
- **Recovery** — Bounded retries handle temporary faults without running forever. Persistent failures need investigation.
- **Upgrades** — Supporting older clients lets projects upgrade at different times. We have to maintain and test both paths during the transition.

## What changes in V2?

Step 5 changes for managed Builders. **This opt-in change is off by default and still awaits final verification.**

The Builder hands the exact commit to a durable queue. Once the server records it, the Builder can leave and another task can use the slot. A receipt means verification is pending. Only a passing check allows submission. Manual sessions keep the existing behavior.

The trade-off is responsibility. The coordinator must remember the job through a restart, reconnect a lost reply to the same request and prevent duplicate submissions. A code defect goes back to a Builder. A temporary machine failure gets a limited number of retries on the saved commit.

## Future experiments

We may try assigning checks by available machine resources or starting review while checks run. We’ll test these ideas separately. The measure of success is how quickly customers get working changes, including whether the backlog grows or more defects reach production.
