/**
 * The crew on Omega (SPEC 2, 5, 6, 7, 11.4). Five roles defined with `agent()` and registered in one `createOmega` app.
 * Each work item runs as a durable Omega workflow with one tool step per row of SPEC 6; every step calls the existing
 * agent function, which checks reality first. Checkpoints are saved atomically per item, and a restart reconciles
 * (SPEC 7) before Omega resumes anything. Tirion runs as the Builder's Omega tool `tirion_fix`.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  AgentWorkflowRunner,
  agent,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEvent,
  type JsonObject,
  type OmegaAgent,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
  type ToolDefinition,
} from "@future-agi/omega-core";
import { Builder, type TirionRun } from "./agents/builder.js";
import { heartbeat, hourlyMetrics, writeReportSafely, type FetchLike, type ReportOptions } from "./agents/reporter.js";
import { Gatekeeper, type GateSonar, type GitHubPort } from "./agents/gatekeeper.js";
import { computeFanIn, Planner, prioritize } from "./agents/planner.js";
import {
  ALREADY_FIXED,
  analysisCovers,
  isStaleSkip,
  lastMergeOnFile,
  mergesOf,
  needsFreshness,
  refreshChanged,
  refreshedItem,
  refreshItem,
  scan,
  type FreshnessSonar,
  type ItemRefresh,
  type MergeRef,
  type SonarReader,
} from "./agents/scout.js";
import { createVerifier } from "./agents/verifier.js";
import { DEFAULT_CONFIG_PATH, loadConfig, type CrewConfig } from "./lib/config.js";
import { run } from "./lib/exec.js";
import { Git, isTransientError, type NetworkRetry } from "./lib/git.js";
import { GitHub, mergeInfoSafely } from "./lib/github.js";
import { acquireLock, AlreadyRunningError, isAlive, releaseLock, type LockInfo } from "./lib/lock.js";
import { RunLog } from "./lib/log.js";
import { recordUsage, type ProviderFromModel } from "./lib/omega.js";
import { SonarClient, type RuleDetails } from "./lib/sonar.js";
import { attemptNumber, CrewStateStore, ItemStore, readJson, writeJsonAtomic } from "./lib/state.js";
import { hms, minutesBetween, nowIso } from "./lib/time.js";
import { PreflightError, runPreflightChecks } from "./lib/preflight.js";
import { runFix, type RunFixOptions, type RunFixResult, type Runner } from "./lib/tirion.js";
import { FINAL_STATES, type CrewState, type ItemState, type WorkItem } from "./lib/types.js";

export { heartbeat } from "./agents/reporter.js";

export const HEARTBEAT_MS = 60_000;
/** Safety cap on workflow runs (passes) for one item in one go: a pass that fails an attempt starts the next one. */
export const MAX_PASSES_PER_ITEM = 10;
export const ITEM_WORKFLOW_ID = "night-crew-item";
export const FIX_WORKFLOW_ID = "night-crew-tirion-fix";
/** `budget_warning` at this share of `budgetUsd`. */
export const BUDGET_WARNING_FRACTION = 0.75;
/** A run ends when the queue stays empty this long despite rescans (SPEC 7). */
export const EMPTY_QUEUE_MINUTES = 60;
/** Longest single sleep while waiting, so a STOP file is noticed within a minute. */
export const WAIT_CHUNK_MS = 60_000;
/** After the Claude plan's quota resets, wait this much longer before rerunning Tirion. */
export const QUOTA_GRACE_MS = 2 * 60_000;
/** An item that ends with an unexpected error goes back in the queue at most this many times in a row. */
export const MAX_ERROR_RESUMES = 3;
/** While SonarQube hasn't analysed a merge yet and nothing else is queued, check again after this long. */
export const ANALYSIS_POLL_MS = 30_000;
const RULE_TEXT_CHARS = 600;
const BOLD = "\u001b[1m";
const RESET = "\u001b[0m";

// ---- flags ----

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

// ---- dependencies and paths ----

/**
 * What the crew reads from SonarQube: the Scout's reads, the PR gate, rule text, and (when present) the freshness
 * lookups for items whose file an earlier merge changed.
 */
export type CrewSonar = SonarReader &
  GateSonar & { ruleDetails(key: string, organization: string): Promise<RuleDetails> } & Partial<FreshnessSonar>;

/** The freshness lookups, bound to `sonar`, or undefined when it has none. */
export function freshnessOf(sonar: Partial<FreshnessSonar>): FreshnessSonar | undefined {
  const refreshIssue = sonar.refreshIssue?.bind(sonar);
  const lastAnalysis = sonar.lastAnalysis?.bind(sonar);
  return refreshIssue && lastAnalysis ? { refreshIssue, lastAnalysis } : undefined;
}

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
  /** Model providers for the Planner, Verifier and Reporter; tests pass a scripted model. */
  providerFromModel?: ProviderFromModel;
  /** Environment preflight reads `SONAR_TOKEN` and the provider key from, and the Reporter `DISCORD_WEBHOOK_URL` (default `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** `fetch` for the Discord post. */
  fetch?: FetchLike;
}

export interface CrewPaths {
  stop: string;
  lock: string;
  crew: string;
  items: string;
  state: string;
  runs: string;
  omega: string;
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
    omega: join(state, "omega"),
  };
}

