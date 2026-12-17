import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CommandError,
  countLines,
  Git,
  parseNumstat,
  parsePorcelainZ,
  removedTestDefLines,
  runChecked,
  UnsafeCwdError,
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
    expect(parseNumstat("3\t1\ta.py\n-\t-\timg.png\n\n")).toEqual({ files: ["a.py", "img.png"], added: 3, deleted: 1, changedLines: 4 });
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
    expect(await git.diffStat("HEAD")).toEqual({ files: ["a.py", "tests/test_new.py"], added: 4, deleted: 1, changedLines: 5 });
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

  it("throws a CommandError with the stderr on failure", async () => {
    world.overrides.push((cmd) => (cmd[1] === "commit" ? { code: 1, stderr: "nothing to commit" } : undefined));
    await expect(git.commit("m")).rejects.toThrow(/git commit -m failed \(exit 1\): nothing to commit/);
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
