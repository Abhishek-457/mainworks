import { test } from 'node:test';
import assert from 'node:assert/strict';
import { networkFaultHost } from '../src/merge-writer/trial-log.js';

// GY-3249: Huck's merge trials failed at next/font fetching from Google Fonts, each counted a red
// head. A failure fetching from an external host is read as the host's, not the head's.

test('e2e:trial-network-fault-not-red — the external host is read from resolver, socket and next/font failures; loopback and plain build errors are the head\'s', () => {
  assert.equal(networkFaultHost('TypeError: fetch failed\n  [cause]: Error: getaddrinfo ENOTFOUND fonts.googleapis.com'), 'fonts.googleapis.com');
  assert.equal(networkFaultHost('Error: getaddrinfo EAI_AGAIN registry.npmjs.org'), 'registry.npmjs.org');
  assert.equal(networkFaultHost('Error: connect ECONNREFUSED 142.250.72.10:443'), '142.250.72.10');
  assert.equal(networkFaultHost('Failed to fetch `Inter` from Google Fonts.'), 'fonts.googleapis.com');
  assert.equal(networkFaultHost(['Failed to compile.', '', 'src/app/layout.tsx', 'An error occurred in `next/font`.', '', 'TypeError: Cannot read properties of null (reading \'1\')'].map(line => `@hello-huck/sites:build: ${line}`).join('\n')), 'fonts.googleapis.com', 'Huck\'s turbo-prefixed next/font crash');
  assert.equal(networkFaultHost('An error occurred in `next/font`.\n\nUnknown font `Intr`'), null, 'a font the repository misnamed is the head\'s');
  assert.equal(networkFaultHost('Error: connect ECONNREFUSED 127.0.0.1:5432'), null, 'a loopback service is the build\'s own');
  assert.equal(networkFaultHost('src/index.ts(3,1): error TS2304: Cannot find name \'x\'.'), null);
});
