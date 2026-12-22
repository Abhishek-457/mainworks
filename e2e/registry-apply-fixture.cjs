const fs = require('node:fs'), ts = require('typescript'), assert = require('node:assert/strict');
assert.match(fs.readFileSync('tests/helpers/registry-fixture.ts', 'utf8'), /export function registryApplyFixture/);
const pending = [];
const inline = node => node && ts.isObjectLiteralExpression(node) && node.properties.some(p => ['accounts', 'roles'].includes(p.name?.getText()) || (p.name?.getText() === 'body' && inline(p.initializer)));
for (const file of fs.readdirSync('tests').filter(f => /^[a-m].*\.test\.ts$/.test(f))) {
  const source = ts.createSourceFile(file, fs.readFileSync('tests/' + file, 'utf8'), 99, true);
  (function visit(node) {
    if (ts.isCallExpression(node)) { const at = node.arguments.findIndex(a => ts.isStringLiteralLike(a) && a.text === 'agent-registry/apply'); if (at >= 0 && node.arguments.slice(at + 1).some(inline)) pending.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`); }
    ts.forEachChild(node, visit);
  })(source);
}
assert.deepEqual(pending, []);
