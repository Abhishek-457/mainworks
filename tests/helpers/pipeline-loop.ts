// GY-3152: a loop process over a pipeline world (tests/helpers/pipeline-world.ts), for the scenario
// that replaces the loop mid-gate: it runs the real cycle every 20 ms until it is killed.
import { pipelineLoop, storeSnapshot } from './pipeline-world.js';

const where = JSON.parse(process.argv[2]!);
const { snapshot } = storeSnapshot(where.database);
const loop = pipelineLoop({ ...where, snapshot }, {
  gate: true,
  wrapMergeWriter: reads => ({ ...reads, trial: async (...args) => {
    const result = await reads.trial(...args);
    if (args[2].key === 'batch-gate' && args[8]) {
      // Complete the real checks, but leave their result pending until this process is replaced.
      // The parent observes both this signal and the persisted flight before killing us.
      process.send!({ heldTip: args[0] });
      await new Promise<void>(() => {});
    }
    return result;
  } }),
});
for (;;) {
  await loop.cycle();
  for (const line of loop.lines.splice(0)) console.error(line);
  await new Promise(resolve => setTimeout(resolve, 20));
}
