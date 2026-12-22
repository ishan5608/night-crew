/**
 * Gatekeeper (SPEC 5.4 and the Gatekeeper rows of section 6): TESTED → PR_OPEN → GATE_PASSED → MERGED,
 * or REWORK / SKIPPED on a gate failure, or NEEDS_PERSON when only the Verifier rejects the last attempt. Every step asks GitHub first, so each step is safe to run twice.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CrewConfig } from "../lib/config.js";
import { run } from "../lib/exec.js";
import { Git, isTransientError, removedTestDefLines, type DiffStat } from "../lib/git.js";
import { mergeInfoSafely, type GitHub, type PrCheck, type PullRequest } from "../lib/github.js";
import type { RunLog } from "../lib/log.js";
import type { ProviderFromModel, UsageCrew } from "../lib/omega.js";
import { publicApiProblems } from "../lib/publicapi.js";
import { filePathOf, formatCondition, trimTrailingSlashes, type GateCondition, type GateStatus, type SonarIssue } from "../lib/sonar.js";
import { attemptNumber, personHasDecided, writeTextAtomic } from "../lib/state.js";
import { nowIso } from "../lib/time.js";
import type { Runner } from "../lib/tirion.js";
import type { ItemKind, ItemState, WorkItem } from "../lib/types.js";
import {
  allowedFilesIn,
  briefFromTemplate,
  countedLines,
  renderBrief,
  testLinesProblem,
  tirionSummaryPath,
  type BuilderCrew,
  type BuilderItems,
} from "./builder.js";
import { isTestFile, matchesAny } from "./scout.js";
import { createVerifier } from "./verifier.js";

function isUsageCrew(crew: BuilderCrew): crew is BuilderCrew & UsageCrew {
  return typeof crew.load === "function";
}

export const POLL_MS = 30_000;
export const GATE_WAIT_LOG_MS = 5 * 60_000;
export const MAX_PR_ISSUES = 10;
export const TIMEOUT_REASON = "timed out waiting for checks";
const SUMMARY_CHARS = 1200;
const FAILURE_CHARS = 1500;
/** Both sides of a disagreement fit in a PR comment (1000 characters). */
const VERDICT_CHARS = 450;
const NOTES_CHARS = 300;

export type GatekeeperGit = Pick<
  Git,
  "fetch" | "remoteBranchExists" | "localBranchExists" | "headSha" | "push" | "mergeBase" | "diffStat" | "deletedFiles" | "diff" | "deleteLocalBranch" | "showFile"
>;

/** `mergeInfo` is optional so fakes without it still work (the analysis check then falls back to dates). */
export type GitHubPort = Pick<GitHub, "findPr" | "createPr" | "prChecks" | "mergePr" | "closePr"> & Partial<Pick<GitHub, "mergeInfo">>;

/** The parts of `SonarClient` the Gatekeeper reads. `failedConditions` is optional so older fakes still work. */
export interface GateSonar {
  qualityGate(opts: { projectKey: string; pullRequest?: string | number }): Promise<GateStatus>;
  searchIssues(opts: { projectKey: string; pullRequest?: string | number; inNewCodePeriod?: boolean }): Promise<SonarIssue[]>;
  failedConditions?(opts: { projectKey: string; pullRequest?: string | number }): Promise<GateCondition[]>;
}

export interface VerifyResult {
  ok: boolean;
  reasons: string[];
  /** The model that answered. */
  model?: string;
  /** No model answered (after retries and the fallback model): the deterministic checks decide. */
  skipped?: boolean;
  /** Why it was skipped. */
  detail?: string;
}

/** The verifier hook (the Omega verifier agent by default). It can only reject. */
export type Verifier = (item: WorkItem, diff: string) => Promise<VerifyResult>;

export const passVerifier: Verifier = () => Promise.resolve({ ok: true, reasons: [] });

export interface GatekeeperOptions {
  config: CrewConfig;
  items: BuilderItems;
  crew: BuilderCrew;
  /** Night Crew's `state/` folder; made absolute. */
  stateDir: string;
  github: GitHubPort;
  sonar: GateSonar;
  git?: GatekeeperGit;
  runner?: Runner;
  log?: RunLog;
  /** Defaults to the Omega verifier (`createVerifier`). */
  verify?: Verifier;
  /** Model providers for the default verifier; tests pass a scripted model. */
  providerFromModel?: ProviderFromModel;
  sleep?: (ms: number) => Promise<void>;
  /** Milliseconds clock, replaceable in tests. */
  now?: () => number;
  /** No push, no PR, no merge: log what would happen and leave the item where it is. */
  dryRun?: boolean;
}

