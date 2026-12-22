/**
 * Git helpers for the target repo (SPEC 5.3, 10). Every command goes through `exec.ts` with
 * `cwd = config.targetDir`. Destructive commands assert the cwd first.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { run } from "./exec.js";
import { trimTrailingSlashes } from "./sonar.js";
import type { Runner } from "./tirion.js";

export const GIT_TIMEOUT_MS = 120_000;
export const GIT_NETWORK_TIMEOUT_MS = 300_000;
const STDERR_TAIL_CHARS = 800;

/** Waits between tries of a network call: 15 s, 30 s, 60 s, 120 s, then 5 min each until 20 min have passed. */
export const NETWORK_BACKOFF_MS: readonly number[] = [15_000, 30_000, 60_000, 120_000];
export const NETWORK_STEADY_MS = 300_000;
export const NETWORK_MAX_WAIT_MS = 20 * 60_000;
/** Longest single sleep while waiting out an outage, so STOP is noticed within a minute. */
export const NETWORK_SLEEP_CHUNK_MS = 60_000;

/** stderr text that marks a failure as transient (a network blip, not a real refusal). Matched case-insensitively. */
export const TRANSIENT_MARKERS: readonly string[] = [
  "error connecting",
  "timeout",
  "timed out",
  "tls handshake",
  "could not resolve host",
  "connection reset",
];
/** HTTP 502, 503 and 504 as whole words (not inside a SHA or a longer number). */
const GATEWAY_STATUS = /\b50[234]\b/;
/** Only these programs make network calls whose failures are retried. */
const NETWORK_PROGRAMS: ReadonlySet<string> = new Set(["gh", "git"]);

/** A command that exited non-zero (or timed out). Carries a short stderr tail, never the environment. */
export class CommandError extends Error {
  constructor(
    readonly cmd: string[],
    readonly code: number | null,
    readonly stderr: string,
  ) {
    super(`${cmd.slice(0, 3).join(" ")} failed (exit ${String(code)}): ${stderr.trim().slice(-STDERR_TAIL_CHARS)}`);
    this.name = "CommandError";
  }
}

/** Run a command and return its stdout; throw a `CommandError` when it doesn't exit 0. */
export async function runChecked(
  runner: Runner,
  cmd: string[],
  opts: { cwd?: string; timeoutMs: number },
): Promise<string> {
  const res = await runner(cmd, opts);
  if (res.code !== 0 || res.timedOut) {
    throw new CommandError(cmd, res.code, res.timedOut ? `timed out. ${res.stderr}` : res.stderr);
  }
  return res.stdout;
}

/** True when `text` (a command's stderr or an error message) names a transient network failure. */
export function isTransientText(text: string): boolean {
  const lower = text.toLowerCase();
  return TRANSIENT_MARKERS.some((m) => lower.includes(m)) || GATEWAY_STATUS.test(text);
}

/** True for a `CommandError` from `gh` or `git` whose stderr names a transient network failure. */
export function isTransientError(err: unknown): err is CommandError {
  return err instanceof CommandError && NETWORK_PROGRAMS.has(err.cmd[0] ?? "") && isTransientText(err.stderr);
}

/** How network calls wait out an outage. Tests inject `sleep` and `now`; the crew adds the STOP check and the log. */
export interface NetworkRetry {
  sleep?: (ms: number) => Promise<void>;
  /** Clock in ms (default `Date.now`): the 20 min cap counts from the first failure, time spent in tries included. */
  now?: () => number;
  /** Checked between tries and after every sleep chunk: true gives up at once and throws the last error. */
  stopRequested?: () => boolean;
  /** Called once per outage (the first transient failure of a call), not once per try. */
  onWait?: (err: CommandError) => void;
  /** How long after the first failure to keep trying (default 20 min). */
  maxWaitMs?: number;
}

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** One outage of one call: when it started, how many waits so far, and how long they slept. */
interface Outage {
  start: number | undefined;
  waits: number;
  slept: number;
}

