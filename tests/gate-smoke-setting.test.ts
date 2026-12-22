import { test } from 'node:test';
import { gateSmokeSettingScenario, proof } from './helpers/gate-smoke-setting-scenario.js';

// GY-4960: an install can turn the smoke case off in its release check (owner decision 12-05); the
// daily diagnostics still run it. The real loop over a real plane, remote and trials, the setting
// changed through the real `lead config`: with gateSmoke=off the gate leaves e2e:smoke out of its
// case list, runs every other case as before and its outcome says smoke was skipped by the owner
// setting; unset or on, it runs smoke as today. Under off, the daily diagnostics still run smoke and
// file its failing step, and a merge that changes a smoke step still runs smoke in its own trial.
// The README names the setting in one short paragraph.

test(`${proof} — gateSmoke=off through lead config leaves smoke out of the batch gate; unset or on runs smoke; daily diagnostics and smoke-step trials still run it`, { timeout: 280_000 }, () => gateSmokeSettingScenario());
