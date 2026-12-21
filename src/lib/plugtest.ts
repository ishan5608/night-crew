/**
 * The restart drill (step 11, `npm run plug-test`): start the crew in its own process group, kill the whole group at
 * random moments, restart it, then STOP it and check the run's `run.log.jsonl`. The logic lives here, behind small
 * ports, so it can be tested with fakes; `scripts/plug-test.mjs` only wires in real processes and files.
 */
import type { LogEvent } from "./types.js";

export const DEFAULT_KILLS = 3;
export const DEFAULT_MINUTES = 30;
/** Kills are at least this far apart (and the first one this long after the start). */
export const MIN_GAP_MINUTES = 4;
/** `npm run crew -- --hours 1`. */
export const CREW_HOURS = 1;
/** After a kill's target time, wait up to this long for a preferred moment before killing anyway. */
export const PREFER_WINDOW_MS = 3 * 60_000;
/** How long to wait for `run_end` after the STOP file appears (a gate wait can take 20 min). */
export const STOP_WAIT_MS = 45 * 60_000;
/** After a restart, wait up to this long for the crew to log its restart `resume` before the next kill or STOP. */
export const RESUME_WAIT_MS = 3 * 60_000;
const POLL_MS = 2_000;
const MINUTE_MS = 60_000;

/** Kill moments the drill prefers: mid-Tirion, mid-gate, right after a push. */
export const PREFERRED_EVENTS: ReadonlySet<string> = new Set(["tirion_start", "gate_wait", "pushed"]);
/** Periodic events that say nothing about where the crew is. */
const BACKGROUND_EVENTS: ReadonlySet<string> = new Set(["heartbeat", "metrics"]);
/** Events that mark a finished step: none may repeat for the same item and attempt. */
export const STEP_SUCCESS_EVENTS: ReadonlySet<string> = new Set([
  "plan_written",
  "branch_created",
  "committed",
  "tests_pass",
  "pushed",
  "pr_opened",
  "gate_pass",
  "merged",
]);

export class PlugFlagError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlugFlagError";
  }
}

export interface PlugFlags {
  kills: number;
  minutes: number;
}

function wholeNumber(flag: string, value: string | undefined, min: number): number {
  const n = Number(value);
  if (value === undefined || !Number.isInteger(n) || n < min) throw new PlugFlagError(`${flag} needs a whole number of at least ${min}`);
  return n;
}

/** `--kills <n>` (default 3) and `--minutes <m>` (default 30); the kills must fit `MIN_GAP_MINUTES` apart. */
export function parsePlugFlags(argv: readonly string[]): PlugFlags {
  const flags: PlugFlags = { kills: DEFAULT_KILLS, minutes: DEFAULT_MINUTES };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--kills") flags.kills = wholeNumber(arg, argv[++i], 1);
    else if (arg === "--minutes") flags.minutes = wholeNumber(arg, argv[++i], 1);
    else throw new PlugFlagError(`unknown flag ${String(arg)}`);
  }
  if (flags.kills * MIN_GAP_MINUTES > flags.minutes) {
    throw new PlugFlagError(`${flags.kills} kills need at least ${flags.kills * MIN_GAP_MINUTES} minutes (${MIN_GAP_MINUTES} min apart)`);
  }
  return flags;
}

/**
 * Random kill times in ms after the start: `kills` moments within `minutes`, each at least `gapMinutes` after the
 * previous one (and after the start). Uniform spare time is spread over the gaps.
 */
export function killSchedule(kills: number, minutes: number, gapMinutes: number, random: () => number): number[] {
  const spare = (minutes - kills * gapMinutes) * MINUTE_MS;
  if (spare < 0) throw new PlugFlagError(`${kills} kills don't fit in ${minutes} min`);
  const offsets = Array.from({ length: kills }, () => Math.floor(random() * spare)).sort((a, b) => a - b);
  return offsets.map((o, i) => o + (i + 1) * gapMinutes * MINUTE_MS);
}

/** The command that runs the crew: npm's own CLI under this Node when known (no `.cmd` shim, no shell), else `npm`. */
export function crewCommand(args: readonly string[], env: NodeJS.ProcessEnv, execPath: string, platform: NodeJS.Platform): string[] {
  const cli = env.npm_execpath;
  const npm = cli !== undefined && (cli.endsWith(".js") || cli.endsWith(".cjs")) ? [execPath, cli] : [platform === "win32" ? "npm.cmd" : "npm"];
  return [...npm, "run", "crew", "--", "--hours", String(CREW_HOURS), ...args];
}

/** Parse `run.log.jsonl`; lines that aren't JSON (a line cut by a kill) are dropped. */
export function parseLog(text: string): LogEvent[] {
  const events: LogEvent[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      events.push(JSON.parse(line) as LogEvent);
    } catch {
      // A partial last line.
    }
  }
  return events;
}

