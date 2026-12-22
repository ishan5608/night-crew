/**
 * `npm run verifier:eval [-- --repeat <n>] [--group <name>] [--rpm <n>] [--json <file>]`: score the real Verifier model on
 * `docs/eval/verifier-cases.json`. The logic is in `src/lib/verifiereval.ts`; this file only wires argv, the case file
 * and the exit code.
 */
import { resolve } from "node:path";
import { verifierEvalMain } from "../src/lib/verifiereval.js";

process.exitCode = await verifierEvalMain(process.argv.slice(2), resolve(process.cwd(), "docs", "eval", "verifier-cases.json"));
