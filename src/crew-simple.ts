/**
 * A plain sequential crew loop (SPEC 7) for testing, until step 09 moves it onto Omega:
 * start or resume a run, preflight, reconcile, then Scout → Builder → Gatekeeper one item at a time.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { Builder } from "./agents/builder.js";
import { Gatekeeper, type GateSonar, type GitHubPort } from "./agents/gatekeeper.js";
import { computeFanIn, Planner, prioritize } from "./agents/planner.js";
import { scan, type SonarReader } from "./agents/scout.js";
import { DEFAULT_CONFIG_PATH, loadConfig, type CrewConfig } from "./lib/config.js";
import { run } from "./lib/exec.js";
import { Git } from "./lib/git.js";
import { GitHub } from "./lib/github.js";
import { acquireLock, AlreadyRunningError, isAlive, releaseLock, type LockInfo } from "./lib/lock.js";
import { RunLog } from "./lib/log.js";
import type { ProviderFromModel } from "./lib/omega.js";
import { SonarClient, type RuleDetails } from "./lib/sonar.js";
import { CrewStateStore, ItemStore } from "./lib/state.js";
import { hms, minutesBetween, nowIso } from "./lib/time.js";
import { preflight, type Runner } from "./lib/tirion.js";
import { FINAL_STATES, type CrewState, type WorkItem } from "./lib/types.js";

export const HEARTBEAT_MS = 60_000;
/** Safety cap on Builder/Gatekeeper steps for one item in one pass. */
export const MAX_STEPS_PER_ITEM = 40;
const RULE_TEXT_CHARS = 600;
const BOLD = "\u001b[1m";
const RESET = "\u001b[0m";

export interface CrewFlags {
  hours?: number;
  maxItems?: number;
  dryRun: boolean;
  newRun: boolean;
}

export class FlagError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FlagError";
  }
}

function positiveNumber(flag: string, value: string | undefined, integer: boolean): number {
  const n = Number(value);
  if (value === undefined || !Number.isFinite(n) || n <= 0 || (integer && !Number.isInteger(n))) {
    throw new FlagError(`${flag} needs a positive ${integer ? "whole " : ""}number`);
  }
  return n;
}

/** `--hours N`, `--max-items N`, `--dry-run`, `--new-run`. */
export function parseCrewFlags(argv: readonly string[]): CrewFlags {
  const flags: CrewFlags = { dryRun: false, newRun: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") flags.dryRun = true;
    else if (arg === "--new-run") flags.newRun = true;
    else if (arg === "--hours") flags.hours = positiveNumber(arg, argv[++i], false);
    else if (arg === "--max-items") flags.maxItems = positiveNumber(arg, argv[++i], true);
    else throw new FlagError(`unknown flag ${String(arg)}`);
  }
  return flags;
}

/** What the crew reads from SonarQube: the Scout's reads, the PR gate, and rule text. */
export type CrewSonar = SonarReader & GateSonar & { ruleDetails(key: string, organization: string): Promise<RuleDetails> };

export interface CrewDeps {
  config: CrewConfig;
  /** Night Crew's repo root: `STOP`, `state/` and `runs/` live here. */
  root: string;
  sonar: CrewSonar;
  runner?: Runner;
  github?: GitHubPort;
  out?: (line: string) => void;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  heartbeatMs?: number;
  /** Stops a leftover child process. */
  kill?: (pid: number) => void;
  /** Model providers for the Planner and Verifier; tests pass a scripted model. */
  providerFromModel?: ProviderFromModel;
}

export interface CrewPaths {
  stop: string;
  lock: string;
  crew: string;
  items: string;
  state: string;
  runs: string;
}

export function crewPaths(root: string): CrewPaths {
  const r = resolve(root);
  const state = join(r, "state");
  return {
    stop: join(r, "STOP"),
    lock: join(state, "crew.lock"),
    crew: join(state, "crew.json"),
    items: join(state, "items.json"),
    state,
    runs: join(r, "runs"),
  };
}

