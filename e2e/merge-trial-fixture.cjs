const fs = require('node:fs'), ts = require('typescript'), assert = require('node:assert/strict');
assert.match(fs.readFileSync('tests/helpers/merge-writer-cycle.ts', 'utf8'), /export (?:const|function) mergeTrialRunFixture/);
const pending = [];
const config = ts.parseJsonConfigFileContent(ts.readConfigFile('tsconfig.json', ts.sys.readFile).config, ts.sys, '.');
const program = ts.createProgram(config.fileNames, config.options), checker = program.getTypeChecker();
for (const source of program.getSourceFiles().filter(f => /^tests\//.test(f.fileName) && !f.isDeclarationFile)) {
 function visit(node) { if (ts.isObjectLiteralExpression(node) && node.getText(source).includes('\n')) { const keys = checker.getTypeAtLocation(node).getProperties().map(p => p.name); if (['build', 'tests', 'durationMs', 'logTail', 'files', 'proofs'].every(k => keys.includes(k)) && !keys.includes('kind')) pending.push(source.fileName); } ts.forEachChild(node, visit); }
 visit(source);
}
assert.deepEqual(pending, []);

const files = fs.readdirSync('tests').filter(f => f.endsWith('.test.ts') && fs.readFileSync('tests/' + f, 'utf8').includes('mergeTrialRunFixture')).map(f => 'tests/' + f);
const { status } = require('node:child_process').spawnSync(process.execPath, ['--import', 'tsx', 'tests/helpers/run-tests.ts', ...files], { stdio: 'inherit' });
process.exitCode = status ?? 1;
