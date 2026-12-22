import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  changedLinesInside,
  changedLinesOutside,
  CommandError,
  countLines,
  Git,
  isTransientError,
  isTransientText,
  parseNumstat,
  parsePorcelainZ,
  removedTestDefLines,
  runChecked,
  UnsafeCwdError,
  withNetworkRetry,
} from "../../src/lib/git.js";
import { FakeWorld } from "../fixtures/fake-exec.js";

let dir: string;
let world: FakeWorld;
let git: Git;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nc-git-"));
  world = new FakeWorld(dir);
  git = new Git({ targetDir: dir }, { runner: world.runner });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("parsers", () => {
  it("counts lines like numstat", () => {
    expect(countLines("")).toBe(0);
    expect(countLines("a\nb\n")).toBe(2);
    expect(countLines("a\nb")).toBe(2);
  });

  it("parses numstat, counting binary files as 0 lines", () => {
    expect(parseNumstat("3\t1\ta.py\n-\t-\timg.png\n\n")).toEqual({
      files: ["a.py", "img.png"],
      added: 3,
      deleted: 1,
      changedLines: 4,
      fileLines: { "a.py": 4, "img.png": 0 },
    });
  });

  it("counts changed lines outside a folder, or all of them without per-file numbers", () => {
    const stat = parseNumstat("100\t20\tboltons/a.py\n90\t0\ttests/test_a.py\n");
    expect(changedLinesOutside(stat, "tests/")).toBe(120);
    expect(changedLinesOutside(stat, "other")).toBe(210);
    expect(changedLinesOutside({ files: ["tests/x.py"], added: 5, deleted: 0, changedLines: 5 }, "tests")).toBe(5);
    expect(changedLinesInside(stat, "tests/")).toBe(90);
    expect(changedLinesInside(stat, "other")).toBe(0);
    expect(changedLinesInside({ files: ["tests/x.py"], added: 5, deleted: 0, changedLines: 5 }, "tests")).toBe(0);
  });

  it("parses porcelain -z output", () => {
    expect(parsePorcelainZ(" M a.py\0?? tests/new file.py\0D  gone.py\0")).toEqual(["a.py", "tests/new file.py", "gone.py"]);
    expect(parsePorcelainZ("")).toEqual([]);
  });

  it("finds removed test definitions, ignoring the file header", () => {
    const diff = "--- a/tests/test_x.py\n+++ b/tests/test_x.py\n-    def test_one(self):\n-def helper():\n+def test_two():\n";
    expect(removedTestDefLines(diff)).toEqual(["-    def test_one(self):"]);
  });
});

