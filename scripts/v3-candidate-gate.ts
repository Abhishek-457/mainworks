// Run from the operator-installed Mainworks release.
import { candidateGate } from '../src/daemon/v3-candidate-gate.js';

try {
  process.exitCode = await candidateGate(process.argv[2], process.env);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 75;
}