/** The last event that says where the crew is (heartbeats and metrics skipped). */
export function lastStepEvent(events: readonly LogEvent[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const name = events[i]?.event;
    if (name !== undefined && !BACKGROUND_EVENTS.has(name)) return name;
  }
  return undefined;
}

// ---- the log check ----

export interface Verdict {
  pass: boolean;
  reasons: string[];
}

function count(events: readonly LogEvent[], test: (e: LogEvent) => boolean): number {
  return events.filter(test).length;
}

function expectCount(reasons: string[], what: string, actual: number, expected: number): void {
  if (actual !== expected) reasons.push(`expected ${expected} ${what}, found ${actual}`);
}

const isRestartResume = (e: LogEvent): boolean => e.event === "resume" && e.data?.restart === true;

function doubleMerges(events: readonly LogEvent[]): string[] {
  const merges = new Map<string, number>();
  for (const e of events) if (e.event === "merged" && e.item !== undefined) merges.set(e.item, (merges.get(e.item) ?? 0) + 1);
  return [...merges].filter(([, n]) => n > 1).map(([item, n]) => `${item} merged ${n} times`);
}

/** A finished step logged twice for the same item and attempt. */
function repeatedSteps(events: readonly LogEvent[]): string[] {
  const seen = new Set<string>();
  const reasons: string[] = [];
  for (const e of events) {
    if (!STEP_SUCCESS_EVENTS.has(e.event) || e.item === undefined) continue;
    const key = `${e.item} ${e.event} attempt ${String(e.attempt)}`;
    if (seen.has(key)) reasons.push(`${key} logged again after it succeeded`);
    seen.add(key);
  }
  return reasons;
}

/** A Tirion run cut by a kill must be rerun as a later attempt, never under the same attempt number. */
function cutAttemptsReused(events: readonly LogEvent[]): string[] {
  const open = new Map<string, number>();
  const cut = new Map<string, number>();
  const reasons: string[] = [];
  for (const e of events) {
    if (e.event === "restart_detected") {
      for (const [item, attempt] of open) cut.set(item, attempt);
      open.clear();
    }
    if (e.item === undefined || e.attempt === undefined) continue;
    if (e.event === "tirion_end") open.delete(e.item);
    if (e.event !== "tirion_start") continue;
    const was = cut.get(e.item);
    if (was !== undefined && e.attempt <= was) reasons.push(`${e.item}: Tirion run cut at attempt ${was} was rerun as attempt ${e.attempt}`);
    cut.delete(e.item);
    open.set(e.item, e.attempt);
  }
  return reasons;
}

/**
 * This run's restarts: `restart_detected` events after `run_start`. One logged right after `run_start` came from the
 * fresh start itself (an older crew's stale lock, before `stale_lock_cleared` existed), not from a kill.
 */
export function countRunRestarts(events: readonly LogEvent[]): number {
  const start = events.findIndex((e) => e.event === "run_start");
  let n = 0;
  for (let i = start + 1; i < events.length; i++) {
    const fromStart = start !== -1 && i === start + 1;
    if (events[i]?.event === "restart_detected" && !fromStart) n++;
  }
  return n;
}

/** Check a drilled run's log against the number of kills (see step 11). */
export function checkRunLog(events: readonly LogEvent[], kills: number): Verdict {
  const reasons: string[] = [];
  expectCount(reasons, "run_start", count(events, (e) => e.event === "run_start"), 1);
  expectCount(reasons, "restart_detected (one per kill)", countRunRestarts(events), kills);
  expectCount(reasons, "restart resume (one per kill)", count(events, isRestartResume), kills);
  if (count(events, (e) => e.event === "run_end") === 0) reasons.push("no run_end in the log");
  reasons.push(...doubleMerges(events), ...repeatedSteps(events), ...cutAttemptsReused(events));
  return { pass: reasons.length === 0, reasons };
}

export function formatVerdict(v: Verdict): string {
  if (v.pass) return "PASS";
  return ["FAIL", ...v.reasons.map((r) => `- ${r}`)].join("\n");
}

// ---- the drill ----

export interface CrewChild {
  pid: number;
  exited: Promise<number | null>;
}

export interface PlugPorts {
  /** Start `npm run crew -- --hours 1 <args>` in its own process group. */
  start: (args: readonly string[]) => CrewChild;
  killGroup: (pid: number) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  random: () => number;
  /** The current run id from `state/crew.json`. */
  runId: () => string | undefined;
  /** `runs/<run-id>/run.log.jsonl`, or "" when missing. */
  readLog: (runId: string) => string;
  stopExists: () => boolean;
  /** The pid in `state/crew.lock` when that process is alive (a crew is already running), else undefined. */
  liveLockPid: () => number | undefined;
  writeStop: () => void;
  removeStop: () => void;
  out: (line: string) => void;
}