/** `YYYY-MM-DD-HHmm` in local time. */
export function newRunId(iso: string): string {
  return `${iso.slice(0, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}`;
}

/** Rule text for briefs from `api/rules/show`, fetched once per rule. A failed lookup isn't cached. */
export function ruleTextLookup(sonar: Pick<CrewSonar, "ruleDetails">, organization: string): (rule: string) => Promise<string> {
  const cache = new Map<string, Promise<string>>();
  return (rule) => {
    const hit = cache.get(rule);
    if (hit) return hit;
    const text = sonar.ruleDetails(rule, organization).then((d) => {
      const desc = d.description.length > RULE_TEXT_CHARS ? `${d.description.slice(0, RULE_TEXT_CHARS)}…` : d.description;
      return desc ? `${d.name}. ${desc}` : d.name;
    });
    cache.set(rule, text);
    text.catch(() => cache.delete(rule));
    return text;
  };
}

export function isUnfinished(item: WorkItem): boolean {
  return item.state !== "MERGED" && !FINAL_STATES.includes(item.state);
}

/** The resume line of SPEC 7, e.g. "Resuming NC-014 at BRANCHED: discarded unfinished edits, retrying (attempt 2). …" */
export function resumeLine(opts: { item?: WorkItem; discarded: boolean; merged: number; lastHeartbeat?: string; now: string }): string {
  const parts: string[] = [];
  if (opts.item) {
    const how = opts.discarded ? "discarded unfinished edits, retrying" : "continuing";
    parts.push(`Resuming ${opts.item.id} at ${opts.item.state}: ${how} (attempt ${opts.item.attempts + 1}).`);
  } else {
    parts.push(`Resuming the run${opts.discarded ? " after discarding unfinished edits" : ""}: no item was in progress.`);
  }
  parts.push(`Skipping ${opts.merged} items already merged.`);
  if (opts.lastHeartbeat) {
    const down = Math.max(0, Math.round(minutesBetween(opts.lastHeartbeat, opts.now)));
    parts.push(`Stopped at ${hms(opts.lastHeartbeat)}, down for ${down} min.`);
  }
  return parts.join(" ");
}

