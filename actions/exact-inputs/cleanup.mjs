import { cleanup } from "./run.mjs";

cleanup(process.env["STATE_exact-input-root"], process.env.RUNNER_TEMP);
