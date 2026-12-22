/**
 * Builder (SPEC 5.3 and the Builder rows of section 6): PLANNED → BRANCHED → FIXED → TESTED, and REWORK → FIXED.
 * Every step checks git (and GitHub, when given) before it acts, so each step is safe to run twice.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CrewConfig } from "../lib/config.js";
import { CoverageChecker, type CoverageCheck } from "../lib/coverage.js";
import { run } from "../lib/exec.js";
import { changedLinesInside, changedLinesOutside, Git, type DiffStat } from "../lib/git.js";
import type { PullRequest } from "../lib/github.js";
import type { RunLog } from "../lib/log.js";
import { publicApiProblems } from "../lib/publicapi.js";
import { trimTrailingSlashes } from "../lib/sonar.js";
import { runFix, type RunFixOptions, type RunFixResult, type Runner } from "../lib/tirion.js";
import type { Brief, CrewState, Finding, ItemKind, ItemState, WorkItem } from "../lib/types.js";
import { isTestFile, matchesAny, refreshChanged, refreshedItem, STALE_CLOSED, type ItemRefresh } from "./scout.js";

/** Waits before rerunning Tirion after exit 75; a fourth connection loss counts as an attempt. */
export const RETRY_DELAYS_MS: readonly number[] = [60_000, 120_000, 240_000];
const TAIL_CHARS = 600;
/** How much of Tirion's final text a `retry` or `skipped` event keeps after a run that changed nothing. */
export const FINAL_TEXT_CHARS = 300;
export const NO_CHANGE = "Tirion finished without changing any file";
const FINAL_LINE = "Do not commit, push, or create branches.";

export interface BuilderItems {
  get(id: string): WorkItem | undefined;
  upsert(item: WorkItem): WorkItem;
  transition(id: string, to: ItemState, note?: string, opts?: { reconcile?: boolean }): WorkItem;
}

export interface BuilderCrew {
  update(patch: Partial<CrewState>): CrewState;
  /** Needed to add Tirion's cost to `budgetSpentUsd`; without it the crew total isn't updated. */
  load?(): CrewState | undefined;
}

export type GitPort = Pick<
  Git,
  | "fetch"
  | "remoteBranchExists"
  | "localBranchExists"
  | "commitsAhead"
  | "checkoutFresh"
  | "checkout"
  | "currentBranch"
  | "headSha"
  | "changedFiles"
  | "isDirty"
  | "discardChanges"
  | "diffStat"
  | "deletedFiles"
  | "removedTestDefs"
  | "stageFiles"
  | "commit"
  | "deleteLocalBranch"
  | "checkoutDetached"
  | "mergeBase"
  | "diff"
  | "showFile"
>;

/** What the Builder needs from `CoverageChecker` (SPEC 5.3.1). */
export type CoveragePort = Pick<CoverageChecker, "baseline" | "checkCoverageItem">;

export interface PrFinder {
  findPr(branch: string): Promise<PullRequest | null>;
}

export interface BuilderOptions {
  config: CrewConfig;
  items: BuilderItems;
  crew: BuilderCrew;
  /** Night Crew's `state/` folder; made absolute. */
  stateDir: string;
  git?: GitPort;
  github?: PrFinder;
  /** Runs Tirion and the tests (`exec.run` by default). */
  runner?: Runner;
  log?: RunLog;
  sleep?: (ms: number) => Promise<void>;
  /** Rule description for the brief (`api/rules/show`); the SonarQube message is used when absent. */
  ruleText?: (rule: string) => Promise<string>;
  /** Everything runs except `push`. */
  dryRun?: boolean;
  /** Coverage baseline and item check; built from the config, git and runner by default. */
  coverage?: CoveragePort;
  /** Runs one Tirion fix; `runFix` by default. The crew routes it through Omega's `tirion_fix` tool. */
  fixer?: (opts: RunFixOptions) => Promise<RunFixResult>;
  /**
   * Called when Tirion reports the Claude plan's quota exhausted (status `quota`). Resolve to rerun the same step
   * (no attempt used); throw to stop. Without it a quota result counts as a failed attempt.
   */
  onQuota?: (id: string, result: RunFixResult) => Promise<void>;
  /**
   * Re-reads the item's SonarQube issues after Tirion changed nothing. Without it (or for coverage items and
   * hotspots) a no-change run is a plain failed attempt.
   */
  refresh?: (item: WorkItem) => Promise<ItemRefresh>;
  /**
   * Tirion's run on the item: `{}` right before it starts, `{ sessionId }` as soon as Tirion reports its session, and
   * `null` once the run is over. A run still saved after a restart is one a kill cut short.
   */
  onTirionRun?: (itemId: string, run: TirionRun | null) => void;
}

