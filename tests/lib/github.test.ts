import { describe, expect, it } from "vitest";
import type { RunOptions, RunResult } from "../../src/lib/exec.js";
import { CommandError } from "../../src/lib/git.js";
import { GitHub, UnsafeRepoError } from "../../src/lib/github.js";

const REPO = "ishan5608/boltons-nightcrew";
const cfg = { targetRepo: REPO, upstreamRepo: "mahmoud/boltons" };

function fake(answers: Record<string, Partial<RunResult>>) {
  const calls: string[][] = [];
  const runner = async (cmd: string[], opts: RunOptions): Promise<RunResult> => {
    expect(opts.timeoutMs).toBeGreaterThan(0);
    calls.push(cmd);
    const a = answers[`${cmd[1]} ${cmd[2]}`] ?? {};
    return { code: a.code ?? 0, stdout: a.stdout ?? "", stderr: a.stderr ?? "", timedOut: false, durationMs: 1 };
  };
  return { calls, runner };
}

describe("GitHub construction", () => {
  it("throws when targetRepo equals upstreamRepo", () => {
    expect(() => new GitHub({ targetRepo: "Mahmoud/boltons", upstreamRepo: "mahmoud/boltons" })).toThrow(UnsafeRepoError);
  });

  it("throws when targetRepo is empty", () => {
    expect(() => new GitHub({ targetRepo: " ", upstreamRepo: "mahmoud/boltons" })).toThrow("targetRepo is empty");
  });
});

describe("GitHub calls", () => {
  it("creates an issue in the target repo and returns its url", async () => {
    const { calls, runner } = fake({ "issue create": { stdout: "Creating issue\nhttps://github.com/x/y/issues/9\n" } });
    const gh = new GitHub(cfg, { runner });
    expect(await gh.createIssue({ title: "Report", bodyFile: "/tmp/r.md" })).toBe("https://github.com/x/y/issues/9");
    expect(calls[0]).toEqual(["gh", "issue", "create", "--title", "Report", "--body-file", "/tmp/r.md", "--repo", REPO]);
  });

  it("finds the newest PR for a branch, or null", async () => {
    const { calls, runner } = fake({ "pr list": { stdout: '[{"number":7,"state":"OPEN","url":"u7"}]' } });
    const gh = new GitHub(cfg, { runner });
    expect(await gh.findPr("nightcrew/NC-1")).toEqual({ number: 7, state: "OPEN", url: "u7" });
    expect(calls[0]).toEqual(["gh", "pr", "list", "--head", "nightcrew/NC-1", "--state", "all", "--json", "number,state,url", "--repo", REPO]);
    const empty = new GitHub(cfg, { runner: fake({ "pr list": { stdout: "[]" } }).runner });
    expect(await empty.findPr("b")).toBeNull();
  });

  it("creates a PR and reads its number from the url", async () => {
    const { calls, runner } = fake({ "pr create": { stdout: "https://github.com/o/r/pull/12\n" } });
    const pr = await new GitHub(cfg, { runner }).createPr({ branch: "b", title: "NC-1: t", bodyFile: "/abs/body.md" });
    expect(pr).toEqual({ number: 12, url: "https://github.com/o/r/pull/12" });
    expect(calls[0]).toContain("--body-file");
    expect(calls[0]?.slice(-2)).toEqual(["--repo", REPO]);
  });

  it("fails when gh pr create prints no url", async () => {
    const { runner } = fake({ "pr create": { stdout: "oops" } });
    await expect(new GitHub(cfg, { runner }).createPr({ branch: "b", title: "t", bodyFile: "f" })).rejects.toThrow("no PR url");
  });

  it("reads checks even when gh exits non-zero for pending checks", async () => {
    const { runner } = fake({ "pr checks": { code: 8, stdout: '[{"name":"tests","state":"PENDING","bucket":"pending"}]' } });
    expect(await new GitHub(cfg, { runner }).prChecks(3)).toEqual([{ name: "tests", state: "PENDING", bucket: "pending" }]);
    const req = fake({ "pr checks": { stdout: "[]" } });
    await new GitHub(cfg, { runner: req.runner }).prChecks(3, { required: true });
    expect(req.calls[0]).toEqual(["gh", "pr", "checks", "3", "--required", "--json", "name,state,bucket", "--repo", REPO]);
    const bad = fake({ "pr checks": { code: 1, stdout: "", stderr: "no checks" } });
    await expect(new GitHub(cfg, { runner: bad.runner }).prChecks(3)).rejects.toThrow(CommandError);
  });

  it("merges and closes with --repo", async () => {
    const { calls, runner } = fake({});
    const gh = new GitHub(cfg, { runner });
    await gh.mergePr(5);
    await gh.closePr(5, "skipped: tests failed");
    expect(calls[0]).toEqual(["gh", "pr", "merge", "5", "--squash", "--delete-branch", "--repo", REPO]);
    expect(calls[1]).toEqual(["gh", "pr", "close", "5", "--comment", "skipped: tests failed", "--delete-branch", "--repo", REPO]);
  });

  it("throws a CommandError when gh fails", async () => {
    const { runner } = fake({ "pr merge": { code: 1, stderr: "branch protection" } });
    await expect(new GitHub(cfg, { runner }).mergePr(5)).rejects.toThrow(/branch protection/);
  });
});
