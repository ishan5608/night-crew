/**
 * GitHub CLI helpers (SPEC 11.3). Every call goes through `exec.ts` and passes `--repo config.targetRepo`.
 * Construction fails when the target repo is missing or is the upstream repo (SPEC 10).
 */
import { z } from "zod";
import { run } from "./exec.js";
import { CommandError, runChecked, withNetworkRetry, type NetworkRetry } from "./git.js";
import { nowIso } from "./time.js";
import type { Runner } from "./tirion.js";

export const GH_TIMEOUT_MS = 120_000;

export class UnsafeRepoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeRepoError";
  }
}

const prSchema = z.object({ number: z.number().int(), state: z.string(), url: z.string() });
export type PullRequest = z.infer<typeof prSchema>;

const checkSchema = z.object({
  name: z.string(),
  state: z.string(),
  bucket: z.string().optional(),
});
export type PrCheck = z.infer<typeof checkSchema>;

const mergeInfoSchema = z.object({
  mergeCommit: z.object({ oid: z.string() }).nullable().optional(),
  mergedAt: z.string().nullable().optional(),
});

/** Where and when a PR merged (`gh pr view --json mergeCommit,mergedAt`); fields are absent when unknown. */
export interface MergeInfo {
  mergeSha?: string;
  mergedAt?: string;
}

export interface GitHubOptions {
  runner?: Runner;
  cwd?: string;
  /** Retry policy for transient network failures (every `gh` call is a network call). */
  network?: NetworkRetry;
}

/**
 * `github.mergeInfo(n)` that never throws: a fake without it, or a failed lookup (reported to `onError`), gives `{}`.
 * The merge already happened, so missing facts only mean the analysis check falls back to dates.
 */
export async function mergeInfoSafely(
  github: { mergeInfo?: (n: number) => Promise<MergeInfo> },
  n: number,
  opts: { timezone: string; onError: (msg: string) => void },
): Promise<MergeInfo> {
  if (!github.mergeInfo) return {};
  const { onError } = opts;
  try {
    const info = await github.mergeInfo(n);
    const ms = info.mergedAt === undefined ? Number.NaN : Date.parse(info.mergedAt);
    // gh answers in UTC; keep the crew's ISO 8601 with the local offset.
    const out: MergeInfo = info.mergeSha === undefined ? {} : { mergeSha: info.mergeSha };
    if (Number.isFinite(ms)) out.mergedAt = nowIso(opts.timezone, new Date(ms));
    return out;
  } catch (err) {
    onError(err instanceof Error ? err.message : String(err));
    return {};
  }
}

export class GitHub {
  readonly repo: string;
  private readonly runner: Runner;
  private readonly cwd: string | undefined;
  private readonly network: NetworkRetry;

  constructor(config: { targetRepo: string; upstreamRepo: string }, opts: GitHubOptions = {}) {
    const target = config.targetRepo.trim();
    if (target === "") throw new UnsafeRepoError("targetRepo is empty: refusing to call gh");
    if (target.toLowerCase() === config.upstreamRepo.trim().toLowerCase()) {
      throw new UnsafeRepoError(`targetRepo ${target} equals upstreamRepo: refusing to call gh`);
    }
    this.repo = target;
    this.runner = opts.runner ?? run;
    this.cwd = opts.cwd;
    this.network = opts.network ?? {};
  }

  private gh(args: string[]): Promise<string> {
    return withNetworkRetry(() => this.ghOnce(args), this.network);
  }

  private ghOnce(args: string[]): Promise<string> {
    return runChecked(this.runner, ["gh", ...args, "--repo", this.repo], { cwd: this.cwd, timeoutMs: GH_TIMEOUT_MS });
  }

  private static listArgs(branch: string): string[] {
    return ["pr", "list", "--head", branch, "--state", "all", "--json", "number,state,url"];
  }

  private static firstPr(out: string): PullRequest | null {
    return z.array(prSchema).parse(JSON.parse(out))[0] ?? null;
  }

  /** The newest PR for `branch` in any state, or null. */
  async findPr(branch: string): Promise<PullRequest | null> {
    return GitHub.firstPr(await this.gh(GitHub.listArgs(branch)));
  }

  /**
   * Open a PR. A retry first looks for an open PR on the branch: when the first try's response was lost, the PR
   * exists and a second `gh pr create` would fail with "already exists".
   */
  createPr(opts: { branch: string; title: string; bodyFile: string }): Promise<{ number: number; url: string }> {
    return withNetworkRetry(async (tryNo) => {
      if (tryNo > 0) {
        const pr = GitHub.firstPr(await this.ghOnce(GitHub.listArgs(opts.branch)));
        if (pr?.state.toUpperCase() === "OPEN") return { number: pr.number, url: pr.url };
      }
      return this.createOnce(opts);
    }, this.network);
  }

  private async createOnce(opts: { branch: string; title: string; bodyFile: string }): Promise<{ number: number; url: string }> {
    const args = ["pr", "create", "--base", "main", "--head", opts.branch, "--title", opts.title, "--body-file", opts.bodyFile];
    const out = await this.ghOnce(args);
    const url = out.trim().split("\n").pop() ?? "";
    const match = /\/pull\/(\d+)/.exec(url);
    if (!match?.[1]) throw new Error(`gh pr create printed no PR url: ${url}`);
    return { number: Number(match[1]), url };
  }

  /**
   * Check runs on PR `n` (only the required ones with `required: true`). `gh pr checks` exits non-zero while
   * checks are pending or failing; the JSON still counts.
   */
  prChecks(n: number, opts: { required?: boolean } = {}): Promise<PrCheck[]> {
    const required = opts.required === true ? ["--required"] : [];
    const cmd = ["gh", "pr", "checks", String(n), ...required, "--json", "name,state,bucket", "--repo", this.repo];
    return withNetworkRetry(async () => {
      const res = await this.runner(cmd, { cwd: this.cwd, timeoutMs: GH_TIMEOUT_MS });
      try {
        return z.array(checkSchema).parse(JSON.parse(res.stdout));
      } catch {
        throw new CommandError(cmd, res.code, res.timedOut ? `timed out. ${res.stderr}` : res.stderr);
      }
    }, this.network);
  }

  /** The merge commit and time of PR `n` (empty when it hasn't merged). */
  async mergeInfo(n: number): Promise<MergeInfo> {
    const out = await this.gh(["pr", "view", String(n), "--json", "mergeCommit,mergedAt"]);
    const parsed = mergeInfoSchema.parse(JSON.parse(out));
    const info: MergeInfo = {};
    if (parsed.mergeCommit?.oid) info.mergeSha = parsed.mergeCommit.oid;
    if (parsed.mergedAt) info.mergedAt = parsed.mergedAt;
    return info;
  }

  async mergePr(n: number): Promise<void> {
    await this.gh(["pr", "merge", String(n), "--squash", "--delete-branch"]);
  }

  async closePr(n: number, comment: string): Promise<void> {
    await this.gh(["pr", "close", String(n), "--comment", comment, "--delete-branch"]);
  }

  /** Open an issue (the morning report, `report.postIssue`); returns the issue URL gh prints. */
  async createIssue(opts: { title: string; bodyFile: string }): Promise<string> {
    const out = await this.gh(["issue", "create", "--title", opts.title, "--body-file", opts.bodyFile]);
    return out.trim().split("\n").pop() ?? "";
  }
}
