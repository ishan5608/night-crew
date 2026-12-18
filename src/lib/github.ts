/**
 * GitHub CLI helpers (SPEC 11.3). Every call goes through `exec.ts` and passes `--repo config.targetRepo`.
 * Construction fails when the target repo is missing or is the upstream repo (SPEC 10).
 */
import { z } from "zod";
import { run } from "./exec.js";
import { CommandError, runChecked } from "./git.js";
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

export interface GitHubOptions {
  runner?: Runner;
  cwd?: string;
}

export class GitHub {
  readonly repo: string;
  private readonly runner: Runner;
  private readonly cwd: string | undefined;

  constructor(config: { targetRepo: string; upstreamRepo: string }, opts: GitHubOptions = {}) {
    const target = config.targetRepo.trim();
    if (target === "") throw new UnsafeRepoError("targetRepo is empty: refusing to call gh");
    if (target.toLowerCase() === config.upstreamRepo.trim().toLowerCase()) {
      throw new UnsafeRepoError(`targetRepo ${target} equals upstreamRepo: refusing to call gh`);
    }
    this.repo = target;
    this.runner = opts.runner ?? run;
    this.cwd = opts.cwd;
  }

  private gh(args: string[]): Promise<string> {
    return runChecked(this.runner, ["gh", ...args, "--repo", this.repo], { cwd: this.cwd, timeoutMs: GH_TIMEOUT_MS });
  }

  /** The newest PR for `branch` in any state, or null. */
  async findPr(branch: string): Promise<PullRequest | null> {
    const out = await this.gh(["pr", "list", "--head", branch, "--state", "all", "--json", "number,state,url"]);
    const prs = z.array(prSchema).parse(JSON.parse(out));
    return prs[0] ?? null;
  }

  async createPr(opts: { branch: string; title: string; bodyFile: string }): Promise<{ number: number; url: string }> {
    const out = await this.gh([
      "pr",
      "create",
      "--base",
      "main",
      "--head",
      opts.branch,
      "--title",
      opts.title,
      "--body-file",
      opts.bodyFile,
    ]);
    const url = out.trim().split("\n").pop() ?? "";
    const match = /\/pull\/(\d+)/.exec(url);
    if (!match?.[1]) throw new Error(`gh pr create printed no PR url: ${url}`);
    return { number: Number(match[1]), url };
  }

  /**
   * Check runs on PR `n` (only the required ones with `required: true`). `gh pr checks` exits non-zero while
   * checks are pending or failing; the JSON still counts.
   */
  async prChecks(n: number, opts: { required?: boolean } = {}): Promise<PrCheck[]> {
    const required = opts.required === true ? ["--required"] : [];
    const cmd = ["gh", "pr", "checks", String(n), ...required, "--json", "name,state,bucket", "--repo", this.repo];
    const res = await this.runner(cmd, { cwd: this.cwd, timeoutMs: GH_TIMEOUT_MS });
    try {
      return z.array(checkSchema).parse(JSON.parse(res.stdout));
    } catch {
      throw new CommandError(cmd, res.code, res.stderr);
    }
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