function defaultKill(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

interface Ctx {
  config: CrewConfig;
  flags: CrewFlags;
  paths: CrewPaths;
  out: (line: string) => void;
  now: () => Date;
  items: ItemStore;
  crew: CrewStateStore;
  log: RunLog;
  git: Git;
  github: GitHubPort;
  sonar: CrewSonar;
  planner: Planner;
  builder: Builder;
  gatekeeper: Gatekeeper;
  /** Fan-in per target file, recomputed after each scan. */
  fanIn: Map<string, number>;
}

interface Opened {
  state: CrewState;
  log: RunLog;
  resumed: boolean;
}

function ts(config: CrewConfig, now: () => Date): string {
  return nowIso(config.timezone, now());
}

/** SPEC 7 step 3: resume an unfinished run, or end it as abandoned (`--new-run`) and start a new one. */
function openRun(deps: CrewDeps, flags: CrewFlags, store: CrewStateStore, runId: string, stale?: LockInfo): Opened {
  const { config } = deps;
  const now = deps.now ?? (() => new Date());
  const paths = crewPaths(deps.root);
  const previous = store.load();
  const unfinished = previous?.endedAt === undefined ? previous : undefined;
  const logFor = (id: string): RunLog => new RunLog(join(paths.runs, id), id, config.timezone, { now });
  let opened: Opened;
  if (unfinished && !flags.newRun) {
    const state = store.save({ ...unfinished, restarts: unfinished.restarts + 1 });
    opened = { state, log: logFor(runId), resumed: true };
  } else {
    if (unfinished) {
      logFor(unfinished.runId).event("crew", "run_end", "Run abandoned: --new-run started a fresh one.", { data: { abandoned: true } });
      store.save({ ...unfinished, endedAt: ts(config, now) });
    }
    const startedAt = ts(config, now);
    const state = store.save({
      runId,
      startedAt,
      restarts: 0,
      budgetSpentUsd: 0,
      consecutiveFailures: 0,
      nextItemNumber: previous?.nextItemNumber ?? 1,
    });
    opened = { state, log: logFor(runId), resumed: false };
    opened.log.event("crew", "run_start", `Run ${runId} started${flags.dryRun ? " (dry run)" : ""}.`, { data: { ...flags } });
  }
  if (stale) {
    const last = opened.state.lastHeartbeat ? hms(opened.state.lastHeartbeat) : "unknown";
    opened.log.event("crew", "restart_detected", `Restart detected. Last heartbeat ${last}`, { data: { oldPid: stale.pid } });
  }
  return opened;
}

/** SPEC 7 step 4: stop a Tirion or test process left over from a dead run. */
function killLeftover(ctx: Ctx, kill: (pid: number) => void): void {
  const pid = ctx.crew.load()?.childPid;
  if (pid === undefined) return;
  if (isAlive(pid)) {
    kill(pid);
    ctx.log.event("crew", "killed_leftover_child", `Stopped leftover child process ${pid} from the previous run.`, { data: { pid } });
  }
  ctx.crew.update({ childPid: undefined });
}

/** Preflight for now: Tirion (and Vortex only when `requireVortex`). The full list comes in step 12. */
async function runPreflight(ctx: Ctx, runner: Runner): Promise<boolean> {
  try {
    const res = await preflight(ctx.config.tirion.command, { requireVortex: ctx.config.requireVortex, runner });
    if (!res.vortexReady) ctx.log.event("crew", "vortex_unavailable", "Tirion Vortex is not ready; continuing without it.");
    ctx.log.event("crew", "preflight_ok", "Preflight passed.");
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    ctx.log.event("crew", "preflight_fail", `Preflight failed: ${msg}`);
    ctx.out(`Preflight failed: ${msg}`);
    return false;
  }
}

/** SPEC 7 step 6: discard a dirty target tree and move items whose PR already merged. Builder/Gatekeeper check the rest. */
async function reconcile(ctx: Ctx): Promise<boolean> {
  let discarded = false;
  if (await ctx.git.isDirty()) {
    await ctx.git.discardChanges();
    ctx.log.event("crew", "cleanup", "Discarded unfinished edits in the target tree.");
    discarded = true;
  }
  for (const item of ctx.items.list((i) => isUnfinished(i) && i.branch !== undefined)) {
    const pr = await ctx.github.findPr(item.branch ?? "");
    if (pr?.state.toUpperCase() !== "MERGED") continue;
    ctx.items.upsert({ ...item, prNumber: pr.number, prUrl: pr.url });
    ctx.items.transition(item.id, "MERGED", `PR #${pr.number} merged`, { reconcile: true });
    ctx.log.event("crew", "reconciled", `${item.id} moved from ${item.state} to MERGED: PR #${pr.number} is merged.`, { item: item.id });
  }
  return discarded;
}

function printResume(ctx: Ctx, discarded: boolean): void {
  const lastHeartbeat = ctx.crew.load()?.lastHeartbeat;
  const current = ctx.crew.load()?.currentItemId;
  const item = current === undefined ? undefined : ctx.items.get(current);
  const line = resumeLine({
    ...(item && isUnfinished(item) ? { item } : {}),
    discarded,
    merged: ctx.items.list({ state: ["MERGED", "VERIFIED"] }).length,
    ...(lastHeartbeat ? { lastHeartbeat } : {}),
    now: ts(ctx.config, ctx.now),
  });
  ctx.out(`${BOLD}${line}${RESET}`);
  ctx.log.event("crew", "resume", line, item ? { item: item.id } : {});
}

/** One heartbeat: `lastHeartbeat` in crew.json plus a `heartbeat` event. */
export function heartbeat(ctx: Pick<Ctx, "config" | "now" | "crew" | "items" | "log">): void {
  const state = ctx.crew.update({ lastHeartbeat: ts(ctx.config, ctx.now) });
  const item = state.currentItemId === undefined ? undefined : ctx.items.get(state.currentItemId);
  const msg = item ? `Working on ${item.id} at ${item.state}.` : "Idle between items.";
  ctx.log.event("crew", "heartbeat", msg, item ? { item: item.id, data: { state: item.state } } : {});
}

function stopReason(ctx: Ctx, processed: number): string | null {
  if (existsSync(ctx.paths.stop)) {
    ctx.log.event("crew", "stop_file", "STOP file found: finishing the run.");
    return "STOP file";
  }
  const started = ctx.crew.load()?.startedAt;
  const hours = ctx.flags.hours ?? ctx.config.maxHours;
  if (started !== undefined && minutesBetween(started, ts(ctx.config, ctx.now)) >= hours * 60) return `${hours} h limit reached`;
  if (ctx.flags.maxItems !== undefined && processed >= ctx.flags.maxItems) return `--max-items ${ctx.flags.maxItems} reached`;
  return null;
}

/** The resumed item first, then QUEUED or unfinished items in priority order. */
function nextItem(ctx: Ctx, seen: ReadonlySet<string>): WorkItem | undefined {
  const current = ctx.crew.load()?.currentItemId;
  const candidates = ctx.items.list((i) => isUnfinished(i) && !seen.has(i.id));
  return candidates.find((i) => i.id === current) ?? prioritize(candidates, ctx.fanIn)[0];
}

async function stepOnce(ctx: Ctx, item: WorkItem): Promise<WorkItem> {
  return Gatekeeper.handles(item.state) ? ctx.gatekeeper.step(item.id) : ctx.builder.step(item.id);
}

/** Run Builder and Gatekeeper steps until the item is done, stops moving, or a STOP file appears. */
async function processItem(ctx: Ctx, id: string): Promise<WorkItem | undefined> {
  ctx.crew.update({ currentItemId: id });
  let item = ctx.items.get(id);
  if (item?.state === "QUEUED") item = await ctx.planner.plan(id);
  for (let i = 0; item && isUnfinished(item) && i < MAX_STEPS_PER_ITEM; i++) {
    if (existsSync(ctx.paths.stop)) break;
    const before = item.state;
    item = await stepOnce(ctx, item);
    if (item.state === before) break;
  }
  if (item?.state === "SKIPPED") await ctx.gatekeeper.closeIfSkipped(id);
  return item;
}

async function scanSafely(ctx: Ctx): Promise<void> {
  try {
    await scan({ config: ctx.config, sonar: ctx.sonar, items: ctx.items, crew: ctx.crew, log: ctx.log, runDir: ctx.log.runDir, now: ctx.now });
  } catch (err) {
    ctx.log.event("scout", "error", `Scan failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  ctx.fanIn = fanInSafely(ctx.config.targetDir);
}

/** Fan-in for the Planner's ordering; an unreadable target gives an empty map (ordering falls back to id). */
function fanInSafely(targetDir: string): Map<string, number> {
  try {
    return computeFanIn(targetDir);
  } catch {
    return new Map();
  }
}

async function loop(ctx: Ctx): Promise<string> {
  await scanSafely(ctx);
  const seen = new Set<string>();
  for (;;) {
    const stop = stopReason(ctx, seen.size);
    if (stop) return stop;
    const next = nextItem(ctx, seen);
    if (!next) return "queue empty";
    seen.add(next.id);
    try {
      const done = await processItem(ctx, next.id);
      if (done?.state === "MERGED") await scanSafely(ctx);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.log.event("crew", "error", `${next.id} stopped with an error: ${msg}`, { item: next.id });
    }
  }
}

function buildCtx(deps: CrewDeps, flags: CrewFlags, opened: Opened, crew: CrewStateStore): Ctx {
  const { config } = deps;
  const runner = deps.runner ?? run;
  const paths = crewPaths(deps.root);
  const now = deps.now ?? (() => new Date());
  const items = new ItemStore(paths.items, config.timezone).load();
  const github = deps.github ?? new GitHub(config, { runner, cwd: config.targetDir });
  const common = { config, items, crew, stateDir: paths.state, runner, log: opened.log, dryRun: flags.dryRun };
  const sleep = deps.sleep ? { sleep: deps.sleep } : {};
  const models = deps.providerFromModel ? { providerFromModel: deps.providerFromModel } : {};
  const ruleText = ruleTextLookup(deps.sonar, config.sonar.organization);
  return {
    config,
    flags,
    paths,
    out: deps.out ?? ((line) => console.log(line)),
    now,
    items,
    crew,
    log: opened.log,
    git: new Git(config, { runner }),
    github,
    sonar: deps.sonar,
    planner: new Planner({ config, items, crew, stateDir: paths.state, log: opened.log, ruleText, ...models }),
    builder: new Builder({ ...common, ...sleep, github, ruleText }),
    gatekeeper: new Gatekeeper({ ...common, ...sleep, ...models, github, sonar: deps.sonar, now: () => now().getTime() }),
    fanIn: new Map(),
  };
}

function takeLock(deps: CrewDeps, paths: CrewPaths, runId: string): { stale?: LockInfo } | string {
  try {
    const { stale } = acquireLock(paths.lock, runId, deps.config.timezone);
    return stale ? { stale } : {};
  } catch (err) {
    if (err instanceof AlreadyRunningError) return `${err.message}. Refusing to start a second crew.`;
    throw err;
  }
}

/** Start or resume a run (SPEC 7) and work until it ends. Returns the exit code. */
export async function runCrew(flags: CrewFlags, deps: CrewDeps): Promise<number> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const paths = crewPaths(deps.root);
  if (existsSync(paths.stop)) {
    out("A STOP file exists: remove STOP to start.");
    return 1;
  }
  const store = new CrewStateStore(paths.crew);
  const previous = store.load();
  const now = deps.now ?? (() => new Date());
  const resumeId = previous?.endedAt === undefined && !flags.newRun ? previous?.runId : undefined;
  const runId = resumeId ?? newRunId(ts(deps.config, now));
  const lock = takeLock(deps, paths, runId);
  if (typeof lock === "string") {
    out(lock);
    return 1;
  }
  const timer = { id: undefined as NodeJS.Timeout | undefined };
  try {
    const opened = openRun(deps, flags, store, runId, lock.stale);
    const ctx = buildCtx(deps, flags, opened, store);
    killLeftover(ctx, deps.kill ?? defaultKill);
    if (!(await runPreflight(ctx, deps.runner ?? run))) return 1;
    const discarded = await reconcile(ctx);
    if (opened.resumed) printResume(ctx, discarded);
    timer.id = setInterval(() => heartbeat(ctx), deps.heartbeatMs ?? HEARTBEAT_MS);
    timer.id.unref();
    const reason = await loop(ctx);
    clearInterval(timer.id);
    ctx.log.event("crew", "run_end", `Run ${runId} ended: ${reason}.`, { data: { reason } });
    store.update({ endedAt: ts(deps.config, now), currentItemId: undefined });
    return 0;
  } finally {
    if (timer.id) clearInterval(timer.id);
    releaseLock(paths.lock);
  }
}

/** `crew` subcommand: real config, SonarQube client and processes. */
export async function crewMain(argv: readonly string[], root = process.cwd(), configPath = DEFAULT_CONFIG_PATH): Promise<number> {
  const flags = parseCrewFlags(argv);
  const config = loadConfig(resolve(root, configPath));
  const sonar = new SonarClient(config.sonar.baseUrl, process.env.SONAR_TOKEN);
  return runCrew(flags, { config, root, sonar });
}
