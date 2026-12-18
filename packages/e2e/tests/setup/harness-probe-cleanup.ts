/**
 * Test preload (see bunfig.toml): remove probe directories a killed earlier run
 * left behind. Best-effort; never throws into the suite. See
 * helpers/harness-probe-cleanup.ts.
 */
import { cleanupStaleHarnessProbeDirs } from "../../helpers/harness-probe-cleanup";

cleanupStaleHarnessProbeDirs();
