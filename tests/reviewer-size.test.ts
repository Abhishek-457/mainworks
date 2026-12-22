import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { headlessReviewAnswer, reviewPrompt, reviewRetryPrompt, reviewRoundSection } from '../src/reviewer.js';

const sha = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

// GY-5103 re-recorded the five product digests: the page-refusal rule replaced the product questions' closing sentence, and the product-only walkthrough, head, evidence and screenshot lines were tightened to stay within the word budget.
// GY-5270 re-recorded the four control-plane code-review digests: blockingStandardSection added the page-guard/seed/data-layout-guard-ignore blocking line and tightened the opening sentence to stay within the 700-word budget.
test('unit:reviewer-size — src/reviewer.ts keeps prompt text byte-identical (GY-4581)', () => {
  const binding = { key: 'GY-4581', pr: 12, sha: 'a'.repeat(40), baseSha: 'b'.repeat(40), policyRevision: 3 };
  const cfg = { repository: 'acme/app', cliPath: '/opt/mainworks/bin/mainworks.mjs' };
  const checkout = { directory: '/var/lib/mainworks/review-1', worktree: '/var/lib/mainworks/review-1/checkout' };
  const criteria = [{ id: 'AC-1', text: 'Shrink reviewer.ts by at least 40 lines', proofs: ['e2e:smoke'] }];
  const historyWithFindings = { previousHead: 'c'.repeat(40), changesRequested: 1, earlierFindings: ['src/reviewer.ts:10 — fix'] };
  const historyPlain = { previousHead: 'c'.repeat(40), changesRequested: 1 };

  const outputs = [
    reviewPrompt(cfg, binding, checkout, undefined, criteria, historyPlain, ['src/reviewer.ts', 'web/app.tsx']),
    reviewPrompt(cfg, binding, checkout, undefined, criteria, historyWithFindings, ['src/reviewer.ts'], null, null, null, { head: binding.sha, baseTip: binding.baseSha }),
    reviewPrompt(cfg, binding, checkout, undefined, criteria, undefined, ['src/reviewer.ts'], null, null, null, { head: binding.sha, baseTip: binding.baseSha, postMerge: { mergeSha: binding.sha } }),
    reviewPrompt(cfg, binding, checkout, undefined, criteria, undefined, ['src/reviewer.ts'], null, null, null, { head: binding.sha, baseTip: binding.baseSha, answer: headlessReviewAnswer(binding.key) }),
    reviewPrompt(cfg, binding, checkout, undefined, criteria, undefined, null, null, null, null, { head: binding.sha, baseTip: binding.baseSha, product: true, previewUrl: 'http://127.0.0.1:4100/' }),
    reviewPrompt(cfg, binding, checkout, undefined, criteria, undefined, null, null, null, null, { head: binding.sha, baseTip: binding.baseSha, product: true, servedUrl: 'http://127.0.0.1:4200/', answer: headlessReviewAnswer(binding.key, true, '/var/lib/mainworks/shots') }),
    reviewPrompt(cfg, binding, checkout, undefined, criteria, undefined, null, null, null, null, { head: binding.sha, baseTip: binding.baseSha, product: true, noApp: true }),
    reviewPrompt(cfg, binding, checkout, undefined, criteria, undefined, null, null, null, null, { head: binding.sha, baseTip: binding.baseSha, product: true }),
    headlessReviewAnswer(binding.key, true),
    reviewRetryPrompt(cfg.repository, { ...binding, checkout: checkout.directory, mode: 'control-plane', reviewRound: historyWithFindings }, criteria, cfg.cliPath),
    reviewRoundSection(binding.sha, historyWithFindings),
    reviewRoundSection(binding.sha, historyPlain),
  ];

  // Record exact SHA-256 digests of the baseline prompts so refactoring cannot alter a single byte.
  const actualDigests = outputs.map(sha);
  const expectedDigests = [
    // Digests of the prompts after the Mainworks rename, which changed only the name in them.
    '777e8170a888fb9c4a87ee4b91b7097c69de7f19e49f0f4be19cee885bd7faa5',
    '441e18c8e277b00b73e245d3eee346844e786968bf1eed74c8eeba6c4075ed81',
    '2584e6768d72416caf5ad4b2d2c1f6534ae2dfe3eef2153145a367cf19b661ef',
    '08ad1e98a625ba6c381425de242737872214ef27fa40358da9e775791e5bce90',
    '993062c1a97bfab7b44354ec692212e14cd5def65d99919b5dada8cf6ef19429',
    '5b2fc7272a1ce2d108655f166975566c936a3a2a762d0413deb286a2371aa927',
    '6bc9406cc422a7b82c846f1c7d6212b8677102018a3b04d8a9a867337b4873ba',
    '2a78403820df8667688f3bdc6a12daba4e6368d011c49ebf7d9aeddc3e1593c2',
    '062db6439f09b0ed912ab690b8f3dc30e2d64344961d5d9f3bb1595a486b1671',
    '1e7336cd25fa8f5d7b890b707eeb2aac6350fd5a03e3753fb6943138ae5172b0',
    '15fa6ed3e130551dd2c3aa18e5a101f3c8e6de0c1881e8343d09eeb89fbd779b',
    '334a3f41516c3a4436ecd18113c8d757498b5d416ca1611cd208f71e3d563838',
  ];
  assert.deepEqual(actualDigests, expectedDigests);
});
