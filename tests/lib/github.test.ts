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

  it("retries gh through a network blip, warning once per outage", async () => {
    let left = 2;
    const calls: string[][] = [];
    const runner = async (cmd: string[]): Promise<RunResult> => {
      calls.push(cmd);
      if (left-- > 0) return { code: 1, stdout: "", stderr: "error connecting to api.github.com", timedOut: false, durationMs: 1 };
      return { code: 0, stdout: '[{"number":7,"state":"OPEN","url":"u7"}]', stderr: "", timedOut: false, durationMs: 1 };
    };
    const slept: number[] = [];
    const warned: CommandError[] = [];
    const network = { sleep: async (ms: number) => void slept.push(ms), onWait: (e: CommandError) => warned.push(e) };
    const gh = new GitHub(cfg, { runner, network });
    expect(await gh.findPr("b")).toEqual({ number: 7, state: "OPEN", url: "u7" });
    expect(calls).toHaveLength(3);
    expect(slept).toEqual([15_000, 30_000]);
    expect(warned).toHaveLength(1);

    left = 1;
    const timedOut = { code: null, stdout: "", stderr: "", timedOut: true, durationMs: 1 };
    const pending = { code: 8, stdout: '[{"name":"tests","state":"PENDING"}]', stderr: "", timedOut: false, durationMs: 1 };
    const checks = new GitHub(cfg, { runner: async () => (left-- > 0 ? timedOut : pending), network });
    await expect(checks.prChecks(3)).resolves.toEqual([{ name: "tests", state: "PENDING" }]);
    expect(slept).toEqual([15_000, 30_000, 15_000]);
  });

  it("returns the PR a lost create response already opened, instead of failing with 'already exists'", async () => {
    const calls: string[] = [];
    let created = false;
    const runner = async (cmd: string[]): Promise<RunResult> => {
      calls.push(`${cmd[1]} ${cmd[2]}`);
      const done = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false, durationMs: 1 });
      if (cmd[2] === "list") return done(created ? '[{"number":12,"state":"OPEN","url":"https://github.com/o/r/pull/12"}]' : "[]");
      if (created) return { code: 1, stdout: "", stderr: "a pull request for branch b already exists", timedOut: false, durationMs: 1 };
      // The PR is created, but the response is lost.
      created = true;
      return { code: 1, stdout: "", stderr: "error connecting to api.github.com", timedOut: false, durationMs: 1 };
    };
    const gh = new GitHub(cfg, { runner, network: { sleep: async () => undefined } });
    expect(await gh.createPr({ branch: "b", title: "t", bodyFile: "f" })).toEqual({ number: 12, url: "https://github.com/o/r/pull/12" });
    expect(calls).toEqual(["pr create", "pr list"]);

    // No PR yet on the retry: create again.
    created = false;
    let blips = 1;
    const flaky = async (cmd: string[]): Promise<RunResult> =>
      cmd[2] === "create" && blips-- > 0
        ? { code: 1, stdout: "", stderr: "HTTP 502", timedOut: false, durationMs: 1 }
        : { code: 0, stdout: cmd[2] === "list" ? "[]" : "https://github.com/o/r/pull/13\n", stderr: "", timedOut: false, durationMs: 1 };
    const again = new GitHub(cfg, { runner: flaky, network: { sleep: async () => undefined } });
    expect(await again.createPr({ branch: "b", title: "t", bodyFile: "f" })).toEqual({ number: 13, url: "https://github.com/o/r/pull/13" });
  });

  it("does not retry a non-transient gh failure", async () => {
    const { calls, runner } = fake({ "pr list": { code: 1, stderr: "HTTP 404: Not Found" } });
    const slept: number[] = [];
    const gh = new GitHub(cfg, { runner, network: { sleep: async (ms) => void slept.push(ms) } });
    await expect(gh.findPr("b")).rejects.toThrow(/Not Found/);
    expect(calls).toHaveLength(1);
    expect(slept).toEqual([]);
  });

  it("throws a CommandError when gh fails", async () => {
    const { runner } = fake({ "pr merge": { code: 1, stderr: "branch protection" } });
    await expect(new GitHub(cfg, { runner }).mergePr(5)).rejects.toThrow(/branch protection/);
  });
});
