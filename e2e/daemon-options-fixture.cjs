const fs = require('node:fs'), ts = require('typescript'), assert = require('node:assert/strict');
assert.match(fs.readFileSync('tests/helpers/daemon-options.ts', 'utf8'), /export function daemonOptionsFixture/);
const pending = [];
let calls = 0;
for (const file of fs.readdirSync('tests', { recursive: true }).filter(f => f.endsWith('.ts'))) {
  const source = ts.createSourceFile(file, fs.readFileSync('tests/' + file, 'utf8'), 99, true);
  (function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(source) === 'runDaemon') {
      let options = node.arguments[3];
      while (options && (ts.isAsExpression(options) || ts.isParenthesizedExpression(options) || ts.isSatisfiesExpression(options))) options = options.expression;
      if (options && ts.isObjectLiteralExpression(options) && options.getText(source).includes('\n')) pending.push(file);
      if (options && ts.isCallExpression(options) && options.expression.getText(source) === 'daemonOptionsFixture') calls++;
    }
    ts.forEachChild(node, visit);
  })(source);
}
assert.deepEqual(pending, []);
assert.equal(calls, 17);
