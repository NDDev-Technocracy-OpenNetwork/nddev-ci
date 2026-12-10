import { pathToFileURL } from "node:url";
import { planNativeLeg } from "../../lib/pr-check.mjs";

export const main = planNativeLeg;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  try { await main(); } catch (error) { console.error(`::error::${error.message.replace(/[\r\n%]/g, " ")}`); process.exitCode = 1; }