/** A Tirion run in progress; `sessionId` once Tirion has reported it. */
export interface TirionRun {
  sessionId?: string;
}

type EventData = Record<string, unknown>;

type Outcome =
  | { kind: "ok"; note?: string }
  | { kind: "fail"; reason: string; data?: EventData }
  | { kind: "stale"; reason: string; data?: EventData }
  | { kind: "needs_person"; reason: string };

type FailOutcome = Extract<Outcome, { kind: "fail" }>;

// ---- brief ----

function linesText(item: WorkItem): string {
  return item.lines ? `${item.lines[0]}-${item.lines[1]}` : "";
}

function where(item: WorkItem): string {
  const lines = linesText(item);
  return lines ? `${item.file}:${lines}` : item.file;
}

/** The item's findings when it has more than one; a single one is already told by the item's message and lines. */
export function severalFindings(item: Pick<WorkItem, "findings">): Finding[] | undefined {
  return item.findings !== undefined && item.findings.length > 1 ? item.findings : undefined;
}

/** `- line 379: Remove this redundant return.`, one per finding. Each stays on one line, so a message can't fake a brief line. */
export function findingLines(findings: readonly Finding[]): string[] {
  return findings.map((f) => {
    const message = (f.message ?? "(no message)").split(/\s/).filter((w) => w !== "").join(" ");
    return `- ${f.line === undefined ? "line unknown" : `line ${f.line}`}: ${message}`;
  });
}

function doAllLine(item: WorkItem, findings: readonly Finding[]): string {
  const at = findings.flatMap((f) => (f.line === undefined ? [] : [f.line]));
  const lines = at.length > 0 ? ` (lines ${at.join(", ")})` : "";
  return `Fix all ${findings.length} findings of ${item.rule ?? "(no rule)"} listed above in ${item.file}${lines}. Keep behaviour identical.`;
}

function doLine(item: WorkItem, testDir: string): string {
  const message = item.message ? ` (${item.message})` : "";
  switch (item.kind) {
    case "complexity":
      return `Reduce the cognitive complexity of the function at ${where(item)} to 15 or less by extracting helpers${message}. Keep behaviour identical.`;
    case "hotspot":
      return "Review this security hotspot. If it's a real risk, fix it with the smallest change. If it's safe as written, change nothing and start your final answer with `SAFE:` and the reason.";
    case "coverage": {
      const pct = item.coverageBefore === undefined ? "" : ` (coverage now ${item.coverageBefore}%)`;
      return `Write new tests for ${item.file}${pct} in ${testDir}, matching the repo's test style. Don't change any non-test file, use the network, or sleep.`;
    }
    default: {
      const several = severalFindings(item);
      if (several) return doAllLine(item, several);
      return `Fix finding ${item.rule ?? "(no rule)"}${message} at ${where(item)}. Keep behaviour identical.`;
    }
  }
}

function dontLines(item: WorkItem): string[] {
  if (item.kind === "coverage") {
    return ["change any non-test file", "use the network or sleep", "commit, push or create branches"];
  }
  return ["rename or change public functions", "edit or delete tests", "touch other files", "commit, push or create branches"];
}

/** Every brief says this, so refactors don't add duplicated blocks (SonarQube's new-code duplication condition). */
export const NO_DUPLICATION_LINE = "Don't copy code blocks between functions: put a shared helper in one place.";

export function budgetLine(maxChangedLines: number): string {
  return `Keep the diff under ${maxChangedLines} changed lines.`;
}

/**
 * Lines counted against `maxChangedLines`: everything for a coverage item (its change is tests), else only the
 * lines outside `testDir`, so tests added for new helpers don't use up the fix's budget.
 */
export function countedLines(stat: DiffStat, kind: ItemKind, testDir: string): number {
  return kind === "coverage" ? stat.changedLines : changedLinesOutside(stat, testDir);
}

/**
 * A separate cap for a non-coverage item's lines under `testDir` (they don't count against the fix's budget, but may
 * not exceed `maxChangedLines` on their own). Null when within the cap or for a coverage item.
 */
export function testLinesProblem(stat: DiffStat, kind: ItemKind, testDir: string, maxChangedLines: number): string | null {
  if (kind === "coverage") return null;
  const inTests = changedLinesInside(stat, testDir);
  return inTests > maxChangedLines ? `changed ${inTests} lines under ${testDir}, more than maxChangedLines ${maxChangedLines}` : null;
}