describe("Git", () => {
  it("runs every command in targetDir with an argument array", async () => {
    await git.fetch();
    expect(world.calls[0]?.cmd).toEqual(["git", "fetch", "--prune", "origin"]);
    expect(world.calls[0]?.opts.cwd).toBe(dir);
  });

  it("reports branches and commits ahead", async () => {
    world.remote.set("b", 2);
    expect(await git.remoteBranchExists("b")).toBe(true);
    expect(await git.localBranchExists("b")).toBe(false);
    expect(await git.commitsAhead("origin/b")).toBe(2);
    expect(world.commands).toContain("git rev-list --count origin/main..origin/b");
  });

  it("checks out, reads the head and the current branch", async () => {
    await git.checkoutFresh("b");
    expect(await git.currentBranch()).toBe("b");
    expect(await git.headSha()).toBe("sha-b-0");
    await git.checkout("c");
    expect(world.current).toBe("c");
  });

  it("sees tracked and untracked changes", async () => {
    expect(await git.isDirty()).toBe(false);
    world.changes.set("a.py", " M").set("new.py", "??");
    expect(await git.changedFiles()).toEqual(["a.py", "new.py"]);
    expect(await git.isDirty()).toBe(true);
  });

  it("discards changes inside targetDir", async () => {
    world.changes.set("a.py", " M");
    await git.discardChanges();
    expect(world.commands).toEqual(["git reset --hard", "git clean -fd"]);
  });

  it("refuses to discard changes when the cwd is not targetDir", async () => {
    const other = new Git({ targetDir: dir }, { runner: world.runner, cwd: join(dir, "..") });
    await expect(other.discardChanges()).rejects.toThrow(UnsafeCwdError);
    expect(world.calls).toHaveLength(0);
  });

  it("adds untracked files to the working-tree diff stat", async () => {
    mkdirSync(join(dir, "tests"));
    writeFileSync(join(dir, "tests", "test_new.py"), "def test_a():\n    assert 1\n");
    world.changes.set("tests/test_new.py", "??");
    world.numstat = "2\t1\ta.py\n";
    expect(await git.diffStat("HEAD")).toEqual({
      files: ["a.py", "tests/test_new.py"],
      added: 4,
      deleted: 1,
      changedLines: 5,
      fileLines: { "a.py": 3, "tests/test_new.py": 2 },
    });
  });

  it("reads a file at a ref, null when the ref doesn't have it", async () => {
    world.files.set("HEAD:a.py", "x = 1\n");
    expect(await git.showFile("HEAD", "a.py")).toBe("x = 1\n");
    expect(await git.showFile("HEAD", "b.py")).toBeNull();
    expect(world.commands).toEqual(["git ls-tree --name-only HEAD -- a.py", "git cat-file blob HEAD:a.py", "git ls-tree --name-only HEAD -- b.py"]);
    world.overrides.push(() => ({ code: 128, stderr: "fatal: Not a valid object name nope" }));
    await expect(git.showFile("nope", "a.py")).rejects.toThrow(CommandError);
  });

  it("diffs two commits without untracked files", async () => {
    world.changes.set("x.py", "??");
    world.numstat = "1\t0\ta.py\n";
    world.deleted = ["tests/test_a.py"];
    world.diffU0 = "-def test_a():\n";
    expect((await git.diffStat("origin/main", "b")).files).toEqual(["a.py"]);
    expect(await git.deletedFiles("origin/main", "b")).toEqual(["tests/test_a.py"]);
    expect(await git.removedTestDefs("origin/main", "b")).toEqual(["-def test_a():"]);
    expect(world.commands).toContain("git diff --name-only --no-renames --diff-filter=D origin/main b");
  });

  it("finds the merge base and the full diff between two refs", async () => {
    world.diffU0 = "+x = 1\n";
    expect(await git.mergeBase("origin/main", "origin/b")).toBe("sha-merge-base");
    expect(await git.diff("sha-merge-base", "origin/b")).toBe("+x = 1\n");
    expect(world.commands).toEqual(["git merge-base origin/main origin/b", "git diff --no-renames sha-merge-base origin/b"]);
  });

  it("stages, commits and pushes", async () => {
    await git.checkoutFresh("b");
    await git.stageFiles([]);
    await git.stageFiles(["a.py"]);
    expect(await git.commit("NC-1: x")).toBe("sha-b-1");
    expect(await git.push("b")).toEqual({ pushed: true });
    expect(world.commands).toContain("git add -- a.py");
    expect(world.commands).toContain("git push -u origin b");
  });

  it("does not push in dry-run mode", async () => {
    const dry = new Git({ targetDir: dir }, { runner: world.runner, dryRun: true });
    expect(await dry.push("b")).toEqual({ pushed: false });
    expect(world.calls).toHaveLength(0);
  });

  it("deletes a local branch, leaving it first when checked out", async () => {
    await git.deleteLocalBranch("missing");
    await git.checkoutFresh("b");
    await git.deleteLocalBranch("b");
    expect(world.local.has("b")).toBe(false);
    expect(world.commands).toContain("git checkout --detach origin/main");
    expect(world.commands).toContain("git branch -D b");
  });

  it("fast-forwards the current branch from origin, and fails when it can't", async () => {
    await git.pullFastForward();
    expect(world.commands).toEqual(["git pull --ff-only origin main"]);
    world.overrides.push((cmd) => (cmd[1] === "pull" ? { code: 128, stderr: "fatal: Not possible to fast-forward" } : undefined));
    await expect(git.pullFastForward("dev")).rejects.toThrow(/Not possible to fast-forward/);
  });

  it("throws a CommandError with the stderr on failure", async () => {
    world.overrides.push((cmd) => (cmd[1] === "commit" ? { code: 1, stderr: "nothing to commit" } : undefined));
    await expect(git.commit("m")).rejects.toThrow(/git commit -m failed \(exit 1\): nothing to commit/);
  });
});

