import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig, type CrewConfig } from "../../src/lib/config.js";
import {
  addedTestBlocks,
  CoverageChecker,
  CoverageError,
  hasAssertion,
  isUnder,
  parseCoverageJson,
  round2,
  testsWithoutAssert,
} from "../../src/lib/coverage.js";
import { Git } from "../../src/lib/git.js";
import type { RunResult } from "../../src/lib/exec.js";
import type { WorkItem } from "../../src/lib/types.js";
import { FakeWorld } from "../fixtures/fake-exec.js";

const ROOT = join(import.meta.dirname, "..", "..");
const FIXTURES = join(ROOT, "tests", "fixtures", "coverage");
const baseConfig = JSON.parse(readFileSync(join(ROOT, "config", "crew.config.json"), "utf8")) as Record<string, unknown>;
const FILE = "boltons/strutils.py";
const BRANCH = "nightcrew/NC-020";

const NEW_TEST_DIFF = [
  "diff --git a/tests/test_strutils.py b/tests/test_strutils.py",
  "--- a/tests/test_strutils.py",
  "+++ b/tests/test_strutils.py",
  "@@ -10,3 +10,9 @@ def test_old():",
  "     assert True",
  " ",
  "+",
  "+def test_slugify_unicode():",
  "+    assert strutils.slugify('é') == 'e'",
  "+",
  "+def test_bad_input():",
  "+    with pytest.raises(TypeError):",
  "+        strutils.slugify(None)",
  "",
].join("\n");

let dir: string;
let targetDir: string;
let stateDir: string;
let world: FakeWorld;
let reports: string[];
let pytest: Partial<RunResult>;
let jsonResult: Partial<RunResult>;
let measuredOn: string[];
let runId: string | undefined;

function config(patch: Record<string, unknown> = {}): CrewConfig {
  return parseConfig({ ...baseConfig, targetDir, pythonCmd: ["python"], testCmd: ["pytest", "-q"], minMinutesPerItem: 0, ...patch });
}

function checker(patch: Record<string, unknown> = {}): CoverageChecker {
  const cfg = config(patch);
  return new CoverageChecker({ config: cfg, stateDir, runner: world.runner, git: new Git(cfg, { runner: world.runner }), runId: () => runId });
}

function item(extra: Partial<WorkItem> = {}): WorkItem {
  return {
    id: "NC-020",
    kind: "coverage",
    title: "Raise coverage of boltons/strutils.py",
    sonarKeys: [],
    file: FILE,
    coverageBefore: 62.5,
    priority: 50,
    state: "FIXED",
    attempts: 0,
    branch: BRANCH,
    tirionSessionIds: [],
    costUsd: 0,
    omegaRunIds: [],
    createdAt: "2026-12-21T01:00:00+05:30",
    updatedAt: "2026-12-21T01:00:00+05:30",
    history: [],
    ...extra,
  };
}

function pythonCalls(): string[][] {
  return world.calls.filter((c) => c.cmd[0] === "python").map((c) => c.cmd);
}