/** The next wait, or null to give up (STOP, or the cap has passed). Logs the outage on its first failure. */
function nextWait(o: Outage, net: NetworkRetry, err: CommandError): number | null {
  if (net.stopRequested?.() === true) return null;
  const now = net.now ?? Date.now;
  if (o.start === undefined) {
    o.start = now();
    net.onWait?.(err);
  }
  const max = net.maxWaitMs ?? NETWORK_MAX_WAIT_MS;
  // The sleeps count even when a fake clock doesn't move, so the cap always ends the retries.
  const elapsed = Math.max(now() - o.start, o.slept);
  if (elapsed >= max) return null;
  const step = NETWORK_BACKOFF_MS[o.waits] ?? NETWORK_STEADY_MS;
  o.waits++;
  return Math.min(step, max - elapsed);
}

/** Sleep `ms` in chunks of at most a minute; false as soon as STOP is requested. */
async function sleepUnlessStopped(o: Outage, net: NetworkRetry, ms: number): Promise<boolean> {
  const sleep = net.sleep ?? realSleep;
  let left = ms;
  while (left > 0) {
    const chunk = Math.min(NETWORK_SLEEP_CHUNK_MS, left);
    await sleep(chunk);
    o.slept += chunk;
    left -= chunk;
    if (net.stopRequested?.() === true) return false;
  }
  return true;
}

/**
 * Run `attempt` (given the try number, 0 first), retrying transient `gh`/`git` failures with backoff until 20 min
 * have passed since the first failure. Other errors are thrown at once; STOP throws the last error at once.
 */
export async function withNetworkRetry<T>(attempt: (tryNo: number) => Promise<T>, net: NetworkRetry = {}): Promise<T> {
  const outage: Outage = { start: undefined, waits: 0, slept: 0 };
  for (let tryNo = 0; ; tryNo++) {
    try {
      return await attempt(tryNo);
    } catch (err) {
      if (!isTransientError(err)) throw err;
      const wait = nextWait(outage, net, err);
      if (wait === null || !(await sleepUnlessStopped(outage, net, wait))) throw err;
    }
  }
}

export class UnsafeCwdError extends Error {
  constructor(cwd: string, targetDir: string) {
    super(`refusing a destructive git command: cwd ${cwd} is not targetDir ${targetDir}`);
    this.name = "UnsafeCwdError";
  }
}

export interface DiffStat {
  files: string[];
  added: number;
  deleted: number;
  /** added + deleted */
  changedLines: number;
  /** added + deleted per file (absent in hand-made stats). */
  fileLines?: Record<string, number>;
}

/** Changed lines outside `dir` (e.g. `testDir`); the whole count when the stat has no per-file numbers. */
export function changedLinesOutside(stat: DiffStat, dir: string): number {
  if (stat.fileLines === undefined) return stat.changedLines;
  const prefix = `${trimTrailingSlashes(dir)}/`;
  return Object.entries(stat.fileLines)
    .filter(([file]) => !file.startsWith(prefix))
    .reduce((sum, [, n]) => sum + n, 0);
}

/** Changed lines under `dir` (e.g. `testDir`); 0 when the stat has no per-file numbers. */
export function changedLinesInside(stat: DiffStat, dir: string): number {
  if (stat.fileLines === undefined) return 0;
  return Object.values(stat.fileLines).reduce((sum, n) => sum + n, 0) - changedLinesOutside(stat, dir);
}

export interface GitOptions {
  /** Defaults to `config.targetDir`. Only tests set it. */
  cwd?: string;
  runner?: Runner;
  /** `push` becomes a no-op that reports `pushed: false`. */
  dryRun?: boolean;
  /** Retry policy for `fetch` and `push` (the only network calls). */
  network?: NetworkRetry;
}

/** Count lines of a file's text the way `git diff --numstat` counts added lines. */
export function countLines(text: string): number {
  if (text === "") return 0;
  const n = text.split("\n").length;
  return text.endsWith("\n") ? n - 1 : n;
}