type Bucket = "pass" | "fail" | "pending" | "skipping";

const STATE_BUCKETS: Readonly<Record<string, Bucket>> = {
  SUCCESS: "pass",
  NEUTRAL: "skipping",
  SKIPPED: "skipping",
  FAILURE: "fail",
  ERROR: "fail",
  CANCELLED: "fail",
  TIMED_OUT: "fail",
  STARTUP_FAILURE: "fail",
  ACTION_REQUIRED: "fail",
};

/** gh's `bucket` (pass, fail, pending, skipping, cancel), or one derived from `state` when it's missing. */
export function bucketOf(check: PrCheck): Bucket {
  const bucket = check.bucket?.toLowerCase();
  if (bucket === "cancel" || bucket === "fail") return "fail";
  if (bucket === "pass" || bucket === "skipping" || bucket === "pending") return bucket;
  return STATE_BUCKETS[check.state.toUpperCase()] ?? "pending";
}

export function failedChecks(checks: readonly PrCheck[]): string[] {
  return checks.filter((c) => bucketOf(c) === "fail").map((c) => c.name);
}

export interface GateSnapshot {
  /** Required checks; `null` while GitHub reports none yet. */
  checks: PrCheck[] | null;
  gate: GateStatus;
}

/** Finished when every required check is done and SonarQube has a gate status (or a required check already failed). */
export function isDecided(snap: GateSnapshot): boolean {
  const checks = snap.checks;
  if (checks === null || checks.length === 0) return false;
  if (checks.some((c) => bucketOf(c) === "pending")) return false;
  return snap.gate !== "NONE" || failedChecks(checks).length > 0;
}

export const GATE_FAILED = "SonarQube quality gate failed on the PR";

/** Reasons a decided (or timed-out) gate failed, with the failing gate conditions; empty when it passed. */
export function gateReasons(snap: GateSnapshot, timedOut: boolean, conditions: readonly GateCondition[] = []): string[] {
  const reasons: string[] = [];
  if (timedOut) reasons.push(TIMEOUT_REASON);
  const failed = failedChecks(snap.checks ?? []);
  if (failed.length > 0) reasons.push(`failed checks: ${failed.join(", ")}`);
  if (snap.gate === "ERROR") {
    reasons.push(conditions.length > 0 ? `${GATE_FAILED}: ${conditions.map(formatCondition).join(", ")}` : GATE_FAILED);
  }
  return reasons;
}

/** A failing coverage condition (`new_coverage`, `new_line_coverage`, ...) on the PR. */
export function coverageFailed(conditions: readonly GateCondition[]): boolean {
  return conditions.some((c) => c.metricKey.endsWith("coverage"));
}

/** The boltons-style test file for a module: `boltons/ecoutils.py` → `tests/test_ecoutils.py`. */
export function testFileFor(file: string, testDir: string): string {
  const name = file.split("/").pop() ?? file;
  const module = name.endsWith(".py") ? name.slice(0, -".py".length) : name;
  return `${trimTrailingSlashes(testDir)}/test_${module}.py`;
}

const TESTS_PREFIX = "Tests:";
const ALLOWED_PREFIX = "Allowed files:";

export function coverageTestsLine(testFile: string): string {
  return `${TESTS_PREFIX} the PR's new code lacks coverage. You may add tests for the new helpers to ${testFile}. Only add new tests: never edit or delete existing tests.`;
}

/**
 * A rework brief that may add tests: `testFile` joins the `Allowed files:` line and one `Tests:` line follows it.
 * Running it twice gives the same text.
 */