/** The template brief of SPEC 5.2 (the Planner replaces its wording with a model-written one, never the limits). */
export function briefFromTemplate(item: WorkItem, ruleText: string, testDir = "tests", maxChangedLines?: number): Brief {
  const brief: Brief = {
    itemId: item.id,
    title: item.title,
    file: item.file,
    do: doLine(item, testDir),
    dont: dontLines(item),
    doneWhen: "the test suite passes and SonarQube finds no new issues in the changed code.",
    allowedFiles: item.kind === "coverage" ? [`${trimTrailingSlashes(testDir)}/**`] : [item.file],
  };
  if (item.rule !== undefined) brief.rule = item.rule;
  if (ruleText.trim() !== "") brief.ruleSummary = ruleText.trim();
  if (item.lines !== undefined) brief.lines = item.lines;
  const several = severalFindings(item);
  if (several) brief.findings = several;
  if (item.lastFailure !== undefined) brief.previousFailure = item.lastFailure;
  if (maxChangedLines !== undefined) brief.maxChangedLines = maxChangedLines;
  return brief;
}

/** Brief as the Markdown file Tirion reads. Always ends with the constraints and the no-commit line. */
export function renderBrief(brief: Brief, constraints: readonly string[]): string {
  const head = brief.rule ? `${brief.itemId} · ${brief.rule}` : brief.itemId;
  const lines = brief.lines ? `, lines ${brief.lines[0]}-${brief.lines[1]}` : "";
  const out = [`Item: ${head} · ${brief.title}`, `File: ${brief.file}${lines}`];
  if (brief.findings) out.push(`Findings (fix all ${brief.findings.length}):`, ...findingLines(brief.findings));
  if (brief.ruleSummary) out.push(`Rule: ${brief.ruleSummary}`);
  out.push(
    `Do: ${brief.do}`,
    `Don't: ${brief.dont.join(", ")}.`,
    `Allowed files: ${brief.allowedFiles.join(", ")}`,
    `Done when: ${brief.doneWhen}`,
  );
  if (brief.maxChangedLines !== undefined) out.push(budgetLine(brief.maxChangedLines));
  out.push(NO_DUPLICATION_LINE);
  if (brief.previousFailure) out.push(`Previous attempt failed because: ${brief.previousFailure}`);
  if (constraints.length > 0) out.push("", "Constraints:", ...constraints.map((c) => `- ${c}`));
  out.push("", FINAL_LINE);
  return `${out.join("\n")}\n`;
}

const FAILURE_PREFIX = "Previous attempt failed because:";

/**
 * Update an existing brief (e.g. the Planner's) for a retry: exactly one `Previous attempt failed because:` line
 * when `lastFailure` is set (placed before the "Constraints:" block, else at the end), and the no-commit line last.
 */
export function refreshBrief(text: string, lastFailure?: string): string {
  const body = text
    .split(/\r?\n/)
    .filter((line) => line.trim() !== FINAL_LINE && !(lastFailure !== undefined && line.startsWith(FAILURE_PREFIX)));
  while (body.length > 0 && body[body.length - 1]?.trim() === "") body.pop();
  if (lastFailure !== undefined) {
    const failure = `${FAILURE_PREFIX} ${lastFailure}`;
    const at = body.indexOf("Constraints:");
    if (at === -1) body.push(failure);
    else body.splice(body[at - 1]?.trim() === "" ? at - 1 : at, 0, failure);
  }
  return `${[...body, "", FINAL_LINE].join("\n")}\n`;
}

/** The `Allowed files:` line of a brief file, or null when it has none. */
export function allowedFilesIn(text: string): string[] | null {
  const line = text.split(/\r?\n/).find((l) => l.startsWith("Allowed files:"));
  if (line === undefined) return null;
  const files = line
    .slice("Allowed files:".length)
    .split(",")
    .map((f) => f.trim().replace(/^`|`$/g, ""))
    .filter((f) => f !== "");
  return files.length > 0 ? files : null;
}

/** Where the Builder keeps Tirion's last final text for an item (the Gatekeeper puts a summary in the PR body). */
export function tirionSummaryPath(stateDir: string, id: string): string {
  return join(resolve(stateDir), "briefs", `${id}.tirion.md`);
}

export function commitMessage(item: WorkItem): string {
  const keys = item.sonarKeys.length > 0 ? ` [sonar ${item.sonarKeys.join(", ")}]` : "";
  return `${item.id}: ${item.title}${keys}`;
}

export function isSafeAnswer(text: string | null): boolean {
  return (text ?? "").trimStart().startsWith("SAFE:");
}

function tail(text: string): string {
  const t = text.trim();
  return t.length > TAIL_CHARS ? `…${t.slice(-TAIL_CHARS)}` : t;
}

function envWith(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...extra };
}