/** Parse `git diff --numstat` output. Binary files (`-\t-`) count as 0 lines. */
export function parseNumstat(out: string): DiffStat {
  const stat: DiffStat = { files: [], added: 0, deleted: 0, changedLines: 0, fileLines: {} };
  for (const line of out.split("\n")) {
    const [a, d, ...rest] = line.split("\t");
    if (a === undefined || d === undefined || rest.length === 0) continue;
    const file = rest.join("\t");
    const added = Number(a) || 0;
    const deleted = Number(d) || 0;
    stat.files.push(file);
    stat.added += added;
    stat.deleted += deleted;
    addFileLines(stat, file, added + deleted);
  }
  stat.changedLines = stat.added + stat.deleted;
  return stat;
}

function addFileLines(stat: DiffStat, file: string, n: number): void {
  stat.fileLines ??= {};
  stat.fileLines[file] = (stat.fileLines[file] ?? 0) + n;
}

/** Paths from `git status --porcelain=v1 -z` (renames off, so one path per entry). */
export function parsePorcelainZ(out: string): string[] {
  return out
    .split("\0")
    .filter((entry) => entry.length > 3)
    .map((entry) => entry.slice(3));
}

/** Removed lines that delete a test function, from a unified diff. */
export function removedTestDefLines(diff: string): string[] {
  return diff.split("\n").filter((line) => !line.startsWith("---") && /^-\s*def test_/.test(line));
}

const lines = (out: string): string[] => out.split("\n").map((l) => l.trim()).filter((l) => l !== "");

export class Git {
  readonly cwd: string;
  readonly targetDir: string;
  private readonly runner: Runner;
  private readonly dryRun: boolean;
  private readonly network: NetworkRetry;

  constructor(config: { targetDir: string }, opts: GitOptions = {}) {
    this.targetDir = config.targetDir;
    this.cwd = opts.cwd ?? config.targetDir;
    this.runner = opts.runner ?? run;
    this.dryRun = opts.dryRun ?? false;
    this.network = opts.network ?? {};
  }

  private git(args: string[], timeoutMs = GIT_TIMEOUT_MS): Promise<string> {
    return runChecked(this.runner, ["git", ...args], { cwd: this.cwd, timeoutMs });
  }

  /** True when the command exits 0; never throws for a non-zero exit. */
  private async gitOk(args: string[]): Promise<boolean> {
    const res = await this.runner(["git", ...args], { cwd: this.cwd, timeoutMs: GIT_TIMEOUT_MS });
    return res.code === 0 && !res.timedOut;
  }

  private assertTargetDir(): void {
    if (resolve(this.cwd) !== resolve(this.targetDir)) throw new UnsafeCwdError(this.cwd, this.targetDir);
  }

  async fetch(): Promise<void> {
    await withNetworkRetry(() => this.git(["fetch", "--prune", "origin"], GIT_NETWORK_TIMEOUT_MS), this.network);
  }