export function allowTestFile(brief: string, testFile: string): string {
  const lines = brief.split(/\r?\n/).filter((l) => !l.startsWith(TESTS_PREFIX));
  const at = lines.findIndex((l) => l.startsWith(ALLOWED_PREFIX));
  const files = at === -1 ? [] : (allowedFilesIn(lines[at] ?? "") ?? []);
  const allowed = `${ALLOWED_PREFIX} ${[...files.filter((f) => f !== testFile), testFile].join(", ")}`;
  const added = [allowed, coverageTestsLine(testFile)];
  if (at === -1) return [...lines.slice(0, 2), ...added, ...lines.slice(2)].join("\n");
  return [...lines.slice(0, at), ...added, ...lines.slice(at + 1)].join("\n");
}

export interface RuleInput {
  stat: DiffStat;
  deleted: readonly string[];
  diff: string;
  allowed: readonly string[];
  maxChangedLines: number;
  testDir: string;
  /** A coverage item counts its test lines; any other kind counts only lines outside `testDir`. */
  kind?: ItemKind;
}

/** SPEC 5.3 rule checks on the PR's diff: size, allowed files, no deleted tests or test functions. */
export function ruleProblems(input: RuleInput): string[] {
  const problems: string[] = [];
  const outside = input.stat.files.filter((f) => !matchesAny(f, input.allowed));
  if (outside.length > 0) problems.push(`changed files outside allowedFiles (${input.allowed.join(", ")}): ${outside.join(", ")}`);
  const counted = countedLines(input.stat, input.kind ?? "smell", input.testDir);
  if (counted > input.maxChangedLines) {
    problems.push(`changed ${counted} lines, more than maxChangedLines ${input.maxChangedLines}`);
  }
  const testLines = testLinesProblem(input.stat, input.kind ?? "smell", input.testDir, input.maxChangedLines);
  if (testLines !== null) problems.push(testLines);
  const tests = input.deleted.filter((f) => isTestFile(f, input.testDir));
  if (tests.length > 0) problems.push(`deleted test files: ${tests.join(", ")}`);
  const defs = removedTestDefLines(input.diff);
  if (defs.length > 0) problems.push(`removed test functions: ${defs.map((l) => l.slice(1).trim()).join("; ")}`);
  return problems;
}

export function formatPrIssue(issue: SonarIssue): string {
  const line = issue.textRange?.startLine ?? issue.line;
  const where = line === undefined ? filePathOf(issue.component) : `${filePathOf(issue.component)}:${line}`;
  return `${issue.rule} at ${where}: ${issue.message ?? "(no message)"}`;
}

export function prTitle(item: WorkItem): string {
  return `${item.id}: ${item.title}`;
}