/** `state/omega/<item-id>/checkpoint.json`: the item's latest Omega workflow checkpoint. */
export function checkpointPath(paths: Pick<CrewPaths, "omega">, id: string): string {
  return join(paths.omega, id, "checkpoint.json");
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
export function resumeLine(opts: {
  item?: WorkItem;
  maxAttempts: number;
  discarded: boolean;
  merged: number;
  lastHeartbeat?: string;
  now: string;
}): string {
  const parts: string[] = [];
  if (opts.item) {
    const how = opts.discarded ? "discarded unfinished edits, retrying" : "continuing";
    parts.push(`Resuming ${opts.item.id} at ${opts.item.state}: ${how} (attempt ${attemptNumber(opts.item, opts.maxAttempts)}).`);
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

/** The `ts` of the last line of a `run.log.jsonl`, for a crash before the first heartbeat. Undefined when unreadable. */
export function lastLogTs(file: string): string | undefined {
  if (!existsSync(file)) return undefined;
  const lines = readFileSync(file, "utf8").split("\n").filter((l) => l.trim() !== "");
  const last = lines.at(-1);
  if (last === undefined) return undefined;
  try {
    const ts = (JSON.parse(last) as { ts?: unknown }).ts;
    return typeof ts === "string" ? ts : undefined;
  } catch {
    return undefined;
  }
}

/** `runs/<run-id>/omega-trace.jsonl`: Omega's trace for the run, set as `OMEGA_TRACE_FILE` before the runtime exists. */
export function traceFile(paths: Pick<CrewPaths, "runs">, runId: string): string {
  return join(paths.runs, runId, "omega-trace.jsonl");
}

// ---- budget, model-call caps, approvals (SPEC 10) ----

export type BudgetLevel = "ok" | "warning" | "stop";

/** Where Tirion's estimated spend stands against `budgetUsd`. A budget of 0 means no budget. */
export function budgetLevel(config: Pick<CrewConfig, "budgetUsd" | "budgetStopFraction">, spentUsd: number): BudgetLevel {
  if (config.budgetUsd <= 0) return "ok";
  const share = spentUsd / config.budgetUsd;
  if (share >= config.budgetStopFraction) return "stop";
  return share >= BUDGET_WARNING_FRACTION ? "warning" : "ok";
}

type CapStore = Pick<CrewStateStore, "load" | "update">;

/**
 * The free-tier call caps: `maxModelCallsPerRun` for every model role and `maxReporterCalls` for the Reporter.
 * At a cap the role falls back (template brief, `verifier_skipped`, template report text); `model_cap_reached` is
 * logged once per cap and process.
 */
export class ModelCaps {
  private readonly logged = new Set<string>();

  constructor(
    private readonly config: Pick<CrewConfig, "maxModelCallsPerRun" | "maxReporterCalls">,
    private readonly crew: CapStore,
    private readonly log: Pick<RunLog, "event">,
  ) {}

  /** Planner and Verifier: may they call a model? */
  allows = (): boolean => {
    const used = this.crew.load()?.modelCallsUsed ?? 0;
    if (used < this.config.maxModelCallsPerRun) return true;
    return this.reached("run", `Model call cap reached (${used} of ${this.config.maxModelCallsPerRun}): templates from now on.`);
  };

  /** The Reporter: may it call its model? Template text when not. */
  allowsReporter = (): boolean => {
    if (!this.allows()) return false;
    const used = this.crew.load()?.reporterCallsUsed ?? 0;
    if (used < this.config.maxReporterCalls) return true;
    return this.reached("reporter", `Reporter call cap reached (${used} of ${this.config.maxReporterCalls}): template text from now on.`);
  };

  /** Count one Reporter model call (its tokens and the run total go through `recordUsage`). */
  recordReporterCall(): void {
    const used = this.crew.load()?.reporterCallsUsed ?? 0;
    this.crew.update({ reporterCallsUsed: used + 1 });
  }

  private reached(cap: string, msg: string): false {
    if (!this.logged.has(cap)) {
      this.logged.add(cap);
      this.log.event("crew", "model_cap_reached", msg, { data: { cap } });
    }
    return false;
  }
}

/** Fail closed: every approval request is refused at once and logged. No step ever waits for a person. */
export function failClosedApproval(log?: Pick<RunLog, "event">): (request: ToolApprovalRequest) => ToolApprovalDecision {
  return (request) => {
    const reason = `Night Crew never waits for a person: ${request.toolName} refused (${request.reason})`;
    log?.event("crew", "approval_denied", reason, { data: { tool: request.toolName } });
    return { approved: false, reason, reviewerId: "night-crew-fail-closed" };
  };
}

function defaultKill(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

// ---- roles (SPEC 5) ----

export type RoleId = "scout" | "planner" | "builder" | "gatekeeper" | "reporter";

/** One-line descriptions from SPEC 5. */
export const ROLE_DESCRIPTIONS: Readonly<Record<RoleId, string>> = {
  scout: "Finds work, measures progress, verifies merged items",
  planner: "Orders the queue and writes a brief per item",
  builder: "Fixes one item on its own branch with Tirion, tests it",
  gatekeeper: "Opens the PR, waits for checks, verifies, merges",
  reporter: "Heartbeats, hourly metrics, morning report",
};

const ROLE_NAMES: Readonly<Record<RoleId, string>> = {
  scout: "Scout",
  planner: "Planner",
  builder: "Builder",
  gatekeeper: "Gatekeeper",
  reporter: "Reporter",
};

/** One row of SPEC 6: the workflow step id, the role that acts, and the item state it handles. */
export interface ItemStep {
  id: string;
  role: "planner" | "builder" | "gatekeeper";
  state: ItemState;
}

/** The workflow's tool steps in order. REWORK sits after the gate, so a gate failure is reworked in the same pass. */
export const ITEM_STEPS: readonly ItemStep[] = [
  { id: "plan", role: "planner", state: "QUEUED" },
  { id: "branch", role: "builder", state: "PLANNED" },
  { id: "fix", role: "builder", state: "BRANCHED" },
  { id: "test", role: "builder", state: "FIXED" },
  { id: "open_pr", role: "gatekeeper", state: "TESTED" },
  { id: "gate", role: "gatekeeper", state: "PR_OPEN" },
  { id: "rework", role: "builder", state: "REWORK" },
  { id: "merge", role: "gatekeeper", state: "GATE_PASSED" },
];

export const stepToolName = (step: Pick<ItemStep, "id">): string => `item_${step.id}`;

/** The index in `ITEM_STEPS` of the step that handles `state`; -1 when no step does (MERGED and final states). */
export function stepIndexOf(state: ItemState): number {
  return ITEM_STEPS.findIndex((s) => s.state === state);
}

/**
 * The five roles. Scout, Builder and Gatekeeper act through tools (no model); Planner, Gatekeeper's Verifier and the
 * Reporter use the models in config. Every agent sets `promptCaching: false` (Gemini rejects `prompt_cache_key`).
 */
export function defineRoles(config: CrewConfig, tools: readonly ToolDefinition[]): Record<RoleId, OmegaAgent> {
  const toolsOf = (role: RoleId): ToolDefinition[] =>
    tools.filter((t) => ITEM_STEPS.some((s) => s.role === role && stepToolName(s) === t.name) || (role === "builder" && t.name === TIRION_FIX_TOOL));
  const make = (id: RoleId, instructions: string, model?: string): OmegaAgent =>
    agent({
      id,
      name: ROLE_NAMES[id],
      description: ROLE_DESCRIPTIONS[id],
      instructions,
      ...(model === undefined ? {} : { model }),
      tools: toolsOf(id),
      promptCaching: false,
    });
  return {
    scout: make("scout", "Scan SonarQube for work items and verify merged ones. Acts through code, not a model."),
    planner: make("planner", "Write a fix brief for one work item as JSON matching the brief schema.", config.models.planner),
    builder: make("builder", "Fix one item on its own branch. Every code change goes through the tirion_fix tool."),
    gatekeeper: make("gatekeeper", "Open the PR, wait for checks, verify the diff against the brief, merge.", config.models.verifier),
    reporter: make("reporter", "Write short report text from the facts given. Never invent numbers.", config.models.reporter),
  };
}

// ---- Tirion as the Builder's Omega tool ----

export const TIRION_FIX_TOOL = "tirion_fix";

/** Per-call values a tool input can't carry (a callback), set by the caller right before the Omega run. */
export interface FixSlot {
  opts?: RunFixOptions;
  result?: RunFixResult;
  error?: unknown;
}

/** `tirion_fix`: one headless Tirion run through `runFix` (exit codes, result-json, process-tree kill all unchanged). */
export function tirionFixTool(config: CrewConfig, runner: Runner, slot: FixSlot): ToolDefinition {
  return tool({
    name: TIRION_FIX_TOOL,
    description: "Run Tirion headlessly on the target repo with a brief file; returns its status, session id and summary.",
    inputSchema: { briefPath: "string" },
    execute: async ({ briefPath }: { briefPath: string }) => {
      const base: RunFixOptions = slot.opts ?? {
        cmdPrefix: config.tirion.command,
        briefPath,
        cwd: config.targetDir,
        timeoutSec: config.tirion.timeoutSec,
        vortexProject: config.sonar.targetProjectKey,
        runner,
      };
      try {
        const result = await runFix({ ...base, briefPath });
        slot.result = result;
        return JSON.parse(JSON.stringify(result)) as JsonObject;
      } catch (err) {
        slot.error = err;
        throw err;
      }
    },
  });
}

/** The Builder's Tirion workflow: input → `tirion_fix` → output. */
export function fixWorkflow(): AgentWorkflow {
  return defineWorkflow({
    id: FIX_WORKFLOW_ID,
    name: "Builder: Tirion fix",
    steps: [inputStep(), toolStep(TIRION_FIX_TOOL, TIRION_FIX_TOOL, { arguments: { briefPath: "{{input.briefPath}}" } }), outputStep()],
  }).workflow;
}

/** A `Builder` fixer that runs `runFix` as Omega's `tirion_fix` tool. */
export function omegaFixer(runner: AgentWorkflowRunner, slot: FixSlot): (opts: RunFixOptions) => Promise<RunFixResult> {
  const workflow = fixWorkflow();
  return async (opts) => {
    slot.opts = opts;
    slot.result = undefined;
    slot.error = undefined;
    try {
      const out = await runner.run(workflow, { input: { briefPath: opts.briefPath } });
      if (out.status === "succeeded" && slot.result) return slot.result;
      if (slot.error !== undefined) throw slot.error;
      throw new Error(`Omega ${TIRION_FIX_TOOL} run ended ${out.status}${firstStepError(out) ? `: ${firstStepError(out)}` : ""}`);
    } finally {
      slot.opts = undefined;
    }
  };
}

export function firstStepError(out: AgentWorkflowRunOutput): string | undefined {
  return out.steps.find((s) => s.status === "failed" && s.error !== undefined)?.error;
}

/** Omega's "indeterminate" outcome: a journaled step was started but not finished, so Omega won't run it again. */
export function isIndeterminate(out: AgentWorkflowRunOutput): boolean {
  if (out.status !== "failed") return false;
  const texts = [out.statusReason ?? "", ...out.steps.map((s) => s.error ?? "")];
  return texts.some((t) => t.toLowerCase().includes("indeterminate"));
}

// ---- one durable workflow per item ----

/** What `state/omega/<item-id>/checkpoint.json` holds. */
export interface SavedCheckpoint {
  workflowId: string;
  itemId: string;
  workflowRunId: string;
  checkpoint: AgentWorkflowCheckpoint;
  /** Tirion's run while it works on the item; cleared when Tirion ends, so one left over was cut by a kill. */
  tirionRun?: TirionRun;
}

/** The file as saved; it may hold only `tirionRun` when Tirion started before Omega's first checkpoint. */
type CheckpointFile = Partial<SavedCheckpoint>;

function readCheckpointFile(file: string): CheckpointFile | undefined {
  return readJson<CheckpointFile | undefined>(file, undefined);
}

/** The saved workflow checkpoint, or undefined when there is none (a file holding only a Tirion session counts as none). */
export function readCheckpoint(file: string): SavedCheckpoint | undefined {
  const saved = readCheckpointFile(file);
  return saved?.checkpoint === undefined ? undefined : (saved as SavedCheckpoint);
}

/** Save (or, with null, clear) the item's Tirion run in its checkpoint file, keeping the rest. */
export function saveTirionRun(file: string, itemId: string, run: TirionRun | null): void {
  const saved = readCheckpointFile(file);
  if (run === null) {
    if (saved?.tirionRun === undefined) return;
    // JSON drops the undefined field.
    writeJsonAtomic(file, { ...saved, tirionRun: undefined });
    return;
  }
  writeJsonAtomic(file, { ...(saved ?? { itemId }), tirionRun: run });
}

/** The Tirion run a kill cut short (still saved in the checkpoint), cleared so it's counted once. */
export function takeCutRun(file: string): TirionRun | undefined {
  const cut = readCheckpointFile(file)?.tirionRun;
  if (cut !== undefined) saveTirionRun(file, "", null);
  return cut;
}

/** The item workflow: input → one tool step per SPEC 6 row → output. */
export function itemWorkflow(): AgentWorkflow {
  return defineWorkflow({
    id: ITEM_WORKFLOW_ID,
    name: "Night Crew item",
    steps: [
      inputStep(),
      ...ITEM_STEPS.map((s) => toolStep(s.id, stepToolName(s), { arguments: { itemId: "{{input.itemId}}" } })),
      outputStep(),
    ],
  }).workflow;
}

/**
 * Why a saved checkpoint can't be resumed for the item as reconciled, or null when it can. Resuming starts at the first
 * step the checkpoint hasn't completed, so it disagrees when the item's real state belongs to an earlier step.
 */
export function checkpointProblem(saved: SavedCheckpoint, item: WorkItem): string | null {
  if (saved.workflowId !== ITEM_WORKFLOW_ID || saved.itemId !== item.id) return `the checkpoint belongs to ${saved.workflowId}/${saved.itemId}`;
  const done = new Set(saved.checkpoint.completedNodeIds);
  const resumeAt = ITEM_STEPS.findIndex((s) => !done.has(s.id));
  const at = resumeAt === -1 ? ITEM_STEPS.length : resumeAt;
  const row = stepIndexOf(item.state);
  if (row !== -1 && row < at) {
    const next = ITEM_STEPS[at]?.id ?? "the end";
    return `the checkpoint resumes at ${next} but ${item.id} is at ${item.state}`;
  }
  return null;
}

/** What the step tools saw during one workflow pass. */
interface Pass {
  /** step id → the state its agent function returned. */
  acted: Map<string, ItemState>;
  stopped: boolean;
  error?: unknown;
}

/** Ends the whole run cleanly with `reason` (an exhausted quota that outlasts the run, or STOP while waiting for it). */
export class CrewEnd extends Error {
  constructor(readonly reason: string) {
    super(`run ends: ${reason}`);
    this.name = "CrewEnd";
  }
}

class StopRequested extends Error {
  constructor() {
    super("STOP file found: not starting the next step");
    this.name = "StopRequested";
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
  runner: Runner;
  github: GitHubPort;
  sonar: CrewSonar;
  planner: Planner;
  builder: Builder;
  gatekeeper: Gatekeeper;
  team: Team;
  /** Fan-in per target file, recomputed after each scan. */
  fanIn: Map<string, number>;
  pass: Pass;
  sleep: (ms: number) => Promise<void>;
  loop: LoopState;
  /** What the Reporter needs besides the run dir and items. */
  report: Omit<ReportOptions, "items" | "trigger">;
}

/** What the loop remembers between items (SPEC 10). */
interface LoopState {
  budgetWarned: boolean;
  /** Clock ms of the last Scout scan. */
  lastScanAt?: number;
  /** Clock ms when the last item started, for `minMinutesPerItem`. */
  lastItemAt?: number;
  /** Time waited with an empty queue, reset when work turns up. */
  idleMs: number;
  /** An hourly metrics snapshot is being taken. */
  metricsBusy?: boolean;
  /** Item id → unexpected errors in a row; cleared when the item gets through a turn without one. */
  errorStreaks: Map<string, number>;
  /** Errored items, and items waiting for SonarQube to analyse a merge, that let one other item go first. */
  held: Set<string>;
  /** `waitKey` → clock ms when the item started waiting for SonarQube to analyse that merge to its file. */
  analysisWaits: Map<string, number>;
  /** The analysed commit the crew last fetched for, so that waiting for it doesn't fetch on every poll. */
  fetchedFor?: string;
}

interface Team {
  roles: Record<RoleId, OmegaAgent>;
  runtime: AgentWorkflowRunner["runtime"];
  workflow: AgentWorkflow;
}

function newPass(): Pass {
  return { acted: new Map(), stopped: false };
}

/** Run the agent function for one SPEC 6 row. Leaves other states alone; refuses to start a step once STOP exists. */
async function runStep(ctx: Ctx, step: ItemStep, id: string): Promise<WorkItem> {
  const item = ctx.items.get(id);
  if (!item) throw new Error(`unknown item ${id}`);
  if (item.state !== step.state) return item;
  if (existsSync(ctx.paths.stop)) {
    ctx.pass.stopped = true;
    throw new StopRequested();
  }
  try {
    let after: WorkItem;
    if (step.role === "planner") after = await ctx.planner.plan(id);
    else if (step.role === "builder") after = await ctx.builder.step(id);
    else after = await ctx.gatekeeper.step(id);
    ctx.pass.acted.set(step.id, after.state);
    return after;
  } catch (err) {
    ctx.pass.error = err;
    throw err;
  }
}

function stepTool(ctx: Ctx, step: ItemStep): ToolDefinition {
  return tool({
    name: stepToolName(step),
    description: `${ROLE_NAMES[step.role]}: the ${step.id} step for an item in ${step.state} (SPEC 6). Checks reality first.`,
    inputSchema: { itemId: "string" },
    execute: async ({ itemId }: { itemId: string }) => {
      const item = await runStep(ctx, step, itemId);
      return { itemId, state: item.state };
    },
  });
}

function createTeam(ctx: Omit<Ctx, "team">, runner: Runner, slot: FixSlot): Team {
  const full = ctx as Ctx;
  const tools = [...ITEM_STEPS.map((s) => stepTool(full, s)), tirionFixTool(ctx.config, runner, slot)];
  const roles = defineRoles(ctx.config, tools);
  const app = createOmega({ agents: Object.values(roles), tools, approveTool: failClosedApproval(ctx.log) });
  return { roles, runtime: app.runtime, workflow: itemWorkflow() };
}

function roleSpecs(team: Team): OmegaAgent["spec"][] {
  return Object.values(team.roles).map((r) => r.spec);
}

function recordRunId(ctx: Ctx, id: string, runId: string): void {
  const item = ctx.items.get(id);
  if (!item || item.omegaRunIds.includes(runId)) return;
  ctx.items.upsert({ ...item, omegaRunIds: [...item.omegaRunIds, runId] });
}

/** The runner for one item: on each checkpoint, save `{ workflowRunId, checkpoint }` atomically before going on (recipe 39). */
function itemRunner(ctx: Ctx, id: string): AgentWorkflowRunner {
  const file = checkpointPath(ctx.paths, id);
  const onEvent = (event: AgentWorkflowStreamEvent): void => {
    if (event.path !== undefined && event.path.length > 0) return;
    if (event.kind === "workflow.started") recordRunId(ctx, id, event.workflowRunId);
    if (event.kind !== "workflow.checkpointed" || !event.checkpoint) return;
    recordRunId(ctx, id, event.workflowRunId);
    const tirionRun = readCheckpointFile(file)?.tirionRun;
    const saved: SavedCheckpoint = {
      workflowId: event.workflowId,
      itemId: id,
      workflowRunId: event.workflowRunId,
      checkpoint: event.checkpoint,
      ...(tirionRun === undefined ? {} : { tirionRun }),
    };
    writeJsonAtomic(file, saved);
  };
  return new AgentWorkflowRunner({ runtime: ctx.team.runtime, agents: roleSpecs(ctx.team), journal: false, onEvent });
}

function logNewRun(ctx: Ctx, id: string, reason: string, old?: string): void {
  ctx.log.event("crew", "omega_new_run", `Starting a new Omega run for ${id}: ${reason}.`, { item: id, data: { oldRunId: old ?? null } });
}

/** Resume the saved run, or explain why not. A throw or an indeterminate outcome means: start a new run. */
async function tryResume(ctx: Ctx, runner: AgentWorkflowRunner, saved: SavedCheckpoint): Promise<AgentWorkflowRunOutput | string> {
  const next = ITEM_STEPS.find((s) => !saved.checkpoint.completedNodeIds.includes(s.id))?.id ?? "output";
  ctx.log.event("crew", "omega_resume", `Resuming ${saved.itemId}'s Omega run ${saved.workflowRunId} at ${next}.`, {
    item: saved.itemId,
    data: { workflowRunId: saved.workflowRunId, superstep: saved.checkpoint.superstep, phase: saved.checkpoint.phase },
  });
  let out: AgentWorkflowRunOutput;
  try {
    out = await runner.resume(ctx.team.workflow, { input: { itemId: saved.itemId } }, { checkpoint: saved.checkpoint });
  } catch (err) {
    return `Omega could not resume run ${saved.workflowRunId}: ${err instanceof Error ? err.message : String(err)}`;
  }
  return isIndeterminate(out) ? `Omega reports run ${saved.workflowRunId} as indeterminate` : out;
}

/** One workflow pass for the item: resume its saved checkpoint when it agrees with reality, else start a new run. */
async function runItemWorkflow(ctx: Ctx, id: string, item: WorkItem): Promise<AgentWorkflowRunOutput> {
  const runner = itemRunner(ctx, id);
  const saved = readCheckpoint(checkpointPath(ctx.paths, id));
  if (saved && saved.checkpoint.phase !== "finished") {
    const problem = checkpointProblem(saved, item);
    const resumed = problem === null ? await tryResume(ctx, runner, saved) : problem;
    if (typeof resumed !== "string") return resumed;
    logNewRun(ctx, id, resumed, saved.workflowRunId);
    ctx.pass = newPass();
  }
  return runner.run(ctx.team.workflow, { input: { itemId: id } });
}

function failureOf(ctx: Ctx, out: AgentWorkflowRunOutput): Error {
  if (ctx.pass.error instanceof Error) return ctx.pass.error;
  if (ctx.pass.error !== undefined) return new Error(String(ctx.pass.error));
  return new Error(`Omega run ${out.id} ended ${out.status}${firstStepError(out) ? `: ${firstStepError(out)}` : ""}`);
}

/** Whether another pass could move the item: its state's step didn't just leave it where it is. */
function worthAnotherPass(ctx: Ctx, historyBefore: number, after: WorkItem | undefined): boolean {
  if (!after || !isUnfinished(after) || after.history.length === historyBefore) return false;
  const row = ITEM_STEPS[stepIndexOf(after.state)];
  return row !== undefined && ctx.pass.acted.get(row.id) !== after.state;
}

/** Run workflow passes until the item is done, stops moving, or a STOP file appears. */
async function processItem(ctx: Ctx, id: string): Promise<WorkItem | undefined> {
  ctx.crew.update({ currentItemId: id });
  for (let i = 0; i < MAX_PASSES_PER_ITEM; i++) {
    const before = ctx.items.get(id);
    if (!before || !isUnfinished(before) || existsSync(ctx.paths.stop)) break;
    // A number, not the array: the store's transitions append to the same history array.
    const historyBefore = before.history.length;
    ctx.pass = newPass();
    const out = await runItemWorkflow(ctx, id, before);
    if (out.status !== "succeeded") {
      if (ctx.pass.stopped) break;
      throw failureOf(ctx, out);
    }
    if (!worthAnotherPass(ctx, historyBefore, ctx.items.get(id))) break;
  }
  const item = ctx.items.get(id);
  if (item?.state === "SKIPPED") await ctx.gatekeeper.closeIfSkipped(id);
  return item;
}

// ---- the run (SPEC 7) ----

interface Opened {
  state: CrewState;
  log: RunLog;
  resumed: boolean;
}

function ts(config: CrewConfig, now: () => Date): string {
  return nowIso(config.timezone, now());
}

function restartMessage(lastHeartbeat: string | undefined, lastSeen: string | undefined): string {
  if (lastHeartbeat) return `Restart detected. Last heartbeat ${hms(lastHeartbeat)}`;
  return lastSeen ? `Restart detected. Last heartbeat unknown; last log line ${hms(lastSeen)}` : "Restart detected. Last heartbeat unknown";
}

/** SPEC 7 step 3: resume an unfinished run, or end it as abandoned (`--new-run`) and start a new one. */
function openRun(deps: CrewDeps, flags: CrewFlags, store: CrewStateStore, runId: string, restart: { stale?: LockInfo; lastSeen?: string }): Opened {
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
  if (restart.stale && opened.resumed) {
    const msg = restartMessage(opened.state.lastHeartbeat, restart.lastSeen);
    opened.log.event("crew", "restart_detected", msg, { data: { oldPid: restart.stale.pid } });
  } else if (restart.stale) {
    // A new run (`--new-run`, or nothing to resume) is not a restart of anything: the dead crew's lock is just cleared.
    const msg = `Cleared a stale lock left by dead process ${restart.stale.pid}.`;
    opened.log.event("crew", "stale_lock_cleared", msg, { data: { oldPid: restart.stale.pid } });
  }
  return opened;
}

/** A Tirion run a kill cut short: the item it worked on, the attempt it used, and its session id when Tirion had reported it. */
export interface CutAttempt {
  itemId: string;
  attempt: number;
  sessionId?: string;
  /** The cut run was the item's last allowed attempt (or its branch was already published): it is now SKIPPED. */
  skipped?: boolean;
}

/**
 * `Builder.failedAttempt`'s rules for a run a kill cut: SKIPPED at `maxAttemptsPerItem` or once the branch is published
 * (a PR exists or the item is in REWORK). Returns the skip reason, or null to retry.
 */
export function cutSkipReason(item: WorkItem, attempts: number, maxAttempts: number): string | null {
  const base = `Tirion run cut by a restart (attempt ${attempts})`;
  if (attempts >= maxAttempts) return `${base}, the last of ${maxAttempts}`;
  if (item.prNumber !== undefined || item.state === "REWORK") return `${base} after the branch was published`;
  return null;
}

/**
 * The Tirion run the dead process was in the middle of, if any (still saved in the current item's checkpoint). The cut
 * run counts as an attempt, so the rerun shows up as the next attempt (SPEC 7's "retrying (attempt 2)"), and its
 * session id is kept with the item's other sessions. At the attempt cap (or once published) the item is SKIPPED, as
 * `Builder.failedAttempt` would do.
 */
export function takeCutAttempt(ctx: Pick<Ctx, "crew" | "items" | "paths" | "config" | "log">): CutAttempt | undefined {
  const itemId = ctx.crew.load()?.currentItemId;
  if (itemId === undefined) return undefined;
  const cut = takeCutRun(checkpointPath(ctx.paths, itemId));
  const item = ctx.items.get(itemId);
  if (cut === undefined || !item || !isUnfinished(item)) return undefined;
  const { sessionId } = cut;
  const known = sessionId === undefined || item.tirionSessionIds.includes(sessionId);
  const sessions = known ? item.tirionSessionIds : [...item.tirionSessionIds, sessionId];
  const attempts = item.attempts + 1;
  const cutAttempt: CutAttempt = { itemId, attempt: attempts, ...(sessionId === undefined ? {} : { sessionId }) };
  const reason = cutSkipReason(item, attempts, ctx.config.maxAttemptsPerItem);
  if (reason === null) {
    ctx.items.upsert({ ...item, attempts, tirionSessionIds: sessions });
    return cutAttempt;
  }
  ctx.items.upsert({ ...item, attempts, tirionSessionIds: sessions, lastFailure: reason, skipReason: reason });
  ctx.items.transition(itemId, "SKIPPED", reason);
  ctx.log.event("crew", "skipped", `Skipped ${itemId} after ${attempts} attempt(s): ${reason}.`, {
    item: itemId,
    attempt: attempts,
    data: { reason, ...cutData(cutAttempt) },
  });
  return { ...cutAttempt, skipped: true };
}

function cutData(cut: CutAttempt | undefined): { cutAttempt?: number; tirionSessionId?: string } {
  if (!cut) return {};
  return { cutAttempt: cut.attempt, ...(cut.sessionId === undefined ? {} : { tirionSessionId: cut.sessionId }) };
}

function cutText(cut: CutAttempt | undefined): string {
  if (!cut) return "";
  return ` (Tirion${cut.sessionId === undefined ? "" : ` session ${cut.sessionId}`} on ${cut.itemId}, attempt ${cut.attempt})`;
}

/** SPEC 7 step 4: stop a Tirion or test process left over from a dead run. */
export function killLeftover(
  ctx: Pick<Ctx, "crew" | "log">,
  kill: (pid: number) => void,
  cut?: CutAttempt,
  alive: (pid: number) => boolean = isAlive,
): void {
  const pid = ctx.crew.load()?.childPid;
  if (pid === undefined) return;
  if (alive(pid)) {
    kill(pid);
    ctx.log.event("crew", "killed_leftover_child", `Stopped leftover child process ${pid} from the previous run${cutText(cut)}.`, {
      ...(cut ? { item: cut.itemId } : {}),
      data: { pid, ...cutData(cut) },
    });
  }
  ctx.crew.update({ childPid: undefined });
}

/** One Scout pass; it reads the target through the crew's git and runner. */
async function runScan(ctx: Ctx): Promise<void> {
  const { config, sonar, items, crew, log, now, git, runner } = ctx;
  await scan({ config, sonar, items, crew, log, runDir: log.runDir, now, git, runner });
}

/** The Scout's scan for preflight: errors propagate, and the loop's first scan is skipped since this one is fresh. */
async function preflightScan(ctx: Ctx): Promise<number> {
  await runScan(ctx);
  ctx.loop.lastScanAt = ctx.now().getTime();
  ctx.fanIn = fanInSafely(ctx.config.targetDir);
  return ctx.items.list(isUnfinished).length;
}

/**
 * Preflight (SPEC 10): gh, SonarQube, the provider key and the public API check always; on a new run also Tirion, a
 * clean target on `main` equal to `origin/main`, and `minQueueToStart` after a scan. Vortex is never checked. Logs `preflight_ok` or
 * `preflight_fail`; on a failure prints the reason and returns false.
 */
async function runPreflight(ctx: Ctx, runner: Runner, env: NodeJS.ProcessEnv, resumed: boolean): Promise<boolean> {
  const ports = {
    config: ctx.config,
    env,
    runner,
    sonar: ctx.sonar,
    git: ctx.git,
    scanQueue: () => preflightScan(ctx),
    note: (msg: string) => ctx.log.event("crew", "preflight_note", msg),
  };
  try {
    const res = await runPreflightChecks(ports, resumed);
    const queued = res.queued === undefined ? "" : ` ${res.queued} items queued.`;
    ctx.log.event("crew", "preflight_ok", `Preflight passed (${res.checks.join(", ")}).${queued}`, { data: { ...res, resume: resumed } });
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const check = err instanceof PreflightError ? err.check : "unexpected error";
    ctx.log.event("crew", "preflight_fail", `Preflight failed: ${msg}`, { data: { check, resume: resumed } });
    ctx.out(`Preflight failed: ${msg}. Not starting.`);
    return false;
  }
}

/** A new run that failed preflight never started: end it, so the next start is a new run with every check again. */
function endUnstartedRun(ctx: Ctx, store: CrewStateStore): void {
  ctx.log.event("crew", "run_end", `Run ${ctx.log.runId} ended: preflight failed.`, { data: { reason: "preflight failed" } });
  store.update({ endedAt: ts(ctx.config, ctx.now), currentItemId: undefined });
}

/**
 * SPEC 7 step 6, before Omega resumes anything: discard a dirty target tree and move items whose PR already merged.
 * The workflow steps check the rest of reality as they run. MERGED and final items are never looked at.
 */
export type ReconcileCtx = Pick<Ctx, "git" | "github" | "items" | "log" | "config">;

export async function reconcile(ctx: ReconcileCtx): Promise<boolean> {
  let discarded = false;
  if (await ctx.git.isDirty()) {
    await ctx.git.discardChanges();
    ctx.log.event("crew", "cleanup", "Discarded unfinished edits in the target tree.");
    discarded = true;
  }
  for (const item of ctx.items.list((i) => isUnfinished(i) && i.branch !== undefined)) await reconcileItem(ctx, item);
  return discarded;
}

/** Move one item to MERGED when its PR already merged. */
export async function reconcileItem(ctx: Omit<ReconcileCtx, "git">, item: WorkItem): Promise<void> {
  if (item.branch === undefined || !isUnfinished(item)) return;
  const pr = await ctx.github.findPr(item.branch);
  if (pr?.state.toUpperCase() !== "MERGED") return;
  // After a restart the history time of this move can be hours late: keep GitHub's merge commit and time.
  const info = await mergeInfoSafely(ctx.github, pr.number, {
    timezone: ctx.config.timezone,
    onError: (msg) => ctx.log.event("crew", "merge_info_failed", `Could not read PR #${pr.number}'s merge commit: ${msg.slice(0, 300)}`, { item: item.id, data: { level: "warn" } }),
  });
  ctx.items.upsert({ ...item, prNumber: pr.number, prUrl: pr.url, ...info });
  ctx.items.transition(item.id, "MERGED", `PR #${pr.number} merged`, { reconcile: true });
  ctx.log.event("crew", "reconciled", `${item.id} moved from ${item.state} to MERGED: PR #${pr.number} is merged.`, { item: item.id });
}

/** The resume line, printed in bold and logged as `resume` with `data.restart: true` (an error resume has `false`). */
function printResume(ctx: Ctx, discarded: boolean, lastSeen: string | undefined, cut: CutAttempt | undefined): void {
  const current = ctx.crew.load()?.currentItemId;
  const item = current === undefined ? undefined : ctx.items.get(current);
  const line = resumeLine({
    ...(item && isUnfinished(item) ? { item } : {}),
    maxAttempts: ctx.config.maxAttemptsPerItem,
    discarded,
    merged: ctx.items.list({ state: ["MERGED", "VERIFIED"] }).length,
    ...(lastSeen ? { lastHeartbeat: lastSeen } : {}),
    now: ts(ctx.config, ctx.now),
  });
  ctx.out(`${BOLD}${line}${RESET}`);
  const data = { restart: true, ...(lastSeen ? { lastSeen } : {}), ...cutData(cut) };
  ctx.log.event("crew", "resume", line, item ? { item: item.id, data } : { data });
}

/** The Reporter's minute: a heartbeat, plus a metrics snapshot when the last one is an hour old. */
function reporterTick(ctx: Ctx): void {
  heartbeat(ctx);
  if (ctx.loop.metricsBusy === true) return;
  ctx.loop.metricsBusy = true;
  const opts = { config: ctx.config, sonar: ctx.sonar, items: ctx.items, crew: ctx.crew, log: ctx.log, runDir: ctx.log.runDir, now: ctx.now };
  void hourlyMetrics(opts).finally(() => {
    ctx.loop.metricsBusy = false;
  });
}

/** The morning report (SPEC 8.3) at run_end, STOP or a crash. Never throws. */
async function morningReport(ctx: Ctx, trigger: string): Promise<void> {
  await writeReportSafely(ctx.log.runDir, { ...ctx.report, items: ctx.items.list(), trigger });
}

/** Budget check between items: `budget_warning` once at 75%, `budget_stop` at `budgetStopFraction`. */
function budgetStop(ctx: Ctx): string | null {
  const spent = ctx.crew.load()?.budgetSpentUsd ?? 0;
  const level = budgetLevel(ctx.config, spent);
  const data = { spentUsd: spent, budgetUsd: ctx.config.budgetUsd };
  if (level === "stop") {
    ctx.log.event("crew", "budget_stop", `Spent $${spent.toFixed(2)} of $${ctx.config.budgetUsd}: starting no new items.`, { data });
    return "budget stop";
  }
  if (level === "warning" && !ctx.loop.budgetWarned) {
    ctx.loop.budgetWarned = true;
    ctx.log.event("crew", "budget_warning", `Spent $${spent.toFixed(2)} of $${ctx.config.budgetUsd} (75% or more).`, { data });
  }
  return null;
}

function failureStop(ctx: Ctx): string | null {
  const streak = ctx.crew.load()?.consecutiveFailures ?? 0;
  if (streak < ctx.config.stopAfterFailures) return null;
  ctx.log.event("crew", "failure_stop", `${streak} items failed in a row: stopping the run.`, { data: { streak } });
  return `${streak} failures in a row`;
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
  return budgetStop(ctx) ?? failureStop(ctx);
}

/** Sleep up to `ms` in chunks of at most a minute, ending early when a STOP file appears. Returns the time slept. */
async function wait(ctx: Pick<Ctx, "paths" | "sleep">, ms: number): Promise<number> {
  let slept = 0;
  while (slept < ms && !existsSync(ctx.paths.stop)) {
    const chunk = Math.min(WAIT_CHUNK_MS, ms - slept);
    await ctx.sleep(chunk);
    slept += chunk;
  }
  return slept;
}

/** A failed item (SKIPPED or an error) lengthens the streak; at `pauseAfterFailures` the crew pauses `pauseMinutes`. */
async function countFailure(ctx: Ctx, id: string): Promise<void> {
  const streak = (ctx.crew.load()?.consecutiveFailures ?? 0) + 1;
  ctx.crew.update({ consecutiveFailures: streak });
  if (streak !== ctx.config.pauseAfterFailures || streak >= ctx.config.stopAfterFailures) return;
  const msg = `${streak} items failed in a row (last ${id}): pausing ${ctx.config.pauseMinutes} min.`;
  ctx.log.event("crew", "failure_pause", msg, { item: id, data: { streak, pauseMinutes: ctx.config.pauseMinutes } });
  await wait(ctx, ctx.config.pauseMinutes * 60_000);
}

/** `minMinutesPerItem`: wait until that long has passed since the previous item started. */
async function pace(ctx: Ctx): Promise<void> {
  const gap = ctx.config.minMinutesPerItem * 60_000;
  const last = ctx.loop.lastItemAt;
  if (gap > 0 && last !== undefined) {
    const left = gap - (ctx.now().getTime() - last);
    if (left > 0) await wait(ctx, left);
  }
  ctx.loop.lastItemAt = ctx.now().getTime();
}

function scanDue(ctx: Ctx): boolean {
  const last = ctx.loop.lastScanAt;
  return last === undefined || ctx.now().getTime() - last >= ctx.config.scoutIntervalMinutes * 60_000;
}

/** The resumed item first, then an item back from an error, then QUEUED or unfinished items in priority order. */
function nextItem(ctx: Ctx, seen: ReadonlySet<string>): WorkItem | undefined {
  const current = ctx.crew.load()?.currentItemId;
  const candidates = ctx.items.list((i) => isUnfinished(i) && !seen.has(i.id));
  return (
    candidates.find((i) => i.id === current) ??
    candidates.find((i) => ctx.loop.errorStreaks.has(i.id)) ??
    prioritize(candidates, ctx.fanIn)[0]
  );
}

/** Make held items eligible again, except `keep` (the item that was just held). */
function releaseHeld(ctx: Ctx, seen: Set<string>, keep?: string): void {
  for (const id of ctx.loop.held) {
    if (id === keep) continue;
    seen.delete(id);
    ctx.loop.held.delete(id);
  }
}

/** The next item; when only held items are left, they don't wait for another item. */
function pickNext(ctx: Ctx, seen: Set<string>): WorkItem | undefined {
  const next = nextItem(ctx, seen);
  if (next || ctx.loop.held.size === 0) return next;
  releaseHeld(ctx, seen);
  return nextItem(ctx, seen);
}

/** Items started but not finished (not QUEUED, not final, not MERGED), with their PR. */
export function inFlightOf(items: readonly WorkItem[]): { id: string; state: ItemState; prUrl?: string }[] {
  return items
    .filter((i) => isUnfinished(i) && i.state !== "QUEUED")
    .map((i) => ({ id: i.id, state: i.state, ...(i.prUrl === undefined ? {} : { prUrl: i.prUrl }) }));
}

/** ` Still in flight: NC-015 at GATE_PASSED (PR https://…/pull/10).`, or "" when nothing is. */
export function inFlightText(list: readonly { id: string; state: ItemState; prUrl?: string }[]): string {
  if (list.length === 0) return "";
  return ` Still in flight: ${list.map((f) => `${f.id} at ${f.state}${f.prUrl ? ` (PR ${f.prUrl})` : ""}`).join(", ")}.`;
}

/** The Scout's scan (a code-driven role). A failed scan is logged and the run goes on. */
async function scanSafely(ctx: Ctx): Promise<void> {
  try {
    await runScan(ctx);
  } catch (err) {
    ctx.log.event("scout", "error", `Scan failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  ctx.loop.lastScanAt = ctx.now().getTime();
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

/**
 * Nothing to do: rescan every `scoutIntervalMinutes` and end once the queue stayed empty for 60 minutes. A dry run
 * ends at once, since nothing it does can change what the Scout finds. Returns the end reason, or null to go on.
 */
async function idle(ctx: Ctx): Promise<string | null> {
  if (ctx.flags.dryRun) return "queue empty";
  const limit = EMPTY_QUEUE_MINUTES * 60_000;
  if (ctx.loop.idleMs >= limit) return `queue empty for ${EMPTY_QUEUE_MINUTES} min`;
  if (ctx.loop.idleMs === 0) {
    ctx.log.event("crew", "queue_empty", `Queue empty: rescanning every ${ctx.config.scoutIntervalMinutes} min for up to ${EMPTY_QUEUE_MINUTES} min.`);
  }
  ctx.loop.idleMs += await wait(ctx, Math.min(ctx.config.scoutIntervalMinutes * 60_000, limit - ctx.loop.idleMs));
  await scanSafely(ctx);
  return null;
}

/** When the run's `maxHours` (or `--hours`) are up, in clock ms; undefined without a start time. */
function runEndMs(ctx: Pick<Ctx, "crew" | "flags" | "config">): number | undefined {
  const started = ctx.crew.load()?.startedAt;
  if (started === undefined) return undefined;
  return Date.parse(started) + (ctx.flags.hours ?? ctx.config.maxHours) * 3_600_000;
}

/**
 * Tirion reported the Claude plan's quota exhausted: not a failed attempt. Wait until `resetsAt` + 2 minutes (STOP is
 * checked every minute, heartbeats go on), then let the Builder rerun the same step. Throws `CrewEnd` when the reset
 * falls after the run's end, or when STOP appears while waiting.
 */
export async function waitForQuota(
  ctx: Pick<Ctx, "crew" | "flags" | "config" | "log" | "now" | "paths" | "sleep">,
  id: string,
  result: Pick<RunFixResult, "resetsAt">,
): Promise<void> {
  const resetsAt = result.resetsAt ?? ts(ctx.config, ctx.now);
  const resumeMs = Date.parse(resetsAt) + QUOTA_GRACE_MS;
  const resumeAt = nowIso(ctx.config.timezone, new Date(resumeMs));
  const endMs = runEndMs(ctx);
  const data = { resetsAt, resumeAt };
  if (endMs !== undefined && resumeMs > endMs) {
    ctx.log.event("crew", "tirion_quota", `Claude plan quota exhausted until ${hms(resetsAt)}, after the run's end: ending the run.`, { item: id, data });
    throw new CrewEnd("quota");
  }
  ctx.log.event("crew", "tirion_quota", `Claude plan quota exhausted until ${hms(resetsAt)}: waiting until ${hms(resumeAt)}, then rerunning the step.`, {
    item: id,
    data,
  });
  await wait(ctx, resumeMs - ctx.now().getTime());
  if (existsSync(ctx.paths.stop)) {
    ctx.log.event("crew", "stop_file", "STOP file found while waiting for the quota: finishing the run.");
    throw new CrewEnd("STOP file");
  }
}

type WorkResult = { failed: boolean; end?: string };

/** An item back from an error: the reconciler checks reality first, then the item goes on from its saved state. */
async function resumeAfterError(ctx: Ctx, id: string): Promise<WorkItem | undefined> {
  const item = ctx.items.get(id);
  if (item) {
    await reconcileItem(ctx, item);
    const at = ctx.items.get(id)?.state ?? item.state;
    ctx.log.event("crew", "resume", `Resuming ${id} at ${at} after an error (attempt ${item.attempts} kept).`, { item: id, data: { state: at, restart: false } });
  }
  return processItem(ctx, id);
}

/** Work one item; says whether it failed (SKIPPED or an error) or the run must end. */
async function workOn(ctx: Ctx, id: string): Promise<WorkResult> {
  try {
    const done = ctx.loop.errorStreaks.has(id) ? await resumeAfterError(ctx, id) : await processItem(ctx, id);
    ctx.loop.errorStreaks.delete(id);
    if (done?.state === "MERGED") await scanSafely(ctx);
    return { failed: done?.state === "SKIPPED" && !isStaleSkip(done) };
  } catch (err) {
    if (err instanceof CrewEnd) return { failed: false, end: err.reason };
    return onItemError(ctx, id, err);
  }
}

/**
 * An unexpected error doesn't drop the item: it goes back in the queue in its saved state (attempts unchanged) and is
 * resumed after the next item, at most `MAX_ERROR_RESUMES` times in a row. Only a non-network error that outlasts
 * those resumes counts as a failed item.
 */
function onItemError(ctx: Ctx, id: string, err: unknown): WorkResult {
  const msg = err instanceof Error ? err.message : String(err);
  // Only a gh/git network failure is a network error; "timeout" or "504" in other text (Tirion, tests) is not.
  const network = isTransientError(err);
  const streak = (ctx.loop.errorStreaks.get(id) ?? 0) + 1;
  ctx.loop.errorStreaks.set(id, streak);
  const state = ctx.items.get(id)?.state;
  ctx.log.event("crew", "error", `${id} stopped with an error: ${msg}`, { item: id, data: { state: state ?? null, network } });
  if (streak <= MAX_ERROR_RESUMES) {
    ctx.loop.held.add(id);
    const msgBack = `${id} goes back in the queue at ${String(state)}; resuming it after the next item (${streak} of ${MAX_ERROR_RESUMES}).`;
    ctx.log.event("crew", "requeued", msgBack, { item: id, data: { state: state ?? null, resumes: streak } });
    return { failed: false };
  }
  ctx.log.event("crew", "gave_up", `${id} stopped with an error ${streak} times in a row: leaving it at ${String(state)} for this run.`, {
    item: id,
    data: { state: state ?? null, network },
  });
  return { failed: !network };
}

// ---- freshness: don't send Tirion to code an earlier merge already changed ----

type Freshness = "go" | "wait" | "skipped";

/** The Builder's re-read after a Tirion run that changed nothing, when SonarQube offers the lookups. */
function builderRefresh(sonar: CrewSonar): { refresh?: (item: WorkItem) => Promise<ItemRefresh> } {
  const fresh = freshnessOf(sonar);
  return fresh ? { refresh: (item) => refreshItem(fresh, item) } : {};
}

/**
 * Before planning an item whose file another item merged into after the scan: wait (up to `gateWaitMinutes`) for
 * SonarQube to analyse main past that merge, then re-read the finding. Closed → SKIPPED (`already fixed on main`);
 * open → its lines and message are updated for the brief. A SonarQube error lets the item go on as it is.
 */
export async function freshen(
  ctx: Pick<Ctx, "config" | "sonar" | "items" | "log" | "now" | "loop"> & { git: AncestryGit },
  item: WorkItem,
): Promise<Freshness> {
  const sonar = freshnessOf(ctx.sonar);
  const all = ctx.items.list();
  const merge = sonar && needsFreshness(item) ? lastMergeOnFile(item, all) : undefined;
  if (!sonar || merge === undefined) return "go";
  try {
    if (await mustWaitForAnalysis(ctx, sonar, item, merge, mergesOf(all))) return "wait";
    ctx.loop.analysisWaits.delete(waitKey(item, merge));
    return applyRefresh(ctx, item, await refreshItem(sonar, item), merge.mergedAt);
  } catch (err) {
    ctx.loop.analysisWaits.delete(waitKey(item, merge));
    const msg = `Could not check ${item.id} against SonarQube after a merge to ${item.file}: ${err instanceof Error ? err.message : String(err)}`;
    ctx.log.event("scout", "error", msg, { item: item.id });
    return "go";
  }
}

/** One timer per item and merge: a newer merge to the same file starts a new wait. */
function waitKey(item: WorkItem, merge: MergeRef): string {
  return `${item.id}@${merge.mergeSha ?? merge.mergedAt}`;
}

/** What the freshness check asks git. */
type AncestryGit = Pick<Git, "fetch" | "mergeBase">;

/**
 * Whether SonarQube's last analysis of main includes `merge`. When git doesn't know the analysed commit (a person merged
 * it after the last fetch), fetch once per commit and ask again; false when git still can't tell.
 */
async function mergeAnalysed(
  ctx: Pick<Ctx, "config" | "loop"> & { git: AncestryGit },
  sonar: FreshnessSonar,
  merge: MergeRef,
  merges: readonly MergeRef[],
): Promise<boolean> {
  const analysis = await sonar.lastAnalysis(ctx.config.sonar.targetProjectKey);
  if (analysis === null) return false;
  const covers = await analysisCovers(analysis, merge, merges, ctx.git);
  if (covers !== undefined || analysis.revision === undefined || ctx.loop.fetchedFor === analysis.revision) return covers === true;
  try {
    await ctx.git.fetch();
  } catch {
    // The item waits as if git didn't know the commit; the next poll fetches again.
    return false;
  }
  ctx.loop.fetchedFor = analysis.revision;
  return (await analysisCovers(analysis, merge, merges, ctx.git)) === true;
}

/** True while SonarQube's last analysis of main doesn't include `merge` and the item hasn't waited `gateWaitMinutes` for it. */
async function mustWaitForAnalysis(
  ctx: Pick<Ctx, "config" | "log" | "now" | "loop"> & { git: AncestryGit },
  sonar: FreshnessSonar,
  item: WorkItem,
  merge: MergeRef,
  merges: readonly MergeRef[],
): Promise<boolean> {
  if (await mergeAnalysed(ctx, sonar, merge, merges)) return false;
  const { mergedAt } = merge;
  const nowMs = ctx.now().getTime();
  const since = ctx.loop.analysisWaits.get(waitKey(item, merge));
  const data = { file: item.file, mergedAt, ...(merge.mergeSha === undefined ? {} : { mergeSha: merge.mergeSha }) };
  if (since === undefined) {
    ctx.loop.analysisWaits.set(waitKey(item, merge), nowMs);
    const msg = `${item.id} waits for SonarQube to analyse the merge to ${item.file} at ${hms(mergedAt)}; working on other items meanwhile.`;
    ctx.log.event("scout", "analysis_wait", msg, { item: item.id, data });
    return true;
  }
  if (nowMs - since < ctx.config.gateWaitMinutes * 60_000) return true;
  const msg = `SonarQube still hasn't analysed the merge to ${item.file} after ${ctx.config.gateWaitMinutes} min; re-reading ${item.id} anyway.`;
  ctx.log.event("scout", "analysis_wait_timeout", msg, { item: item.id, data: { ...data, level: "warn" } });
  return false;
}

/** Skip an item SonarQube closed, or move it to the lines and message SonarQube reports now. */
function applyRefresh(ctx: Pick<Ctx, "config" | "items" | "log" | "now">, item: WorkItem, refresh: ItemRefresh, mergedAt: string): Freshness {
  const refreshedAt = ts(ctx.config, ctx.now);
  if (!refresh.open) {
    ctx.items.upsert({ ...item, refreshedAt, skipReason: ALREADY_FIXED });
    ctx.items.transition(item.id, "SKIPPED", ALREADY_FIXED);
    const msg = `${item.id} skipped: ${ALREADY_FIXED} (SonarQube closed it after the merge to ${item.file} at ${hms(mergedAt)}).`;
    ctx.log.event("scout", "skipped", msg, { item: item.id, data: { reason: ALREADY_FIXED, mergedAt } });
    return "skipped";
  }
  const changed = refreshChanged(item, refresh);
  const updated = ctx.items.upsert({ ...refreshedItem(item, refresh), refreshedAt });
  if (changed) {
    const where = updated.lines ? `${updated.file}:${updated.lines[0]}-${updated.lines[1]}` : updated.file;
    const data = { before: { lines: item.lines ?? null, message: item.message ?? null }, after: { lines: updated.lines ?? null, message: updated.message ?? null } };
    ctx.log.event("scout", "item_refreshed", `${item.id} moved after a merge: SonarQube now reports it at ${where}.`, { item: item.id, data });
  }
  return "go";
}

/**
 * The freshness check for the picked item. A waiting item is held (F1's hold/release) so another item goes first;
 * when nothing else is eligible, sleep one poll before looking again. Returns whether to work on the item now.
 */
async function readyToWork(ctx: Ctx, seen: Set<string>, item: WorkItem): Promise<boolean> {
  const fresh = await freshen(ctx, item);
  if (fresh === "go") return true;
  if (fresh === "wait") {
    ctx.loop.held.add(item.id);
    if (!nextItem(ctx, seen)) await wait(ctx, ANALYSIS_POLL_MS);
  }
  return false;
}

async function loop(ctx: Ctx): Promise<string> {
  // A new run's preflight has just scanned.
  if (ctx.loop.lastScanAt === undefined) await scanSafely(ctx);
  const seen = new Set<string>();
  // Items actually worked on, for --max-items: an item held for SonarQube's analysis doesn't count until it runs.
  const processed = new Set<string>();
  for (;;) {
    const stop = stopReason(ctx, processed.size);
    if (stop) return stop;
    if (scanDue(ctx)) await scanSafely(ctx);
    const next = pickNext(ctx, seen);
    if (!next) {
      const end = await idle(ctx);
      if (end) return end;
      continue;
    }
    ctx.loop.idleMs = 0;
    seen.add(next.id);
    if (!(await readyToWork(ctx, seen, next))) continue;
    await pace(ctx);
    processed.add(next.id);
    const worked = await workOn(ctx, next.id);
    if (worked.end !== undefined) return worked.end;
    releaseHeld(ctx, seen, next.id);
    if (worked.failed) await countFailure(ctx, next.id);
  }
}

function buildCtx(deps: CrewDeps, flags: CrewFlags, opened: Opened, crew: CrewStateStore): Ctx {
  const { config } = deps;
  const runner = deps.runner ?? run;
  const paths = crewPaths(deps.root);
  const now = deps.now ?? (() => new Date());
  const items = new ItemStore(paths.items, config.timezone).load();
  const common = { config, items, crew, stateDir: paths.state, runner, log: opened.log, dryRun: flags.dryRun };
  const sleep = deps.sleep ? { sleep: deps.sleep } : {};
  const models = deps.providerFromModel ? { providerFromModel: deps.providerFromModel } : {};
  const ruleText = ruleTextLookup(deps.sonar, config.sonar.organization);
  const sleepFn = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const network = networkRetry(paths, opened.log, crew, { sleep: sleepFn, now });
  const github = deps.github ?? new GitHub(config, { runner, cwd: config.targetDir, network });
  const slot: FixSlot = {};
  const late: { ctx?: Ctx } = {};
  const fixer = { run: (opts: RunFixOptions): Promise<RunFixResult> => Promise.reject(new Error(`Omega team not ready for ${opts.briefPath}`)) };
  const caps = new ModelCaps(config, crew, opened.log);
  const verify = createVerifier({ config, stateDir: paths.state, items, crew, ...models, modelAllowed: caps.allows });
  // Omega reads OMEGA_TRACE_FILE when the runtime is created (createTeam below).
  process.env.OMEGA_TRACE_FILE = traceFile(paths, opened.log.runId);
  const base: Omit<Ctx, "team"> = {
    config,
    flags,
    paths,
    out: deps.out ?? ((line) => console.log(line)),
    now,
    items,
    crew,
    log: opened.log,
    git: new Git(config, { runner, network }),
    runner,
    github,
    sonar: deps.sonar,
    planner: new Planner({ config, items, crew, stateDir: paths.state, log: opened.log, ruleText, ...models, modelAllowed: caps.allows }),
    builder: new Builder({
      ...common,
      ...sleep,
      git: new Git(config, { runner, dryRun: flags.dryRun, network }),
      github,
      ruleText,
      fixer: (opts) => fixer.run({ ...opts, now, timezone: config.timezone }),
      onQuota: (id, result) => waitForQuota(late.ctx ?? base, id, result),
      onTirionRun: (id, tirionRun) => saveTirionRun(checkpointPath(paths, id), id, tirionRun),
      ...builderRefresh(deps.sonar),
    }),
    gatekeeper: new Gatekeeper({ ...common, ...sleep, git: new Git(config, { runner, network }), github, sonar: deps.sonar, verify, now: () => now().getTime() }),
    fanIn: new Map(),
    pass: newPass(),
    sleep: sleepFn,
    loop: { budgetWarned: false, idleMs: 0, errorStreaks: new Map(), held: new Set(), analysisWaits: new Map() },
    report: {
      config,
      stateDir: paths.state,
      log: opened.log,
      runner,
      now,
      ...models,
      ...(deps.env ? { env: deps.env } : {}),
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      modelAllowed: caps.allowsReporter,
      onModelCall: (tokens) => {
        caps.recordReporterCall();
        recordUsage(items, crew, "", 1, tokens);
      },
    },
  };
  const team = createTeam(base, runner, slot);
  const ctx: Ctx = Object.assign(base, { team });
  fixer.run = omegaFixer(new AgentWorkflowRunner({ runtime: team.runtime, agents: roleSpecs(team), journal: false }), slot);
  late.ctx = ctx;
  return ctx;
}

/** Network retries for git and gh: STOP ends the wait, and each outage logs one `network_wait` warning. */
function networkRetry(paths: CrewPaths, log: RunLog, crew: CrewStateStore, clock: { sleep: (ms: number) => Promise<void>; now: () => Date }): NetworkRetry {
  return {
    sleep: clock.sleep,
    now: () => clock.now().getTime(),
    stopRequested: () => existsSync(paths.stop),
    onWait: (err) => {
      const id = crew.load()?.currentItemId;
      const what = err.cmd.slice(0, 3).join(" ");
      log.event("crew", "network_wait", `Network trouble on ${what}: retrying for up to 20 min. ${err.stderr.trim().slice(-200)}`, {
        ...(id === undefined ? {} : { item: id }),
        data: { level: "warn", cmd: what },
      });
    },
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

/** The later of two ISO timestamps; either may be missing. */
export function laterTs(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

/**
 * When the resumed run was last seen alive: the later of its last heartbeat and the last line of its `run.log.jsonl`.
 * A crash before the first heartbeat (of this process or of an earlier restart) leaves only the log line.
 */
export function lastSeenOf(paths: Pick<CrewPaths, "runs">, previous: CrewState | undefined, resumeId: string | undefined): string | undefined {
  if (!previous || resumeId === undefined) return undefined;
  return laterTs(previous.lastHeartbeat, lastLogTs(join(paths.runs, resumeId, "run.log.jsonl")));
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
  // Read before this process logs anything: a crash before the first heartbeat leaves only the log's last line.
  const lastSeen = lastSeenOf(paths, previous, resumeId);
  const timer = { id: undefined as NodeJS.Timeout | undefined };
  const built: { ctx?: Ctx } = {};
  try {
    const opened = openRun(deps, flags, store, runId, { ...lock, ...(lastSeen ? { lastSeen } : {}) });
    const ctx = buildCtx(deps, flags, opened, store);
    built.ctx = ctx;
    const cut = opened.resumed ? takeCutAttempt(ctx) : undefined;
    killLeftover(ctx, deps.kill ?? defaultKill, cut);
    if (!(await runPreflight(ctx, deps.runner ?? run, deps.env ?? process.env, opened.resumed))) {
      if (!opened.resumed) endUnstartedRun(ctx, store);
      return 1;
    }
    const discarded = await reconcile(ctx);
    // A PR left open by an item the cut run's skip ended is closed, as after any skip.
    if (cut?.skipped === true) await ctx.gatekeeper.closeIfSkipped(cut.itemId);
    if (opened.resumed) printResume(ctx, discarded, lastSeen, cut);
    timer.id = setInterval(() => reporterTick(ctx), deps.heartbeatMs ?? HEARTBEAT_MS);
    timer.id.unref();
    const reason = await loop(ctx);
    clearInterval(timer.id);
    const inFlight = inFlightOf(ctx.items.list());
    const data = inFlight.length > 0 ? { reason, inFlight } : { reason };
    ctx.log.event("crew", "run_end", `Run ${runId} ended: ${reason}.${inFlightText(inFlight)}`, { data });
    if (inFlight.length > 0) ctx.out(inFlightText(inFlight).trim());
    store.update({ endedAt: ts(deps.config, now), currentItemId: undefined });
    await morningReport(ctx, reason === "STOP file" ? "STOP" : "run_end");
    return 0;
  } catch (err) {
    // The crash handler: a best-effort report of the night so far, then the error goes on up.
    if (built.ctx) await morningReport(built.ctx, "crash");
    throw err;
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