const PR_STATE: Readonly<Record<string, ItemState>> = { OPEN: "PR_OPEN", MERGED: "MERGED" };

function tirionFailure(result: RunFixResult): string {
  const detail = tail(result.finalText ?? result.stderrTail);
  const outcome = result.outcomeStatus ? ` (${result.outcomeStatus})` : "";
  return `Tirion ${result.status}${outcome}${detail ? `: ${detail}` : ""}`;
}

/** `{ finalText }` with the first 300 chars of Tirion's final text, or nothing when it gave none. */
function finalTextData(result: Pick<RunFixResult, "finalText">): EventData | undefined {
  const text = (result.finalText ?? "").trim();
  return text === "" ? undefined : { finalText: text.slice(0, FINAL_TEXT_CHARS) };
}

/**
 * Whether a no-change run may re-read the finding: issue items only, and not a published item, whose fix hasn't merged
 * (main still shows the finding, so the re-read would say nothing about the brief).
 */
function refreshable(item: WorkItem): boolean {
  return item.kind !== "hotspot" && item.sonarKeys.length > 0 && item.prNumber === undefined;
}

function coverageMessage(res: CoverageCheck): string {
  if (res.ok) return `Coverage of ${res.file} rose from ${res.before}% to ${res.after}% (+${res.gain} points); tests pass.`;
  return `Coverage check failed: ${res.reason}`;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface AttemptOpts {
  /** Skip now, whatever the attempt count (a stale item). */
  skip?: boolean;
  /** Extra data for the `retry` or `skipped` event. */
  data?: EventData;
}

function attemptOpts(outcome: Outcome): AttemptOpts {
  const opts: AttemptOpts = outcome.kind === "stale" ? { skip: true } : {};
  if ((outcome.kind === "fail" || outcome.kind === "stale") && outcome.data) opts.data = outcome.data;
  return opts;
}

// ---- builder ----

export class Builder {
  private readonly config: CrewConfig;
  private readonly items: BuilderItems;
  private readonly crew: BuilderCrew;
  private readonly stateDir: string;
  private readonly git: GitPort;
  private readonly github: PrFinder | undefined;
  private readonly runner: Runner;
  private readonly log: RunLog | undefined;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly ruleText: ((rule: string) => Promise<string>) | undefined;
  private readonly coverage: CoveragePort;
  private readonly fixer: (opts: RunFixOptions) => Promise<RunFixResult>;
  private readonly onQuota: ((id: string, result: RunFixResult) => Promise<void>) | undefined;
  private readonly refresh: ((item: WorkItem) => Promise<ItemRefresh>) | undefined;
  private readonly onTirionRun: ((itemId: string, run: TirionRun | null) => void) | undefined;

  constructor(opts: BuilderOptions) {
    this.fixer = opts.fixer ?? runFix;
    this.onTirionRun = opts.onTirionRun;
    this.refresh = opts.refresh;
    this.onQuota = opts.onQuota;
    this.config = opts.config;
    this.items = opts.items;
    this.crew = opts.crew;
    this.stateDir = resolve(opts.stateDir);
    this.runner = opts.runner ?? run;
    this.git = opts.git ?? new Git(opts.config, { runner: this.runner, dryRun: opts.dryRun ?? false });
    this.github = opts.github;
    this.log = opts.log;
    this.sleep = opts.sleep ?? defaultSleep;
    this.ruleText = opts.ruleText;
    this.coverage =
      opts.coverage ??
      new CoverageChecker({
        config: this.config,
        stateDir: this.stateDir,
        runner: this.runner,
        git: this.git,
        runId: () => this.crew.load?.()?.runId,
      });
  }

  /** Run the Builder step for the item's current state; other states are left alone. */
  async step(id: string): Promise<WorkItem> {
    const item = this.mustGet(id);
    switch (item.state) {
      case "PLANNED":
        return this.branch(item);
      case "BRANCHED":
        return this.fix(item);
      case "FIXED":
        return this.test(item);
      case "REWORK":
        return this.rework(item);
      default:
        return item;
    }
  }

  briefPath(id: string): string {
    return join(this.stateDir, "briefs", `${id}.md`);
  }

  // ---- PLANNED → BRANCHED ----

  async branch(item: WorkItem): Promise<WorkItem> {
    const branch = this.branchOf(item);
    await this.git.fetch();
    const jumped = await this.jumpToPr(item, branch);
    if (jumped) return jumped;
    const ahead = (await this.git.remoteBranchExists(branch)) ? await this.git.commitsAhead(`origin/${branch}`) : 0;
    if (ahead > 0) {
      this.emit("reconciled", item, `origin/${branch} already has ${ahead} commit(s) ahead of origin/main; skipping to FIXED.`);
      return this.items.transition(item.id, "FIXED", `remote branch ${ahead} ahead`);
    }
    if (item.kind === "coverage") await this.coverageBaseline(item);
    await this.git.checkoutFresh(branch);
    this.emit("branch_created", item, `No remote work found; created ${branch} from origin/main.`);
    return this.items.transition(item.id, "BRANCHED");
  }

  private async jumpToPr(item: WorkItem, branch: string): Promise<WorkItem | null> {
    const pr = this.github ? await this.github.findPr(branch) : null;
    const to = pr ? PR_STATE[pr.state.toUpperCase()] : undefined;
    if (!pr || !to) return null;
    this.items.upsert({ ...this.mustGet(item.id), prNumber: pr.number, prUrl: pr.url });
    this.emit("reconciled", item, `PR #${pr.number} for ${branch} is ${pr.state}; moving to ${to}.`);
    return this.items.transition(item.id, to, `PR #${pr.number} ${pr.state}`, { reconcile: true });
  }

  // ---- BRANCHED → FIXED ----

  async fix(item: WorkItem): Promise<WorkItem> {
    const branch = this.branchOf(item);
    const ahead = (await this.git.localBranchExists(branch)) ? await this.git.commitsAhead(branch) : 0;
    if (ahead > 0) {
      this.emit("reconciled", item, `${branch} already has ${ahead} commit(s) ahead of origin/main; skipping to FIXED.`);
      return this.items.transition(item.id, "FIXED", `local branch ${ahead} ahead`);
    }
    await this.cleanTree(item);
    await this.ensureOnBranch(branch, true);
    const outcome = await this.tirionAndCommit(item);
    if (outcome.kind === "ok") return this.items.transition(item.id, "FIXED");
    if (outcome.kind === "needs_person") return this.needsPerson(item.id, outcome.reason);
    return this.failedAttempt(item.id, outcome.reason, attemptOpts(outcome));
  }

  // ---- FIXED → TESTED ----

  async test(item: WorkItem): Promise<WorkItem> {
    await this.ensureOnBranch(this.branchOf(item), false);
    if (item.kind === "coverage") return this.testCoverage(item);
    const covDir = join(this.stateDir, "cov");
    mkdirSync(covDir, { recursive: true });
    const res = await this.withChild((onSpawn) =>
      this.runner(this.config.testCmd, {
        cwd: this.config.targetDir,
        env: envWith({ COVERAGE_FILE: join(covDir, `.coverage.${item.id}`) }),
        timeoutMs: this.config.testTimeoutSec * 1000,
        onSpawn,
      }),
    );
    if (res.code === 0 && !res.timedOut) {
      this.emit("tests_pass", item, `Tests passed in ${Math.round(res.durationMs / 1000)} s.`);
      return this.items.transition(item.id, "TESTED");
    }
    const why = res.timedOut ? `timed out after ${this.config.testTimeoutSec} s` : `exit ${String(res.code)}`;
    const reason = `tests failed (${why}): ${tail(res.stdout || res.stderr)}`;
    this.emit("tests_fail", item, `Tests failed (${why}).`, { tail: tail(res.stdout || res.stderr) });
    return this.failedAttempt(item.id, reason);
  }

  /** SPEC 5.3.1: coverage items pass on tests, coverage gain, test-only changes and asserting tests. */
  private async testCoverage(item: WorkItem): Promise<WorkItem> {
    const res = await this.withChild((onSpawn) => this.coverage.checkCoverageItem(item, undefined, onSpawn));
    this.emit("coverage_check", item, coverageMessage(res), {
      file: res.file,
      before: res.before,
      after: res.after,
      gain: res.gain,
      passed: res.ok,
    });
    if (res.ok) return this.items.transition(item.id, "TESTED", `coverage +${res.gain} points`);
    return this.failedAttempt(item.id, res.reason);
  }

  /** Measure (or reuse) the `origin/main` baseline between items, before the item's branch exists. */
  private async coverageBaseline(item: WorkItem): Promise<void> {
    await this.cleanTree(item);
    const { cache, measured } = await this.withChild((onSpawn) => this.coverage.baseline(onSpawn));
    if (!measured) return;
    const pct = cache.files[item.file] ?? 0;
    this.emit("coverage_check", item, `Measured the coverage baseline on origin/main (${cache.mainSha.slice(0, 8)}): ${item.file} at ${pct}%.`, {
      phase: "baseline",
      mainSha: cache.mainSha,
      file: item.file,
      before: pct,
    });
  }

  // ---- REWORK → FIXED ----

  async rework(item: WorkItem): Promise<WorkItem> {
    const branch = this.branchOf(item);
    const head = await this.branchHead(branch);
    if (item.reworkBaseSha !== undefined && head !== null && head !== item.reworkBaseSha) {
      this.emit("reconciled", item, `${branch} moved past ${item.reworkBaseSha.slice(0, 8)}; skipping to FIXED.`);
      return this.items.transition(item.id, "FIXED", "branch head moved since rework started");
    }
    this.emit("rework", item, `Reworking ${branch} on top of ${(head ?? "?").slice(0, 8)}: ${item.lastFailure ?? "no reason given"}`);
    await this.cleanTree(item);
    await this.ensureOnBranch(branch, false);
    const outcome = await this.tirionAndCommit(item);
    if (outcome.kind === "ok") return this.items.transition(item.id, "FIXED", outcome.note ?? "rework commit");
    return this.failedAttempt(item.id, outcome.reason, attemptOpts(outcome));
  }

  // ---- shared steps ----

  private async tirionAndCommit(item: WorkItem): Promise<Outcome> {
    const brief = await this.writeBrief(item);
    const result = await this.runTirion(item.id);
    if (typeof result === "string") return { kind: "fail", reason: result };
    const changed = await this.git.changedFiles();
    if (changed.length === 0) return item.state === "REWORK" ? this.standsBy(item, result) : this.emptyDiff(this.mustGet(item.id), result);
    const problem = (await this.ruleCheck(changed, brief.allowedFiles, item.kind)) ?? (await this.apiCheck(changed, item));
    if (problem !== null) {
      this.emit("rule_check_fail", this.mustGet(item.id), `Rule check failed: ${problem}`);
      return { kind: "fail", reason: problem };
    }
    await this.git.stageFiles(changed);
    const sha = await this.git.commit(commitMessage(item));
    this.emit("committed", item, `Committed ${changed.length} file(s) as ${sha.slice(0, 8)}.`, { files: changed, sha });
    return { kind: "ok" };
  }

  /** Tirion stands by its fix in a rework: the gate and the Verifier judge the same commit again, with its new notes. */
  private standsBy(item: WorkItem, result: RunFixResult): Outcome {
    this.emit("rework_unchanged", item, "Tirion changed nothing in the rework; the same commit goes back to the gate.", finalTextData(result));
    return { kind: "ok", note: "no change in the rework: same commit" };
  }

  private async emptyDiff(item: WorkItem, result: RunFixResult): Promise<Outcome> {
    if (item.kind === "hotspot" && isSafeAnswer(result.finalText)) {
      return { kind: "needs_person", reason: (result.finalText ?? "").trim() };
    }
    const data = finalTextData(result);
    const plain: FailOutcome = { kind: "fail", reason: NO_CHANGE };
    if (data) plain.data = data;
    if (!this.refresh || !refreshable(item)) return plain;
    let refresh: ItemRefresh;
    try {
      refresh = await this.refresh(item);
    } catch (err) {
      this.emit("refresh_failed", item, `Could not re-read the finding from SonarQube: ${err instanceof Error ? err.message : String(err)}`);
      return plain;
    }
    return this.afterRefresh(item, refresh, plain);
  }

  /**
   * Tirion changed nothing: skip as stale when SonarQube closed the finding; a normal failed attempt when it still
   * reports it unchanged; a failed attempt with the new lines and message (and a fresh brief) when it moved.
   */
  private afterRefresh(item: WorkItem, refresh: ItemRefresh, plain: FailOutcome): Outcome {
    if (!refresh.open) return { kind: "stale", reason: STALE_CLOSED, ...(plain.data ? { data: plain.data } : {}) };
    if (!refreshChanged(item, refresh)) return plain;
    const moved = this.items.upsert(refreshedItem(item, refresh));
    rmSync(this.briefPath(item.id), { force: true });
    return { ...plain, reason: `${NO_CHANGE}; SonarQube now reports it at ${where(moved)}${moved.message ? ` (${moved.message})` : ""}` };
  }

  /** Reuse an existing brief file (the Planner's), refreshing its failure line; write the template only when missing. */
  private async writeBrief(item: WorkItem): Promise<Brief> {
    const path = this.briefPath(item.id);
    if (existsSync(path)) {
      const text = readFileSync(path, "utf8");
      writeFileSync(path, refreshBrief(text, item.lastFailure));
      const brief = briefFromTemplate(item, item.message ?? "", this.config.testDir, this.config.maxChangedLines);
      return { ...brief, allowedFiles: allowedFilesIn(text) ?? brief.allowedFiles };
    }
    const brief = briefFromTemplate(item, await this.ruleSummary(item), this.config.testDir, this.config.maxChangedLines);
    mkdirSync(join(this.stateDir, "briefs"), { recursive: true });
    writeFileSync(path, renderBrief(brief, this.config.briefConstraints));
    return brief;
  }

  private async ruleSummary(item: WorkItem): Promise<string> {
    if (item.rule === undefined || this.ruleText === undefined) return item.message ?? "";
    try {
      return await this.ruleText(item.rule);
    } catch {
      return item.message ?? "";
    }
  }

  /**
   * Run Tirion; exit 75 reruns after 1, 2, 4 minutes without using an attempt, and an exhausted quota reruns after
   * `onQuota` waits. Returns a failure reason on failure.
   */
  private async runTirion(id: string): Promise<RunFixResult | string> {
    let rerun = 0;
    for (;;) {
      const result = await this.runTirionOnce(id);
      if (result.status === "done") return result;
      if (result.status === "quota" && this.onQuota) {
        await this.onQuota(id, result);
        await this.cleanTree(this.mustGet(id));
        continue;
      }
      if (result.status !== "retryable") return tirionFailure(result);
      rerun++;
      const delay = RETRY_DELAYS_MS[rerun - 1];
      if (delay === undefined) return `Tirion lost the provider connection ${rerun} times (exit 75)`;
      this.emit("tirion_retryable", this.mustGet(id), `Tirion lost the provider connection; rerun in ${delay / 60_000} min.`);
      await this.sleep(delay);
    }
  }

  private async runTirionOnce(id: string): Promise<RunFixResult> {
    const before = this.mustGet(id);
    const onRun = this.onTirionRun;
    // Notes describe one run: an earlier attempt's must not pass for this one's when it ends without a final text.
    rmSync(tirionSummaryPath(this.stateDir, id), { force: true });
    // Saved before `tirion_start`, so a kill at any moment of the run is seen as a cut attempt after a restart.
    onRun?.(id, {});
    let result: RunFixResult;
    try {
      this.emit("tirion_start", before, `Tirion started fixing ${before.rule ?? before.kind} (attempt ${before.attempts + 1}).`);
      result = await this.withChild((onSpawn) =>
        this.fixer({
          cmdPrefix: this.config.tirion.command,
          briefPath: this.briefPath(id),
          cwd: this.config.targetDir,
          timeoutSec: this.config.tirion.timeoutSec,
          vortexProject: this.config.sonar.targetProjectKey,
          timezone: this.config.timezone,
          onSpawn,
          ...(onRun ? { onSession: (sessionId: string) => onRun(id, { sessionId }) } : {}),
          runner: this.runner,
        }),
      );
    } finally {
      onRun?.(id, null);
    }
    if (result.status === "done" && result.finalText) {
      mkdirSync(join(this.stateDir, "briefs"), { recursive: true });
      writeFileSync(tirionSummaryPath(this.stateDir, id), `${result.finalText.trim()}\n`);
    }
    const item = this.mustGet(id);
    const sessions = result.sessionId ? [...item.tirionSessionIds, result.sessionId] : item.tirionSessionIds;
    const saved = this.items.upsert({ ...item, tirionSessionIds: sessions, costUsd: item.costUsd + (result.costUsd ?? 0) });
    this.addSpend(result.costUsd ?? 0);
    this.emit("tirion_end", saved, `Tirion ended: ${result.status}${result.outcomeStatus ? ` (${result.outcomeStatus})` : ""}.`, {
      sessionId: result.sessionId,
      costUsd: result.costUsd,
      durationMs: result.durationMs,
      ...(result.effectiveModel ? { effectiveModel: result.effectiveModel } : {}),
    });
    return result;
  }

  private async ruleCheck(changed: string[], allowed: readonly string[], kind: ItemKind): Promise<string | null> {
    const outside = changed.filter((f) => !matchesAny(f, allowed));
    if (outside.length > 0) return `changed files outside allowedFiles (${allowed.join(", ")}): ${outside.join(", ")}`;
    const stat = await this.git.diffStat("HEAD");
    const counted = countedLines(stat, kind, this.config.testDir);
    if (counted > this.config.maxChangedLines) {
      return `changed ${counted} lines, more than maxChangedLines ${this.config.maxChangedLines}`;
    }
    const tests = testLinesProblem(stat, kind, this.config.testDir, this.config.maxChangedLines);
    if (tests !== null) return tests;
    const deletedTests = (await this.git.deletedFiles("HEAD")).filter((f) => isTestFile(f, this.config.testDir));
    if (deletedTests.length > 0) return `deleted test files: ${deletedTests.join(", ")}`;
    const removed = await this.git.removedTestDefs("HEAD");
    if (removed.length > 0) return `removed test functions: ${removed.map((l) => l.replace(/^-\s*/, "")).join("; ")}`;
    return null;
  }

  /**
   * The public API of HEAD against the working tree. A rework compares the whole branch with its merge base instead:
   * its HEAD may hold the very rename it has to undo, in a file this attempt didn't touch.
   */
  private async apiCheck(changed: string[], item: WorkItem): Promise<string | null> {
    const rework = item.state === "REWORK";
    const base = rework ? await this.git.mergeBase("origin/main", "HEAD") : "HEAD";
    const files = rework ? (await this.git.diffStat(base)).files : changed;
    const inTree = (path: string): Promise<string | null> => {
      const file = join(this.config.targetDir, path);
      return Promise.resolve(existsSync(file) ? readFileSync(file, "utf8") : null);
    };
    const deps = { config: this.config, runner: this.runner };
    const problems = await publicApiProblems(deps, files, (path) => this.git.showFile(base, path), inTree);
    return problems.length > 0 ? problems.join("; ") : null;
  }

  /** Attempt rules: attempts++, lastFailure; back to PLANNED, or SKIPPED at the limit or once the branch is published. */
  private async failedAttempt(id: string, reason: string, opts: AttemptOpts = {}): Promise<WorkItem> {
    const item = this.mustGet(id);
    const attempts = item.attempts + 1;
    const published = item.prNumber !== undefined || item.state === "REWORK";
    const skip = opts.skip === true || attempts >= this.config.maxAttemptsPerItem || published;
    this.items.upsert({ ...item, attempts, lastFailure: reason, ...(skip ? { skipReason: reason } : {}) });
    await this.git.discardChanges();
    if (skip) {
      this.emit("skipped", this.mustGet(id), `Skipped after ${attempts} attempt(s): ${reason}`, opts.data);
      return this.items.transition(id, "SKIPPED", reason);
    }
    await this.git.deleteLocalBranch(this.branchOf(item));
    this.emit("retry", this.mustGet(id), `Attempt ${attempts} failed: ${reason}. Back to PLANNED.`, opts.data);
    return this.items.transition(id, "PLANNED", reason);
  }

  private async needsPerson(id: string, reason: string): Promise<WorkItem> {
    const item = this.items.upsert({ ...this.mustGet(id), needsPersonReason: reason });
    await this.git.discardChanges();
    await this.git.deleteLocalBranch(this.branchOf(item));
    this.emit("needs_person", item, `Needs a person: ${reason}`);
    return this.items.transition(id, "NEEDS_PERSON", reason);
  }

  private async cleanTree(item: WorkItem): Promise<void> {
    if (!(await this.git.isDirty())) return;
    await this.git.discardChanges();
    this.emit("cleanup", item, "Discarded unfinished edits in the target tree.");
  }

  private async ensureOnBranch(branch: string, fresh: boolean): Promise<void> {
    if ((await this.git.currentBranch()) === branch) return;
    if (fresh) await this.git.checkoutFresh(branch);
    else await this.git.checkout(branch);
  }

  /** Local branch head, else the remote one, else null. */
  private async branchHead(branch: string): Promise<string | null> {
    if (await this.git.localBranchExists(branch)) return this.git.headSha(branch);
    await this.git.fetch();
    return (await this.git.remoteBranchExists(branch)) ? this.git.headSha(`origin/${branch}`) : null;
  }

  /** Add Tirion's estimated cost to the crew's `budgetSpentUsd` (step 09's budget reads it). */
  private addSpend(usd: number): void {
    const state = usd > 0 ? this.crew.load?.() : undefined;
    if (state) this.crew.update({ budgetSpentUsd: state.budgetSpentUsd + usd });
  }

  /** Save the child pid in `CrewState.childPid` while `fn` runs, and clear it after. */
  private async withChild<T>(fn: (onSpawn: (pid: number) => void) => Promise<T>): Promise<T> {
    try {
      return await fn((pid) => this.crew.update({ childPid: pid }));
    } finally {
      this.crew.update({ childPid: undefined });
    }
  }

  private branchOf(item: WorkItem): string {
    if (item.branch !== undefined) return item.branch;
    const branch = `${this.config.branchPrefix}${item.id}`;
    this.items.upsert({ ...item, branch });
    return branch;
  }

  private mustGet(id: string): WorkItem {
    const item = this.items.get(id);
    if (!item) throw new Error(`unknown item ${id}`);
    return item;
  }

  private emit(event: string, item: WorkItem, msg: string, data?: Record<string, unknown>): void {
    const fields = { item: item.id, attempt: item.attempts + 1, ...(data ? { data } : {}) };
    this.log?.event("builder", event, msg, fields);
  }
}
