import { setupDisplay } from '../e2e/helpers/displaySetup';
import { loadSettings } from './harness/settings';

// The live harness uses the same private display, or the same refusal, as the
// e2e suite (VERM-154).
export default function globalSetup(): Promise<() => Promise<void>> {
  return setupDisplay(loadSettings().executable);
}
