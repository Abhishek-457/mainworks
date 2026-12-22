set -eu
npm run build
npm test
node --input-type=module <<'JS'
import { strict as assert } from 'node:assert'
import { solve } from './src/solver.mjs'
const roots = coefficients => solve({coefficients,precisionBits:64}).roots
assert.deepEqual(roots(['1','-2','1']).map(r=>r.multiplicity),[2])
assert.deepEqual(roots(['1','0','1']),[])
assert.deepEqual(roots(['1','0','0','0']).map(r=>r.multiplicity),[3])
assert.equal(roots(['1','0','-2']).length,2)
JS