  remoteBranchExists(branch: string): Promise<boolean> {
    return this.gitOk(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`]);
  }

  localBranchExists(branch: string): Promise<boolean> {
    return this.gitOk(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  }

  async commitsAhead(branch: string, base = "origin/main"): Promise<number> {
    const out = await this.git(["rev-list", "--count", `${base}..${branch}`]);
    return Number.parseInt(out.trim(), 10) || 0;
  }

  async checkoutFresh(branch: string): Promise<void> {
    await this.git(["checkout", "-B", branch, "origin/main"]);
  }

  /** Detach HEAD at `ref` (e.g. `origin/main`) without touching any branch. */
  async checkoutDetached(ref: string): Promise<void> {
    await this.git(["checkout", "--detach", ref]);
  }

  /** Switch to an existing branch; git creates it from `origin/<branch>` when only the remote one exists. */
  async checkout(branch: string): Promise<void> {
    await this.git(["checkout", branch]);
  }

  async currentBranch(): Promise<string> {
    return (await this.git(["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  }

  async headSha(ref = "HEAD"): Promise<string> {
    return (await this.git(["rev-parse", "--verify", ref])).trim();
  }

  /** Tracked changes plus untracked files; ignored files don't count. */
  async changedFiles(): Promise<string[]> {
    return parsePorcelainZ(await this.git(["status", "--porcelain=v1", "-z", "-uall", "--no-renames"]));
  }

  async isDirty(): Promise<boolean> {
    return (await this.changedFiles()).length > 0;
  }

  /** `git reset --hard` then `git clean -fd`, only when the cwd is `targetDir`. */
  async discardChanges(): Promise<void> {
    this.assertTargetDir();
    await this.git(["reset", "--hard"]);
    await this.git(["clean", "-fd"]);
  }

  /** Changed lines and files from `base` to `head`, or to the working tree (untracked files included). */
  async diffStat(base: string, head?: string): Promise<DiffStat> {
    const stat = parseNumstat(await this.git(["diff", "--numstat", "--no-renames", ...range(base, head)]));
    if (head !== undefined) return stat;
    const untracked = lines(await this.git(["ls-files", "--others", "--exclude-standard"]));
    for (const file of untracked) {
      const added = countLines(readFileSync(join(this.cwd, file), "utf8"));
      stat.files.push(file);
      stat.added += added;
      stat.changedLines += added;
      addFileLines(stat, file, added);
    }
    return stat;
  }

  /** The best common ancestor of `a` and `b` (what `a...b` diffs against). */
  async mergeBase(a: string, b: string): Promise<string> {
    return (await this.git(["merge-base", a, b])).trim();
  }

  /** The unified diff from `base` to `head`. */
  diff(base: string, head: string): Promise<string> {
    return this.git(["diff", "--no-renames", base, head]);
  }

  /** The content of `path` at `ref`, or null when `ref` has no such file. An unknown `ref` throws. */
  async showFile(ref: string, path: string): Promise<string | null> {
    const entry = await this.git(["ls-tree", "--name-only", ref, "--", path]);
    return entry.trim() === "" ? null : this.git(["cat-file", "blob", `${ref}:${path}`]);
  }

  async deletedFiles(base: string, head?: string): Promise<string[]> {
    return lines(await this.git(["diff", "--name-only", "--no-renames", "--diff-filter=D", ...range(base, head)]));
  }

  /** Removed lines matching `^-\s*def test_`. */
  async removedTestDefs(base: string, head?: string): Promise<string[]> {
    return removedTestDefLines(await this.git(["diff", "-U0", "--no-renames", ...range(base, head)]));
  }

  async stageFiles(paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    await this.git(["add", "--", ...paths]);
  }

  async commit(message: string): Promise<string> {
    await this.git(["commit", "-m", message]);
    return this.headSha();
  }

  /** `git pull --ff-only origin <branch>` on the current branch; fails when it has diverged. */
  async pullFastForward(branch = "main"): Promise<void> {
    await withNetworkRetry(() => this.git(["pull", "--ff-only", "origin", branch], GIT_NETWORK_TIMEOUT_MS), this.network);
  }

  async push(branch: string): Promise<{ pushed: boolean }> {
    if (this.dryRun) return { pushed: false };
    await withNetworkRetry(() => this.git(["push", "-u", "origin", branch], GIT_NETWORK_TIMEOUT_MS), this.network);
    return { pushed: true };
  }

  /** Leave the branch (detached at `origin/main`) and delete it. No-op when it doesn't exist. */
  async deleteLocalBranch(branch: string): Promise<void> {
    if (!(await this.localBranchExists(branch))) return;
    if ((await this.currentBranch()) === branch) await this.git(["checkout", "--detach", "origin/main"]);
    await this.git(["branch", "-D", branch]);
  }
}

function range(base: string, head: string | undefined): string[] {
  return head === undefined ? [base] : [base, head];
}
