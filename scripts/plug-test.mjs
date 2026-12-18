/**
 * `npm run plug-test -- [--kills 3] [--minutes 30]`: the restart drill of step 11 (SPEC 12, 13). Makes real PRs.
 * The logic is in `src/lib/plugtest.ts`; this file only wires in real processes and files.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { killProcessGroup, startDetached } from "../src/lib/exec.js";
import { isAlive } from "../src/lib/lock.js";
import { crewCommand, parsePlugFlags, PlugFlagError, runPlugTest } from "../src/lib/plugtest.js";
import { readJson } from "../src/lib/state.js";

const root = resolve(process.cwd());
const stopFile = join(root, "STOP");
/** Safety net: a crew left running longer than this is killed (the run itself is `--hours 1`). */
const CHILD_TIMEOUT_MS = 3 * 60 * 60_000;

/** The crew started last, so Ctrl+C or a kill of the drill can take it down too. */
let current;

function readLog(runId) {
  const file = join(root, "runs", runId, "run.log.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

function liveLockPid() {
  const pid = readJson(join(root, "state", "crew.lock"), undefined)?.pid;
  return typeof pid === "number" && isAlive(pid) ? pid : undefined;
}

const ports = {
  start: (args) => {
    current = startDetached(crewCommand(args, process.env, process.execPath, process.platform), { cwd: root, timeoutMs: CHILD_TIMEOUT_MS });
    return current;
  },
  killGroup: killProcessGroup,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
  random: Math.random,
  runId: () => readJson(join(root, "state", "crew.json"), undefined)?.runId,
  readLog,
  stopExists: () => existsSync(stopFile),
  liveLockPid,
  writeStop: () => writeFileSync(stopFile, "plug-test\n"),
  removeStop: () => rmSync(stopFile, { force: true }),
  out: (line) => console.log(line),
};

/** Interrupted: kill the crew's whole group, remove STOP, and exit 1. */
async function interrupted(signal) {
  console.error(`plug-test: ${signal}: stopping the crew and exiting.`);
  if (current) await killProcessGroup(current.pid);
  rmSync(stopFile, { force: true });
  process.exit(1);
}

for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => void interrupted(signal));

try {
  process.exitCode = await runPlugTest(parsePlugFlags(process.argv.slice(2)), ports);
} catch (err) {
  if (!(err instanceof PlugFlagError)) throw err;
  console.error(`plug-test: ${err.message}`);
  process.exitCode = 2;
}
