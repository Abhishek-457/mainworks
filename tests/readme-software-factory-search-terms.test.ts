import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// GY-5545: people search GitHub and the web for an "AI software factory"; the README's opening, headings,
// image alt texts and package.json say it in those words, without growing the README or dropping any image or section.
const root = new URL('..', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const images = ['hero.gif', 'work.png', 'change.png', 'lead.png', 'map-3d.png', 'map-2d.png', 'feature-coverage.png', 'overview.png', 'pipeline.svg'];

test('unit:readme-software-factory-search-terms — README opening, headings and alt texts and package.json name Mainworks an open-source AI software factory', () => {
  // #6007: the V2 README is README-v2.md once the V3 landing page takes the root.
  const readme = read('README-v2.md');
  const words = readme.trim().split(/\s+/);
  assert.ok(words.length <= 876, `README is no longer than on the base (876 words): ${words.length}`);

  const opening = words.slice(0, 60).join(' ').toLowerCase();
  for (const term of ['open-source ai software factory', 'autonomous coding agents', 'claude code', 'codex', 'gemini', 'self-hosted']) {
    assert.ok(opening.includes(term), `the first 60 words say ${term}`);
  }

  const terms = ['software factory', 'ai coding agents', 'code map'];
  const carries = (text: string) => terms.some(term => text.toLowerCase().includes(term));
  const headings = [...readme.matchAll(/^## (.+)$/gm)].map(match => match[1]!);
  assert.equal(headings.length, 11, 'the README keeps its eleven sections');
  // GY-5668: the owner's 'Why not just Claude Code or Codex?' replaced 'Why a software factory', so a heading naming an agent counts too.
  const headingTerms = [...terms, 'claude code', 'codex'];
  assert.ok(headings.filter(heading => headingTerms.some(term => heading.toLowerCase().includes(term))).length >= 2, `at least two headings carry a search term: ${headings.join(' | ')}`);

  const alts = new Map([...readme.matchAll(/!\[([^\]]*)\]\(docs\/media\/([^)]+)\)/g)].map(match => [match[2]!, match[1]!]));
  for (const image of images) assert.ok(alts.has(image), `README keeps ${image}`);
  for (const image of ['hero.gif', 'map-3d.png', 'map-2d.png']) assert.ok(carries(alts.get(image)!), `${image} alt text carries a search term: ${alts.get(image)}`);

  const manifest = JSON.parse(read('package.json'));
  assert.ok(manifest.description.includes('open-source AI software factory'), `package.json description: ${manifest.description}`);
  for (const keyword of ['ai coding agents', 'open source', 'claude code', 'codex', 'gemini', 'self-hosted', 'code review', 'merge queue', 'autonomous',
    'software factory', 'ai software factory', 'multi-agent', 'autonomous coding agents', 'devops']) {
    assert.ok(manifest.keywords.includes(keyword), `package.json keywords include ${keyword}`);
  }
  assert.equal(manifest.homepage, 'https://github.com/cryptob1/mainworks#readme');
});