/** PR body: the brief, a short summary of Tirion's final text, and the signature. */
export function prBody(brief: string, tirionText: string): string {
  const text = tirionText.trim();
  const summary = text.length > SUMMARY_CHARS ? `${text.slice(0, SUMMARY_CHARS)}…` : text;
  const parts = ["## Brief", "", brief.trim(), "", "## What Tirion did", "", summary || "(no summary)", "", "Opened by Night Crew"];
  return `${parts.join("\n")}\n`;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function oneLine(text: string): string {
  return text
    .split(/\s/)
    .filter((w) => w !== "")
    .join(" ");
}

/** Why a person decides: the Verifier's reason and the start of Tirion's notes. */
export function disagreement(verdict: string, notes: string): string {
  const tirion = oneLine(clip(notes.trim(), NOTES_CHARS)) || "(no notes)";
  return `Only the Verifier rejected this change; the checks, the gate and the rule checks passed. Verifier: ${clip(oneLine(verdict), VERDICT_CHARS)} Tirion: ${tirion}`;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const GATEKEEPER_STATES: readonly ItemState[] = ["TESTED", "PR_OPEN", "GATE_PASSED"];

export class Gatekeeper {
  private readonly config: CrewConfig;
  private readonly items: BuilderItems;
  private readonly crew: BuilderCrew;
  private readonly stateDir: string;
  private readonly github: GitHubPort;
  private readonly sonar: GateSonar;
  private readonly git: GatekeeperGit;
  private readonly runner: Runner;
  private readonly log: RunLog | undefined;
  private readonly verify: Verifier;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly dryRun: boolean;

  constructor(opts: GatekeeperOptions) {
    this.config = opts.config;
    this.items = opts.items;
    this.crew = opts.crew;
    this.stateDir = resolve(opts.stateDir);
    this.github = opts.github;
    this.sonar = opts.sonar;
    this.runner = opts.runner ?? run;
    this.git = opts.git ?? new Git(opts.config, { runner: this.runner });
    this.log = opts.log;
    this.verify =
      opts.verify ??
      createVerifier({
        config: opts.config,
        stateDir: opts.stateDir,
        items: opts.items,
        ...(isUsageCrew(opts.crew) ? { crew: opts.crew } : {}),
        ...(opts.providerFromModel ? { providerFromModel: opts.providerFromModel } : {}),
      });
    this.sleep = opts.sleep ?? defaultSleep;
    this.now = opts.now ?? (() => Date.now());
    this.dryRun = opts.dryRun ?? false;
  }

  static handles(state: ItemState): boolean {
    return GATEKEEPER_STATES.includes(state);
  }

  /** Run the Gatekeeper step for the item's current state; other states are left alone. */
  async step(id: string): Promise<WorkItem> {
    const item = this.mustGet(id);
    if (!Gatekeeper.handles(item.state)) return item;
    if (this.dryRun) return this.dryRunStep(item);
    switch (item.state) {
      case "TESTED":
        return this.open(item);
      case "PR_OPEN":
        return this.gate(item);
      default:
        return this.merge(item);
    }
  }

  private dryRunStep(item: WorkItem): WorkItem {
    const branch = this.branchOf(item);
    const what = item.state === "TESTED" ? `push ${branch} and open PR "${prTitle(item)}"` : `wait for the gate and merge PR #${String(item.prNumber)}`;
    this.emit("dry_run", item, `Dry run: would ${what}. Stopping here.`);
    return item;
  }

  // ---- TESTED → PR_OPEN ----

  async open(item: WorkItem): Promise<WorkItem> {
    const branch = this.branchOf(item);
    const pr = await this.github.findPr(branch);
    const settled = pr ? await this.settledPr(item, pr) : null;
    if (settled) return settled;
    await this.pushIfNeeded(item, branch);
    if (pr) {
      this.savePr(item.id, pr);
      this.emit("reconciled", item, `PR #${pr.number} for ${branch} is already open.`);
      return this.items.transition(item.id, "PR_OPEN", `PR #${pr.number} already open`);
    }
    const created = await this.github.createPr({ branch, title: prTitle(item), bodyFile: this.writeBody(item) });
    this.savePr(item.id, { ...created, state: "OPEN" });
    this.emit("pr_opened", item, `Opened PR #${created.number}: ${created.url}`, { url: created.url });
    return this.items.transition(item.id, "PR_OPEN", `PR #${created.number}`);
  }

  private async pushIfNeeded(item: WorkItem, branch: string): Promise<void> {
    await this.git.fetch();
    const hasLocal = await this.git.localBranchExists(branch);
    const hasRemote = await this.git.remoteBranchExists(branch);
    if (!hasLocal) {
      if (hasRemote) return;
      throw new Error(`${item.id}: branch ${branch} exists neither locally nor on origin`);
    }
    const local = await this.git.headSha(branch);
    if (hasRemote && (await this.git.headSha(`origin/${branch}`)) === local) return;
    await this.git.push(branch);
    this.emit("pushed", item, `Pushed ${branch} at ${local.slice(0, 8)}.`, { sha: local });
  }

  private writeBody(item: WorkItem): string {
    const dir = join(this.stateDir, "briefs");
    mkdirSync(dir, { recursive: true });
    const brief = readIfExists(join(dir, `${item.id}.md`));
    const tirion = readIfExists(tirionSummaryPath(this.stateDir, item.id));
    const path = join(dir, `${item.id}.pr.md`);
    writeFileSync(path, prBody(brief, tirion));
    return path;
  }

  // ---- PR_OPEN → GATE_PASSED ----

  async gate(item: WorkItem): Promise<WorkItem> {
    if (personHasDecided(item, this.config.maxAttemptsPerItem)) return this.handOver(item);
    // Left over from before a requeue: cleared, so a later failure of this PR can't be taken for that old decision.
    if (item.personDecides === true) this.items.upsert({ ...item, personDecides: false });
    const branch = this.branchOf(item);
    const pr = await this.github.findPr(branch);
    if (!pr) return this.gateFailure(item, [`no PR found for ${branch}`]);
    const settled = await this.settledPr(item, pr);
    if (settled) return settled;
    this.savePr(item.id, pr);
    const { snap, timedOut } = await this.waitForGate(item, pr.number);
    await this.warnOptionalFailures(item.id, pr.number, snap.checks ?? []);
    const conditions = snap.gate === "ERROR" ? await this.prConditions(item.id, pr.number) : [];
    const reasons = gateReasons(snap, timedOut, conditions);
    if (reasons.length > 0) return this.gateFailure(item, reasons, conditions);
    const problems = await this.ruleCheck(item, branch);
    if (problems.length > 0) {
      this.emit("rule_check_fail", item, `Rule check on the PR diff failed: ${problems.join("; ")}`);
      return this.gateFailure(item, problems);
    }
    const verdict = await this.verify(item, await this.prDiff(branch));
    if (!verdict.ok) return this.verifierRejected(item, verdict.reasons);
    if (verdict.skipped) {
      this.emit("verifier_skipped", item, "Verifier model unavailable; the deterministic checks decide.", { detail: verdict.detail });
    } else {
      this.emit("verifier_ok", item, "Verifier accepted the change.", verdict.model ? { model: verdict.model } : undefined);
    }
    this.emit("gate_pass", item, `Required checks and the SonarQube gate passed on PR #${pr.number}.`);
    return this.items.transition(item.id, "GATE_PASSED", `PR #${pr.number}`);
  }

  /** Everything else passed. REWORK while attempts remain; after the last one a person decides between the two agents. */
  private async verifierRejected(item: WorkItem, given: string[]): Promise<WorkItem> {
    this.emit("verifier_reject", item, `Verifier rejected the change: ${given.join("; ")}`);
    const reasons = given.length > 0 ? given : ["verifier rejected the change"];
    const current = this.mustGet(item.id);
    const attempts = current.attempts + 1;
    if (attempts < this.config.maxAttemptsPerItem) return this.gateFailure(item, reasons);
    const lastFailure = clip(reasons.join("; "), FAILURE_CHARS);
    const needsPersonReason = disagreement(lastFailure, readIfExists(tirionSummaryPath(this.stateDir, item.id)));
    // Saved before the PR is touched: a restart then finishes this decision instead of asking the Verifier again.
    const decided = this.items.upsert({ ...current, attempts, lastFailure, needsPersonReason, personDecides: true });
    this.emit("gate_fail", current, `Gate failed: ${lastFailure}`, { reasons });
    return this.handOver(decided);
  }

  /** Close the PR with both sides in the comment, then NEEDS_PERSON. A PR that is already closed gets no second comment. */
  private async handOver(item: WorkItem): Promise<WorkItem> {
    const reason = item.needsPersonReason ?? "the Verifier and Tirion disagree";
    const branch = this.branchOf(item);
    const pr = await this.github.findPr(branch);
    const state = pr?.state.toUpperCase();
    if (pr && state === "MERGED") return this.markMerged(item, pr, "found merged");
    if (pr && state === "OPEN") {
      await this.github.closePr(pr.number, clip(`Night Crew leaves ${item.id} to a person after ${item.attempts} attempt(s). ${reason}`, 1000));
    }
    await this.git.deleteLocalBranch(branch);
    this.emit("needs_person", item, `Needs a person: ${reason}`);
    return this.items.transition(item.id, "NEEDS_PERSON", reason);
  }

  /** Poll every 30 s, up to `gateWaitMinutes`, until the required checks and the SonarQube PR gate are known. */
  private async waitForGate(item: WorkItem, n: number): Promise<{ snap: GateSnapshot; timedOut: boolean }> {
    const start = this.now();
    const deadline = start + this.config.gateWaitMinutes * 60_000;
    let lastLog = start;
    for (;;) {
      const snap = await this.snapshot(n);
      if (isDecided(snap)) return { snap, timedOut: false };
      const t = this.now();
      if (t >= deadline) return { snap, timedOut: true };
      if (t - lastLog >= GATE_WAIT_LOG_MS) {
        lastLog = t;
        const pending = (snap.checks ?? []).filter((c) => bucketOf(c) === "pending").map((c) => c.name);
        const what = pending.length > 0 ? pending.join(", ") : "checks to appear";
        this.emit("gate_wait", item, `Waiting on PR #${n} for ${Math.round((t - start) / 60_000)} min: ${what}; SonarQube gate ${snap.gate}.`);
      }
      await this.sleep(POLL_MS);
    }
  }

  private async snapshot(n: number): Promise<GateSnapshot> {
    let checks: PrCheck[] | null;
    try {
      checks = await this.github.prChecks(n, { required: true });
    } catch {
      checks = null; // gh exits 1 with "no required checks reported" until the first check registers
    }
    const done = checks !== null && checks.length > 0 && !checks.some((c) => bucketOf(c) === "pending");
    return { checks, gate: done ? await this.prGate(n) : "NONE" };
  }

  private async prGate(n: number): Promise<GateStatus> {
    try {
      return await this.sonar.qualityGate({ projectKey: this.config.sonar.targetProjectKey, pullRequest: n });
    } catch {
      return "NONE";
    }
  }

  /** The PR gate's failing conditions; empty when SonarQube can't say (the reason then stays generic). */
  private async prConditions(id: string, n: number): Promise<GateCondition[]> {
    if (this.sonar.failedConditions === undefined) return [];
    try {
      return await this.sonar.failedConditions({ projectKey: this.config.sonar.targetProjectKey, pullRequest: n });
    } catch (err) {
      this.warnLookup(id, `Could not read PR #${n}'s failed gate conditions`, err);
      return [];
    }
  }

  /** Failed checks that branch protection doesn't require: logged and noted, never blocking. */
  private async warnOptionalFailures(id: string, n: number, required: readonly PrCheck[]): Promise<void> {
    let all: PrCheck[];
    try {
      all = await this.github.prChecks(n);
    } catch {
      return;
    }
    const requiredNames = new Set(required.map((c) => c.name));
    const optional = failedChecks(all).filter((name) => !requiredNames.has(name));
    if (optional.length === 0) return;
    const msg = `Non-required checks failed on PR #${n} (not blocking): ${optional.join(", ")}`;
    this.emit("gate_warning", this.mustGet(id), msg, { checks: optional });
    this.addNote(id, `gate_warning: ${optional.join(", ")}`);
  }

  private async ruleCheck(item: WorkItem, branch: string): Promise<string[]> {
    await this.git.fetch();
    const base = await this.git.mergeBase("origin/main", `origin/${branch}`);
    const head = `origin/${branch}`;
    const stat = await this.git.diffStat(base, head);
    const problems = ruleProblems({
      stat,
      deleted: await this.git.deletedFiles(base, head),
      diff: await this.git.diff(base, head),
      allowed: this.allowedFiles(item),
      maxChangedLines: this.config.maxChangedLines,
      testDir: this.config.testDir,
      kind: item.kind,
    });
    const api = await publicApiProblems(
      { config: this.config, runner: this.runner },
      stat.files,
      (path) => this.git.showFile(base, path),
      (path) => this.git.showFile(head, path),
    );
    return [...problems, ...api];
  }

  private async prDiff(branch: string): Promise<string> {
    const base = await this.git.mergeBase("origin/main", `origin/${branch}`);
    return this.git.diff(base, `origin/${branch}`);
  }

  private allowedFiles(item: WorkItem): string[] {
    const fromBrief = allowedFilesIn(readIfExists(join(this.stateDir, "briefs", `${item.id}.md`)));
    return fromBrief ?? briefFromTemplate(item, "", this.config.testDir).allowedFiles;
  }

  // ---- GATE_PASSED → MERGED ----

  async merge(item: WorkItem): Promise<WorkItem> {
    const branch = this.branchOf(item);
    const pr = await this.github.findPr(branch);
    if (!pr) return this.gateFailure(item, [`no PR found for ${branch}`]);
    const settled = await this.settledPr(item, pr);
    if (settled) return settled;
    try {
      await this.github.mergePr(pr.number);
    } catch (err) {
      return this.afterMergeError(item, err);
    }
    return this.markMerged(item, pr, "merged");
  }

  /**
   * `gh pr merge` failed. A lost response can hide a merge that happened (the retry then says "already merged"), so
   * look again first. A network outage is thrown on, so the crew requeues the item; anything else is a gate failure.
   */
  private async afterMergeError(item: WorkItem, err: unknown): Promise<WorkItem> {
    const again = await this.github.findPr(this.branchOf(item));
    if (again?.state.toUpperCase() === "MERGED") return this.markMerged(item, again, "found merged");
    if (isTransientError(err)) throw err;
    return this.gateFailure(item, [`GitHub refused the merge: ${clip(errorText(err), 400)}`]);
  }

  /** MERGED, with the merge commit and time from GitHub (for the Scout's analysis check). */
  private async markMerged(item: WorkItem, pr: PullRequest, how: "merged" | "found merged"): Promise<WorkItem> {
    this.savePr(item.id, pr);
    const info = await mergeInfoSafely(this.github, pr.number, {
      timezone: this.config.timezone,
      onError: (msg) => this.emit("merge_info_failed", item, `Could not read PR #${pr.number}'s merge commit: ${clip(msg, 300)}`, { level: "warn" }),
    });
    if (info.mergeSha !== undefined || info.mergedAt !== undefined) this.items.upsert({ ...this.mustGet(item.id), ...info });
    this.crew.update({ consecutiveFailures: 0 });
    const msg = how === "merged" ? `Merged PR #${pr.number}: ${pr.url}` : `PR #${pr.number} was already merged: ${pr.url}`;
    this.emit(how === "merged" ? "merged" : "reconciled", item, msg, { url: pr.url });
    return this.items.transition(item.id, "MERGED", `PR #${pr.number}`);
  }

  /** A SKIPPED item whose PR is still open (e.g. its rework failed in the Builder): close the PR with the reason. */
  async closeIfSkipped(id: string): Promise<void> {
    const item = this.mustGet(id);
    if (this.dryRun || item.state !== "SKIPPED" || item.prNumber === undefined) return;
    const pr = await this.github.findPr(this.branchOf(item));
    if (pr?.state.toUpperCase() !== "OPEN") return;
    await this.github.closePr(pr.number, clip(`Night Crew skipped ${item.id}: ${item.skipReason ?? "no reason given"}`, 1000));
    this.emit("pr_closed", item, `Closed PR #${pr.number} because ${item.id} was skipped.`);
  }

  // ---- shared ----

  /** A merged or closed PR decides the item: MERGED or SKIPPED. Null when the PR is still open. */
  private async settledPr(item: WorkItem, pr: PullRequest): Promise<WorkItem | null> {
    const state = pr.state.toUpperCase();
    if (state === "MERGED") return this.markMerged(item, pr, "found merged");
    if (state !== "CLOSED") return null;
    const reason = `PR #${pr.number} was closed without merging`;
    this.savePr(item.id, pr);
    this.items.upsert({ ...this.mustGet(item.id), skipReason: reason });
    this.emit("skipped", item, `Skipped: ${reason}.`);
    return this.items.transition(item.id, "SKIPPED", reason);
  }

  /** Gate failure: collect reasons; REWORK while attempts remain, else close the PR, delete the branch, SKIPPED. */
  private async gateFailure(item: WorkItem, reasons: string[], conditions: readonly GateCondition[] = []): Promise<WorkItem> {
    const current = this.mustGet(item.id);
    const issues = current.prNumber === undefined ? [] : await this.prIssues(current.id, current.prNumber);
    const all = issues.length > 0 ? [...reasons, `SonarQube issues: ${issues.join(" | ")}`] : reasons;
    const reason = clip(all.join("; "), FAILURE_CHARS);
    const attempts = current.attempts + 1;
    this.emit("gate_fail", current, `Gate failed: ${reason}`, { reasons: all });
    if (attempts < this.config.maxAttemptsPerItem) return this.toRework(current, attempts, reason, conditions);
    return this.giveUp(current, attempts, reason);
  }

  private async toRework(item: WorkItem, attempts: number, reason: string, conditions: readonly GateCondition[]): Promise<WorkItem> {
    if (item.kind !== "coverage" && coverageFailed(conditions)) this.allowTestsInBrief(item);
    const branch = this.branchOf(item);
    const head = await this.branchHead(branch);
    this.items.upsert({ ...item, attempts, lastFailure: reason, ...(head === null ? {} : { reworkBaseSha: head }) });
    this.emit("rework", item, `Sending ${item.id} back to the Builder (attempt ${attempts + 1}): ${reason}`);
    return this.items.transition(item.id, "REWORK", reason);
  }

  private async giveUp(item: WorkItem, attempts: number, reason: string): Promise<WorkItem> {
    if (item.prNumber !== undefined) {
      // Never close a PR that merged after all.
      const pr = await this.github.findPr(this.branchOf(item));
      if (pr?.state.toUpperCase() === "MERGED") return this.markMerged(item, pr, "found merged");
    }
    this.items.upsert({ ...item, attempts, lastFailure: reason, skipReason: reason });
    if (item.prNumber !== undefined) {
      const comment = `Night Crew is giving up on ${item.id} after ${attempts} attempt(s): ${reason}`;
      await this.github.closePr(item.prNumber, clip(comment, 1000));
    }
    await this.git.deleteLocalBranch(this.branchOf(item));
    this.emit("skipped", item, `Skipped after ${attempts} attempt(s): ${reason}`);
    return this.items.transition(item.id, "SKIPPED", reason);
  }

  private async branchHead(branch: string): Promise<string | null> {
    if (await this.git.localBranchExists(branch)) return this.git.headSha(branch);
    return (await this.git.remoteBranchExists(branch)) ? this.git.headSha(`origin/${branch}`) : null;
  }

  private async prIssues(id: string, n: number): Promise<string[]> {
    try {
      const issues = await this.sonar.searchIssues({ projectKey: this.config.sonar.targetProjectKey, pullRequest: n, inNewCodePeriod: true });
      return issues.slice(0, MAX_PR_ISSUES).map(formatPrIssue);
    } catch (err) {
      this.warnLookup(id, `Could not read PR #${n}'s SonarQube issues`, err);
      return [];
    }
  }

  /** A failed optional lookup: a `warn` event with the item id and the error; the caller falls back. */
  private warnLookup(id: string, what: string, err: unknown): void {
    const error = err instanceof Error ? err.message : String(err);
    this.log?.event("gatekeeper", "warn", `${what}: ${error.slice(0, 300)}`, { item: id, data: { level: "warn", error: error.slice(0, 300) } });
  }

  /** A coverage gate failure: the rework may add tests for the new code to the module's test file (only add). */
  private allowTestsInBrief(item: WorkItem): void {
    const path = join(this.stateDir, "briefs", `${item.id}.md`);
    const existing = readIfExists(path);
    const brief =
      allowedFilesIn(existing) === null
        ? renderBrief(briefFromTemplate(item, item.message ?? "", this.config.testDir, this.config.maxChangedLines), this.config.briefConstraints)
        : existing;
    const testFile = testFileFor(item.file, this.config.testDir);
    writeTextAtomic(path, allowTestFile(brief, testFile));
    this.emit("rework_tests_allowed", item, `Coverage failed on the PR: the rework may add tests to ${testFile}.`, { testFile });
  }

  private savePr(id: string, pr: PullRequest): void {
    const item = this.mustGet(id);
    if (item.prNumber === pr.number && item.prUrl === pr.url) return;
    this.items.upsert({ ...item, prNumber: pr.number, prUrl: pr.url });
  }

  /** A history line that isn't a move (from = to), e.g. a gate warning. */
  private addNote(id: string, note: string): void {
    const item = this.mustGet(id);
    const entry = { ts: nowIso(this.config.timezone, new Date(this.now())), from: item.state, to: item.state, note };
    this.items.upsert({ ...item, history: [...item.history, entry] });
  }

  private branchOf(item: WorkItem): string {
    if (item.branch !== undefined) return item.branch;
    const branch = `${this.config.branchPrefix}${item.id}`;
    this.items.upsert({ ...this.mustGet(item.id), branch });
    return branch;
  }

  private mustGet(id: string): WorkItem {
    const item = this.items.get(id);
    if (!item) throw new Error(`unknown item ${id}`);
    return item;
  }

  private emit(event: string, item: WorkItem, msg: string, data?: Record<string, unknown>): void {
    const fields = { item: item.id, attempt: attemptNumber(item, this.config.maxAttemptsPerItem), ...(data ? { data } : {}) };
    this.log?.event("gatekeeper", event, msg, fields);
  }
}

function readIfExists(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}