/** Put the world on the item's branch with a committed change. */
function onBranch(numstat: string, diff: string): void {
  world.local.set(BRANCH, 1);
  world.current = BRANCH;
  world.numstat = numstat;
  world.diffU0 = diff;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nc-coverage-"));
  targetDir = join(dir, "target");
  stateDir = join(dir, "state");
  mkdirSync(targetDir, { recursive: true });
  world = new FakeWorld(targetDir);
  world.current = "nightcrew/NC-019";
  reports = [];
  pytest = { code: 0, stdout: "620 passed" };
  jsonResult = { code: 0 };
  measuredOn = [];
  runId = "2026-12-21-0100";
  world.overrides.push((cmd) => {
    if (cmd[0] !== "python") return undefined;
    if (cmd[3] === "run") return pytest;
    measuredOn.push(world.current);
    const name = reports.shift();
    if (jsonResult.code === 0 && name !== undefined) copyFileSync(join(FIXTURES, `${name}.json`), cmd[5] ?? "");
    return jsonResult;
  });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("baseline", () => {
  it("measures on a detached origin/main, writes only into state/cov, and returns to the previous branch", async () => {
    reports = ["baseline"];
    const { cache, measured } = await checker().baseline();
    expect(measured).toBe(true);
    expect(cache.files[FILE]).toBe(62.5);
    expect(cache.mainSha).toBe("sha-main-0");
    expect(cache.runId).toBe(runId);
    expect(measuredOn).toEqual(["HEAD"]);
    expect(world.current).toBe("nightcrew/NC-019");
    expect(world.commands).toContain("git checkout --detach origin/main");
    expect(world.commands).toContain("git checkout nightcrew/NC-019");

    const [runCmd, jsonCmd] = pythonCalls();
    expect(runCmd).toEqual(["python", "-m", "coverage", "run", "-m", "pytest", "-q", "-p", "no:cacheprovider"]);
    const covDir = join(stateDir, "cov");
    expect(jsonCmd).toEqual(["python", "-m", "coverage", "json", "-o", join(covDir, "baseline.json")]);
    const call = world.calls.find((c) => c.cmd[0] === "python");
    expect(call?.opts.cwd).toBe(targetDir);
    expect(call?.opts.env?.COVERAGE_FILE).toBe(join(covDir, ".coverage.baseline"));
    expect(existsSync(join(covDir, "baseline.json"))).toBe(true);
    expect(JSON.parse(readFileSync(join(covDir, "baseline.cache.json"), "utf8"))).toMatchObject({ mainSha: "sha-main-0", runId });
  });

  it("is reused within a run, even by a new checker after a restart", async () => {
    reports = ["baseline"];
    await checker().baseline();
    const again = await checker().baseline();
    expect(again.measured).toBe(false);
    expect(again.cache.files[FILE]).toBe(62.5);
    expect(pythonCalls()).toHaveLength(2);
  });

  it("is refreshed after a merge moves origin/main", async () => {
    reports = ["baseline", "gain"];
    const c = checker();
    await c.baseline();
    expect((await c.baseline()).measured).toBe(false);
    world.remote.set("main", 1);
    const after = await c.baseline();
    expect(after.measured).toBe(true);
    expect(after.cache.mainSha).toBe("sha-main-1");
    expect(after.cache.files[FILE]).toBe(75.25);
  });

  it("is measured again once in a new run", async () => {
    reports = ["baseline", "baseline"];
    await checker().baseline();
    runId = "2026-12-22-0100";
    expect((await checker().baseline()).measured).toBe(true);
  });

  it("refuses to measure on a dirty tree", async () => {
    world.changes.set("boltons/strutils.py", " M");
    await expect(checker().baseline()).rejects.toThrow(CoverageError);
    expect(world.commands).not.toContain("git checkout --detach origin/main");
  });

  it("returns to a detached HEAD, and restores it even when coverage json fails", async () => {
    world.current = "HEAD";
    jsonResult = { code: 1, stderr: "No data to report." };
    await expect(checker().baseline()).rejects.toThrow("coverage json failed (exit 1): No data to report.");
    expect(world.commands.at(-1)).toBe("git checkout --detach sha-HEAD-0");
  });

  it("measures even when some tests fail on main", async () => {
    reports = ["baseline"];
    pytest = { code: 1, stdout: "1 failed" };
    expect((await checker().baseline()).cache.files[FILE]).toBe(62.5);
  });
});

describe("checkCoverageItem", () => {
  async function withBaseline(): Promise<CoverageChecker> {
    reports = ["baseline"];
    const c = checker();
    await c.baseline();
    world.calls = [];
    return c;
  }

  it("passes when the gain is at least minGainPoints", async () => {
    const c = await withBaseline();
    onBranch("6\t0\ttests/test_strutils.py\n", NEW_TEST_DIFF);
    reports = ["gain"];
    const res = await c.checkCoverageItem(item());
    expect(res).toEqual({ ok: true, file: FILE, before: 62.5, after: 75.25, gain: 12.75 });
    const out = join(stateDir, "cov", "NC-020.json");
    expect(pythonCalls()[1]).toEqual(["python", "-m", "coverage", "json", "-o", out]);
    expect(existsSync(out)).toBe(true);
    expect(world.current).toBe(BRANCH);
  });

  it("fails below the threshold with a reason naming both numbers", async () => {
    const c = await withBaseline();
    onBranch("6\t0\ttests/test_strutils.py\n", NEW_TEST_DIFF);
    reports = ["small"];
    const res = await c.checkCoverageItem(item());
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toContain("62.5%");
    expect(res.reason).toContain("62.9%");
    expect(res.reason).toContain("required gain of 1 points");
    expect(res).toMatchObject({ before: 62.5, after: 62.9, gain: 0.4 });
  });

  it("writes to the given result path", async () => {
    const c = await withBaseline();
    onBranch("6\t0\ttests/test_strutils.py\n", NEW_TEST_DIFF);
    reports = ["gain"];
    const out = join(dir, "elsewhere.json");
    expect((await c.checkCoverageItem(item(), out)).ok).toBe(true);
    expect(existsSync(out)).toBe(true);
  });

  it("fails when a non-test file changed, without running the tests", async () => {
    const c = await withBaseline();
    onBranch(`6\t0\ttests/test_strutils.py\n1\t1\t${FILE}\n`, NEW_TEST_DIFF);
    const res = await c.checkCoverageItem(item());
    expect(res).toMatchObject({ ok: false, reason: `changed files outside tests/: ${FILE}` });
    expect(pythonCalls()).toHaveLength(0);
  });

  it("fails when a new test has no assert", async () => {
    const c = await withBaseline();
    const diff = ["+++ b/tests/test_strutils.py", "@@ -1,0 +1,3 @@", "+def test_runs():", "+    strutils.slugify('x')", ""].join("\n");
    onBranch("3\t0\ttests/test_strutils.py\n", diff);
    const res = await c.checkCoverageItem(item());
    expect(res).toMatchObject({ ok: false, reason: "test functions without assert or pytest.raises: tests/test_strutils.py::test_runs" });
  });

  it("fails when the tests fail", async () => {
    const c = await withBaseline();
    onBranch("6\t0\ttests/test_strutils.py\n", NEW_TEST_DIFF);
    reports = ["gain"];
    pytest = { code: 1, stdout: "1 failed, 620 passed" };
    const res = await c.checkCoverageItem(item());
    expect(res).toMatchObject({ ok: false, reason: "tests failed (exit 1): 1 failed, 620 passed", before: 62.5 });
  });

  it("fails on a test timeout", async () => {
    const c = await withBaseline();
    onBranch("6\t0\ttests/test_strutils.py\n", NEW_TEST_DIFF);
    reports = ["gain"];
    pytest = { code: null, timedOut: true, stderr: "killed" };
    const res = await c.checkCoverageItem(item());
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain("timed out after 600 s");
  });

  it("fails when coverage json fails", async () => {
    const c = await withBaseline();
    onBranch("6\t0\ttests/test_strutils.py\n", NEW_TEST_DIFF);
    jsonResult = { code: 2, stdout: "boom" };
    const res = await c.checkCoverageItem(item());
    expect(res).toMatchObject({ ok: false, reason: "coverage json failed (exit 2): boom" });
  });

  it("fails without a baseline", async () => {
    const res = await checker().checkCoverageItem(item());
    expect(res).toEqual({ ok: false, file: FILE, reason: "no coverage baseline for origin/main yet" });
  });

  it("counts a file missing from the baseline as 0%", async () => {
    const c = await withBaseline();
    onBranch("6\t0\ttests/test_strutils.py\n", NEW_TEST_DIFF);
    reports = ["gain"];
    const res = await c.checkCoverageItem(item({ file: "boltons/new.py" }));
    expect(res).toMatchObject({ ok: false, before: 0, after: 0, gain: 0 });
  });

  it("ignores a corrupt cache file", async () => {
    mkdirSync(join(stateDir, "cov"), { recursive: true });
    writeFileSync(join(stateDir, "cov", "baseline.cache.json"), JSON.stringify({ nope: 1 }));
    expect(checker().cached()).toBeUndefined();
  });
});

describe("helpers", () => {
  it("parses coverage JSON and normalises Windows paths", () => {
    const text = JSON.stringify({ files: { "boltons\\a.py": { summary: { percent_covered: 50 } } } });
    expect(parseCoverageJson(text)).toEqual({ "boltons/a.py": 50 });
    expect(parseCoverageJson(readFileSync(join(FIXTURES, "baseline.json"), "utf8"))[FILE]).toBe(62.5);
  });

  it("rejects invalid coverage JSON", () => {
    expect(() => parseCoverageJson("{")).toThrow("coverage JSON is not valid JSON");
    expect(() => parseCoverageJson(JSON.stringify({ files: { a: {} } }))).toThrow("percent_covered");
  });

  it("rounds and checks folders", () => {
    expect(round2(62.9 - 62.5)).toBe(0.4);
    expect(isUnder("tests/a.py", "tests/")).toBe(true);
    expect(isUnder("testsuite/a.py", "tests")).toBe(false);
    expect(hasAssertion(["self.assertEqual(a, b)"])).toBe(true);
    expect(hasAssertion(["x = 1"])).toBe(false);
  });

  it("finds new and rewritten test functions, including methods and async tests", () => {
    const diff = [
      "diff --git a/tests/test_a.py b/tests/test_a.py",
      "--- a/tests/test_a.py",
      "+++ b/tests/test_a.py",
      "@@ -1,4 +1,12 @@",
      " class TestThing:",
      "-    def test_old(self):",
      "+    def test_renamed(self):",
      "         value = make()",
      "+        assert value",
      "+",
      "+    async def test_async(self):",
      "+        await run()",
      "+",
      "+def helper():",
      "+    assert False",
      "\\ No newline at end of file",
      "diff --git a/tests/old.py b/tests/old.py",
      "--- a/tests/old.py",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-def test_gone():",
      "-    assert True",
      "",
    ].join("\n");
    expect(addedTestBlocks(diff)).toEqual([
      { file: "tests/test_a.py", name: "test_renamed", added: ["assert value"] },
      { file: "tests/test_a.py", name: "test_async", added: ["await run()"] },
    ]);
    expect(testsWithoutAssert(diff)).toEqual(["tests/test_a.py::test_async"]);
    expect(testsWithoutAssert(NEW_TEST_DIFF)).toEqual([]);
  });

  it("ends a block at a hunk boundary", () => {
    const diff = ["+++ b/t.py", "@@ -1 +1,2 @@", "+def test_a():", "@@ -9 +10,2 @@", "+    assert x", ""].join("\n");
    expect(testsWithoutAssert(diff)).toEqual(["t.py::test_a"]);
  });
});