describe("network retries", () => {
  const BLIP = { code: 128, stderr: "fatal: unable to access 'https://github.com/x/y/': Could not resolve host: github.com" };

  function failing(times: number, answer: { code: number; stderr: string }, verb: string) {
    let left = times;
    world.overrides.unshift((cmd) => (cmd[1] === verb && left-- > 0 ? answer : undefined));
  }

  it("knows transient failures from real ones", () => {
    for (const s of ["error connecting to api.github.com", "i/o timeout", "Connection timed out", "TLS handshake failed", "HTTP 502", "503 Service", "(504)", "Could not resolve host: x", "connection reset by peer"]) {
      expect(isTransientText(s)).toBe(true);
    }
    for (const s of ["HTTP 404: Not Found", "commit 5021abc", "PR #1503", "5040 lines", "TLS certificate verify failed", "settles"]) {
      expect(isTransientText(s)).toBe(false);
    }
    expect(isTransientError(new Error("error connecting"))).toBe(false);
    expect(isTransientError(new CommandError(["gh"], 1, "error connecting"))).toBe(true);
    expect(isTransientError(new CommandError(["git", "push"], 128, "Could not resolve host"))).toBe(true);
    // "timeout" from Tirion or the tests is a real failure, not a network blip.
    expect(isTransientError(new CommandError(["tirion", "--prompt"], 1, "timeout after 900 s"))).toBe(false);
    expect(isTransientError(new CommandError(["pytest"], 1, "timed out. 504"))).toBe(false);
  });

  it("backs off 15 s, 30 s, 60 s, 120 s, then 5 min steps, sleeping at most a minute at a time, for 20 min", async () => {
    let tries = 0;
    const slept: number[] = [];
    const blip = async (): Promise<string> => {
      tries++;
      throw new CommandError(["gh", "pr", "list"], 1, "error connecting to api.github.com");
    };
    await expect(withNetworkRetry(blip, { sleep: async (ms) => void slept.push(ms) })).rejects.toThrow(CommandError);
    expect(slept.reduce((a, b) => a + b, 0)).toBe(20 * 60_000);
    expect(slept.every((ms) => ms <= 60_000)).toBe(true);
    expect(slept.slice(0, 4)).toEqual([15_000, 30_000, 60_000, 60_000]);
    // Waits 15 s, 30 s, 60 s, 120 s, 5 min × 3, then the last 75 s: 9 tries in all.
    expect(tries).toBe(9);
  });

  it("retries a push through a blip, warning once, and fetch too", async () => {
    const slept: number[] = [];
    const warned: CommandError[] = [];
    const net = { sleep: async (ms: number) => void slept.push(ms), onWait: (e: CommandError) => warned.push(e) };
    const g = new Git({ targetDir: dir }, { runner: world.runner, network: net });
    failing(2, BLIP, "push");
    expect(await g.push("b")).toEqual({ pushed: true });
    expect(world.commands.filter((c) => c.startsWith("git push"))).toHaveLength(3);
    expect(slept).toEqual([15_000, 30_000]);
    expect(warned).toHaveLength(1);
    failing(1, BLIP, "fetch");
    await g.fetch();
    expect(warned).toHaveLength(2);
  });

  it("does not retry a non-transient failure", async () => {
    const slept: number[] = [];
    const g = new Git({ targetDir: dir }, { runner: world.runner, network: { sleep: async (ms) => void slept.push(ms) } });
    failing(1, { code: 1, stderr: "remote: Permission denied" }, "push");
    await expect(g.push("b")).rejects.toThrow(/Permission denied/);
    expect(slept).toEqual([]);
  });

  it("stops within a minute when STOP appears during a 5 min wait", async () => {
    let tries = 0;
    const blip = async (): Promise<string> => {
      tries++;
      throw new CommandError(["gh", "pr", "list"], 1, "error connecting to api.github.com");
    };
    let waited = 0;
    let stopAt: number | undefined;
    const sleep = async (ms: number): Promise<void> => {
      waited += ms;
      // STOP appears 10 s into the first 5 min wait (after 15 + 30 + 60 + 120 s).
      if (waited > 225_000) stopAt ??= waited;
    };
    await expect(withNetworkRetry(blip, { sleep, stopRequested: () => stopAt !== undefined })).rejects.toThrow(/error connecting/);
    expect(tries).toBe(5);
    expect(waited - 225_000).toBeLessThanOrEqual(60_000);

    tries = 0;
    await expect(withNetworkRetry(blip, { sleep, stopRequested: () => true })).rejects.toThrow(/error connecting/);
    expect(tries).toBe(1);
  });

  it("counts slow tries toward the 20 min cap, from the first failure", async () => {
    let clock = 0;
    let tries = 0;
    const slept: number[] = [];
    // Every try hangs 5 min before failing.
    const slow = async (): Promise<string> => {
      tries++;
      clock += 300_000;
      throw new CommandError(["git", "push"], null, "timed out. ");
    };
    const net = { now: () => clock, sleep: async (ms: number) => void (slept.push(ms), (clock += ms)) };
    await expect(withNetworkRetry(slow, net)).rejects.toThrow(CommandError);
    // Failures at 5, 10.25, 15.75, 21.75 and 28.75 min: the 5th is over 20 min after the first, so it gives up there.
    // Counting sleeps alone would have gone on for 9 tries (about 65 min).
    expect(tries).toBe(5);
    expect(slept.reduce((a, b) => a + b, 0)).toBe(225_000);
    expect(clock).toBe(28.75 * 60_000);
  });
});

describe("runChecked", () => {
  it("reports a timeout", async () => {
    const runner = async () => ({ code: null, stdout: "", stderr: "", timedOut: true, durationMs: 1 });
    const err = await runChecked(runner, ["git", "fetch"], { timeoutMs: 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CommandError);
    expect((err as CommandError).message).toContain("timed out");
  });
});