interface Running {
  child: CrewChild;
  done: boolean;
}

function track(child: CrewChild): Running {
  const running: Running = { child, done: false };
  void child.exited.then(() => {
    running.done = true;
  });
  return running;
}

function currentEvents(ports: PlugPorts): LogEvent[] {
  const id = ports.runId();
  return id === undefined ? [] : parseLog(ports.readLog(id));
}

/** Sleep until `untilMs` in short polls; false when the crew exited meanwhile. */
async function sleepUntil(ports: PlugPorts, running: Running, untilMs: number): Promise<boolean> {
  for (let left = untilMs - ports.now(); left > 0 && !running.done; left = untilMs - ports.now()) {
    await ports.sleep(Math.min(POLL_MS, left));
  }
  return !running.done;
}

/** Wait for `atMs`, then up to `PREFER_WINDOW_MS` for a preferred moment. Returns the last event, or null if the crew exited. */
async function awaitMoment(ports: PlugPorts, running: Running, atMs: number): Promise<string | null> {
  if (!(await sleepUntil(ports, running, atMs))) return null;
  const deadline = atMs + PREFER_WINDOW_MS;
  for (;;) {
    const last = lastStepEvent(currentEvents(ports)) ?? "none";
    if (running.done) return null;
    if (PREFERRED_EVENTS.has(last) || ports.now() >= deadline) return last;
    await ports.sleep(POLL_MS);
  }
}

/**
 * Wait until the restarted crew has logged restart resume number `nth` for this run, so a kill or STOP never hits it
 * mid-startup (a crew that sees STOP while starting refuses to start). Returns a failure reason or null.
 */
async function awaitResume(ports: PlugPorts, running: Running, nth: number): Promise<string | null> {
  const deadline = ports.now() + RESUME_WAIT_MS;
  for (;;) {
    if (count(currentEvents(ports), isRestartResume) >= nth) return null;
    if (running.done) return `the crew restarted after kill ${nth} exited before logging its resume`;
    if (ports.now() >= deadline) return `the crew restarted after kill ${nth} logged no resume within ${RESUME_WAIT_MS / MINUTE_MS} min`;
    await ports.sleep(POLL_MS);
  }
}

/** STOP, wait for the crew to end (killing it after `STOP_WAIT_MS`), then remove STOP. Returns a failure reason or null. */
async function stopCrew(ports: PlugPorts, running: Running): Promise<string | null> {
  ports.writeStop();
  try {
    if (await sleepUntil(ports, running, ports.now() + STOP_WAIT_MS)) {
      await ports.killGroup(running.child.pid);
      await running.child.exited;
      return `the crew didn't end within ${STOP_WAIT_MS / MINUTE_MS} min of the STOP file`;
    }
    return null;
  } finally {
    ports.removeStop();
  }
}

/** Run the drill and print PASS or FAIL with reasons. Returns the exit code (0 or 1). */
export async function runPlugTest(flags: PlugFlags, ports: PlugPorts): Promise<number> {
  if (ports.stopExists()) {
    ports.out("FAIL\n- a STOP file exists: remove it first");
    return 1;
  }
  const lockPid = ports.liveLockPid();
  if (lockPid !== undefined) {
    ports.out(`FAIL\n- a crew is already running (pid ${lockPid} in state/crew.lock): stop it first`);
    return 1;
  }
  const reasons: string[] = [];
  const start = ports.now();
  const schedule = killSchedule(flags.kills, flags.minutes, MIN_GAP_MINUTES, ports.random);
  // A fresh run, so the log holds exactly this drill; every restart is the plain command.
  let running = track(ports.start(["--new-run"]));
  let lastKill = start;
  let kills = 0;
  for (const offset of schedule) {
    const last = await awaitMoment(ports, running, Math.max(start + offset, lastKill + MIN_GAP_MINUTES * MINUTE_MS));
    if (last === null) {
      reasons.push(`the crew exited on its own before kill ${kills + 1}`);
      break;
    }
    await ports.killGroup(running.child.pid);
    await running.child.exited;
    kills++;
    lastKill = ports.now();
    ports.out(`plug-test: kill ${kills} of ${flags.kills} at ${Math.round((lastKill - start) / 1000)} s (last event ${last}); restarting.`);
    running = track(ports.start([]));
    const notResumed = await awaitResume(ports, running, kills);
    if (notResumed !== null) {
      reasons.push(notResumed);
      break;
    }
  }
  const stopped = running.done ? null : await stopCrew(ports, running);
  if (stopped !== null) reasons.push(stopped);
  const verdict = checkRunLog(currentEvents(ports), kills);
  const all = { pass: verdict.pass && reasons.length === 0, reasons: [...reasons, ...verdict.reasons] };
  ports.out(formatVerdict(all));
  return all.pass ? 0 : 1;
}
