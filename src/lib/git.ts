/**
 * Git helpers for the target repo (SPEC 5.3, 10). Every command goes through `exec.ts` with
 * `cwd = config.targetDir`. Destructive commands assert the cwd first.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { run } from "./exec.js";
import type { Runner } from "./tirion.js";

export const GIT_TIMEOUT_MS = 120_000;
export const GIT_NETWORK_TIMEOUT_MS = 300_000;
const STDERR_TAIL_CHARS = 800;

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
}

export interface GitOptions {
  /** Defaults to `config.targetDir`. Only tests set it. */
  cwd?: string;
  runner?: Runner;
  /** `push` becomes a no-op that reports `pushed: false`. */
  dryRun?: boolean;
}

/** Count lines of a file's text the way `git diff --numstat` counts added lines. */
export function countLines(text: string): number {
  if (text === "") return 0;
  const n = text.split("\n").length;
  return text.endsWith("\n") ? n - 1 : n;
}

/** Parse `git diff --numstat` output. Binary files (`-\t-`) count as 0 lines. */
export function parseNumstat(out: string): DiffStat {
  const stat: DiffStat = { files: [], added: 0, deleted: 0, changedLines: 0 };
  for (const line of out.split("\n")) {
    const [a, d, ...rest] = line.split("\t");
    if (a === undefined || d === undefined || rest.length === 0) continue;
    stat.files.push(rest.join("\t"));
    stat.added += Number(a) || 0;
    stat.deleted += Number(d) || 0;
  }
  stat.changedLines = stat.added + stat.deleted;
  return stat;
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

  constructor(config: { targetDir: string }, opts: GitOptions = {}) {
    this.targetDir = config.targetDir;
    this.cwd = opts.cwd ?? config.targetDir;
    this.runner = opts.runner ?? run;
    this.dryRun = opts.dryRun ?? false;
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
    await this.git(["fetch", "--prune", "origin"], GIT_NETWORK_TIMEOUT_MS);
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

  async push(branch: string): Promise<{ pushed: boolean }> {
    if (this.dryRun) return { pushed: false };
    await this.git(["push", "-u", "origin", branch], GIT_NETWORK_TIMEOUT_MS);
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
