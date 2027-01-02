/** Import this for a test that compares runs or measures small differences: every run then starts with the same, even air. */
import { setAdvanced } from "../src/sim/AdvancedSettings";

setAdvanced({ unevenAir: 0 });
