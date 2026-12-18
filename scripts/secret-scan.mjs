/**
 * `npm run secret-scan [-- <dir>]`: fail if anything under `runs/` (or `<dir>`) looks like a token (SPEC 10).
 * The logic is in `src/lib/secretscan.ts`; this file only wires argv and the exit code.
 */
import { resolve } from "node:path";
import { runSecretScan } from "../src/lib/secretscan.js";

process.exitCode = runSecretScan(resolve(process.cwd(), process.argv[2] ?? "runs"), (line) => console.log(line));
