/**
 * `npm run log:check -- runs/<run-id> [--min-hours 6] [--max-gap <m>]` (SPEC 8.4). The logic is in `src/lib/logcheck.ts`;
 * this file only wires argv, the config path and the exit code.
 */
import { resolve } from "node:path";
import { LogCheckFlagError, parseLogCheckFlags, runLogCheck } from "../src/lib/logcheck.js";

try {
  const flags = parseLogCheckFlags(process.argv.slice(2));
  process.exitCode = runLogCheck(flags, resolve(process.cwd(), "config", "crew.config.json"), (line) => console.log(line));
} catch (err) {
  if (!(err instanceof LogCheckFlagError)) throw err;
  console.error(`log:check: ${err.message}`);
  process.exitCode = 2;
}
