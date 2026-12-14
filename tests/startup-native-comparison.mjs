// node tests/startup-native-comparison.mjs <candidate.exe> <round directory>
// Same custom-protocol,native-startup binary on both sides. Observation only.
// Shared non-desktop checks: node tests/startup-continuity-bench.mjs --self-test
import { nativeComparison } from './startup-continuity-bench.mjs';

try {
  process.exitCode = nativeComparison(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
