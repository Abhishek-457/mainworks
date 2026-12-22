import { PRODUCT_NAME } from '../src/model/product';

/**
 * The one glossary behind every hover definition in the dashboard. A technical word that stays
 * visible is wrapped in <Term> (web/components/term.tsx), which reads its meaning from here, so a
 * definition is written once and reads the same everywhere. Plain words only: a definition
 * that needs another definition is too long.
 */
export const glossary = {
  'work item': 'One piece of work with a goal and a list of things that must be true when it is done.',
  'acceptance criterion': 'One thing that must be true when the work is done, written so it can be checked.',
  proof: 'A named test or check that shows an acceptance criterion is true, for example unit:login-works. It only counts when it passes on the latest code and comes from someone who did not build the work.',
  'pull request': 'The proposed code change on GitHub, written PR #42. It is merged into the main branch once every step passes.',
  commit: `One saved version of the code. Its long name — a SHA, forty letters and numbers — belongs to that exact version, and ${PRODUCT_NAME} judges one commit at a time.`,
  'handed in': 'The moment the worker hands the code in to be checked. Pushing new code hands it in again, and the checks start over on the new version.',
  review: 'Someone other than the builder reads the change and approves it on GitHub.',
  'automated checks': 'Tests that GitHub runs on every change, such as “test” and “typecheck”.',
  'merge queue': 'The line of approved changes waiting to merge, one at a time, each re-tested with the changes ahead of it.',
  worker: 'The agent or person building a work item. Only one worker builds an item at a time.',
  reviewer: 'The agent or person who approves a change. It is never the one who built it.',
  producer: 'An agent that supplies independent proof of a change.',
  master: 'The agent coordinating work and resolving blockers. Independent reviewers approve changes.',
  'who decides': 'Agents and the master decide everything except three things: goals and priorities, money and accounts, and credentials for people. Those the owner answers themselves, signed in, from the item link the master gives them.',
  blocker: 'A worker’s reason it cannot continue. The master clears it; the Master page lists the ones waiting.',
  'gates removed this week': 'Lessons the master turned into code — a lint rule, type or test — in the last seven days, so agents no longer have to be told them.',
  'reverts this week': 'Merged changes the check on main took back out in the last seven days because they broke something.',
  'bootstrap obligation': `A proof that was put off when ${PRODUCT_NAME} was first set up. The next change to the same files must provide it.`,
  'feature map': 'The list of an app’s features in mainworks.json, each with the page or command that reaches it and its known traps. Every batch and deploy check walks it.',
  'post-deploy check': 'A test run against the live site after a change is deployed (e2e:deploy-smoke).',
  'end-to-end test': 'A test that uses the finished product the way a person would, from start to finish, usually through a browser. Its proof names start with e2e:.',
  'unit test': 'A fast test of one piece of code on its own. Its proof names start with unit:.',
  'integration test': 'A test of several pieces working together against a real database or service. Its proof names start with integration:.',
  'manual check': 'A person looks and writes down what they saw. It still has to be someone who did not build the work. Its proof names start with manual:.',
  release: 'A recorded set of build artifacts that an environment should run.',
  validation: 'An end-to-end test run on a prepared test environment for one proof.',
  'test case': 'A written, versioned description of an end-to-end test: what to set up, what to do, what to expect.',
  'proof authority': 'Which agents may submit a passing result for which proofs. Builders never can.',
  'operator automation': 'Limited agent identities that can create and release work on the operator’s behalf.',
  'delivery slice': 'An area of the codebase with its own coordinating lead.',
  'exclusive resource': 'Something only one work item may use at a time, such as a shared test account. It is held only while someone is working on the item.',
  'review provider': 'An independent reviewer session records its verdict on the submitted code.',
  dependency: 'Another work item that has to ship before this one can start moving.',
  stage: 'Where an item is, in plain words: Not started, Building, Testing, In review, Merging, Merged, not live yet, Live, Live and verified, Live and failing, or Done.',
  'required check': 'A GitHub check that must pass before anything merges.',
  'p50 / p90': 'Half of the items took less than the p50 time; nine in ten took less than the p90 time.',
} as const;
export type GlossaryTerm = keyof typeof glossary;
