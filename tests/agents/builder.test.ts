import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  Builder,
  briefFromTemplate,
  commitMessage,
  allowedFilesIn,
  countedLines,
  testLinesProblem,
  isSafeAnswer,
  refreshBrief,
  renderBrief,
  RETRY_DELAYS_MS,
  tirionSummaryPath,
  type BuilderOptions,
} from "../../src/agents/builder.js";
import { parseConfig, type CrewConfig } from "../../src/lib/config.js";
import { RunLog } from "../../src/lib/log.js";
import { CrewStateStore, ItemStore } from "../../src/lib/state.js";
import type { ItemState, LogEvent, WorkItem } from "../../src/lib/types.js";
import { FakeWorld } from "../fixtures/fake-exec.js";

const baseConfig = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "config", "crew.config.json"), "utf8")) as Record<
  string,
  unknown
>;

const FILE = "boltons/strutils.py";
const BRANCH = "nightcrew/NC-014";

let dir: string;
let targetDir: string;
let stateDir: string;
let world: FakeWorld;
let items: ItemStore;
let crew: CrewStateStore;
let sleeps: number[];

function config(patch: Record<string, unknown> = {}): CrewConfig {
  return parseConfig({
    ...baseConfig,
    targetDir,
    pythonCmd: ["python"],
    testCmd: ["pytest", "-q"],
    tirion: { command: ["tirion"], timeoutSec: 30 },
    minMinutesPerItem: 0,
    ...patch,
  });
}

function item(state: ItemState, extra: Partial<WorkItem> = {}): WorkItem {
  return {
    id: "NC-014",
    kind: "smell",
    title: "Remove redundant jump",
    sonarKeys: ["AX1", "AX2"],
    rule: "python:S3626",
    message: "Remove this redundant jump.",
    file: FILE,
    lines: [10, 12],
    priority: 60,
    state,
    attempts: 0,
    tirionSessionIds: [],
    costUsd: 0,
    omegaRunIds: [],
    createdAt: "2026-12-21T01:00:00+05:30",
    updatedAt: "2026-12-21T01:00:00+05:30",
    history: [],
    ...extra,
  };
}

function builder(opts: Partial<BuilderOptions> = {}): Builder {
  return new Builder({
    config: config(),
    items,
    crew,
    stateDir,
    runner: world.runner,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...opts,
  });
}

/** A Tirion run that edits the item's file within the limits. */
function goodFix(extra: Record<string, unknown> = {}) {
  return { code: 0, writes: { [FILE]: "x = 1\n" }, status: { [FILE]: " M" }, numstat: `1\t1\t${FILE}\n`, ...extra };
}

function tirionCalls(): string[][] {
  return world.calls.filter((c) => c.cmd[0] === "tirion").map((c) => c.cmd);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nc-builder-"));
  targetDir = join(dir, "target");
  stateDir = join(dir, "state");
  mkdirSync(join(targetDir, "boltons"), { recursive: true });
  mkdirSync(join(targetDir, "tests"), { recursive: true });
  world = new FakeWorld(targetDir);
  items = new ItemStore(join(stateDir, "items.json"), "Asia/Kolkata");
  crew = new CrewStateStore(join(stateDir, "crew.json"));
  crew.save({ runId: "2026-12-21-0100", startedAt: "2026-12-21T01:00:00+05:30", restarts: 0, budgetSpentUsd: 0, consecutiveFailures: 0, nextItemNumber: 15 });
  sleeps = [];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("reality checks", () => {
  it("PLANNED with a remote branch ahead goes straight to FIXED without Tirion", async () => {
    items.upsert(item("PLANNED"));
    world.remote.set(BRANCH, 2);
    const out = await builder().step("NC-014");
    expect(out.state).toBe("FIXED");
    expect(out.branch).toBe(BRANCH);
    expect(tirionCalls()).toHaveLength(0);
    expect(world.commands).not.toContain(`git checkout -B ${BRANCH} origin/main`);
  });

  it("BRANCHED with local commits ahead goes straight to FIXED without Tirion", async () => {
    items.upsert(item("BRANCHED", { branch: BRANCH }));
    world.local.set(BRANCH, 1);
    const out = await builder().step("NC-014");
    expect(out.state).toBe("FIXED");
    expect(tirionCalls()).toHaveLength(0);
  });

  it("PLANNED with nothing remote creates the branch from origin/main", async () => {
    items.upsert(item("PLANNED"));
    const out = await builder().step("NC-014");
    expect(out.state).toBe("BRANCHED");
    expect(world.commands).toContain(`git checkout -B ${BRANCH} origin/main`);
    expect(world.current).toBe(BRANCH);
  });

  it("PLANNED with an open PR jumps to PR_OPEN", async () => {
    items.upsert(item("PLANNED"));
    const github = { findPr: async () => ({ number: 7, state: "OPEN", url: "https://github.com/o/r/pull/7" }) };
    const out = await builder({ github }).step("NC-014");
    expect(out.state).toBe("PR_OPEN");
    expect(items.get("NC-014")?.prNumber).toBe(7);
    expect(out.history.at(-1)?.note).toContain("reconciled");
  });

  it("PLANNED ignores a closed PR", async () => {
    items.upsert(item("PLANNED"));
    const github = { findPr: async () => ({ number: 7, state: "CLOSED", url: "u" }) };
    expect((await builder({ github }).step("NC-014")).state).toBe("BRANCHED");
  });

  it("discards a dirty tree at BRANCHED before running Tirion", async () => {
    items.upsert(item("BRANCHED", { branch: BRANCH }));
    world.current = BRANCH;
    world.local.set(BRANCH, 0);
    world.changes.set("boltons/leftover.py", " M");
    world.tirion.push(goodFix());
    const runLog = new RunLog(join(dir, "run"), "r1", "Asia/Kolkata");
    const out = await builder({ log: runLog }).step("NC-014");
    expect(out.state).toBe("FIXED");
    const cmds = world.commands;
    const reset = cmds.indexOf("git reset --hard");
    const tirion = cmds.findIndex((c) => c.startsWith("tirion"));
    expect(reset).toBeGreaterThanOrEqual(0);
    expect(cmds.indexOf("git clean -fd")).toBeLessThan(tirion);
    expect(reset).toBeLessThan(tirion);
    const events = readFileSync(runLog.jsonlPath, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as LogEvent).event);
    expect(events).toContain("cleanup");
    expect(events).toContain("committed");
  });

  it("leaves other states alone", async () => {
    items.upsert(item("TESTED"));
    expect((await builder().step("NC-014")).state).toBe("TESTED");
    await expect(builder().step("NC-999")).rejects.toThrow("unknown item");
  });
});

describe("fix", () => {
  beforeEach(() => {
    items.upsert(item("BRANCHED", { branch: BRANCH }));
    world.current = BRANCH;
    world.local.set(BRANCH, 0);
  });

  it("logs the model that answered in tirion_end, and no field when Tirion doesn't say", async () => {
    const runLog = new RunLog(join(dir, "run"), "r1", "Asia/Kolkata");
    const models = ["claude-opus-5-6", null];
    const fixer = async () => ({ status: "failed" as const, outcomeStatus: null, finalText: null, sessionId: null, costUsd: null, usage: null, durationMs: 1, stderrTail: "", effectiveModel: models.shift() ?? null });
    const b = builder({ log: runLog, fixer });
    await b.step("NC-014");
    items.upsert(item("BRANCHED", { branch: BRANCH }));
    await b.step("NC-014");
    const logged = readFileSync(runLog.jsonlPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as LogEvent);
    expect(logged.filter((e) => e.event === "tirion_end").map((e) => e.data)).toEqual([
      { sessionId: null, costUsd: null, durationMs: 1, effectiveModel: "claude-opus-5-6" },
      { sessionId: null, costUsd: null, durationMs: 1 },
    ]);
  });

  it("commits the change, stores session and cost, and clears childPid", async () => {
    world.tirion.push(goodFix({ sessionId: "s-1", costMicros: 250_000, finalText: "Removed the jump." }));
    const pids: (number | undefined)[] = [];
    const watched = { update: (p: Parameters<CrewStateStore["update"]>[0]) => (pids.push(p.childPid), crew.update(p)) };
    const out = await builder({ crew: watched }).step("NC-014");
    expect(out.state).toBe("FIXED");
    expect(out.tirionSessionIds).toEqual(["s-1"]);
    expect(out.costUsd).toBeCloseTo(0.25);
    expect(world.commits).toEqual(["NC-014: Remove redundant jump [sonar AX1, AX2]"]);
    expect(world.staged).toEqual([[FILE]]);
    expect(pids).toEqual([world.pid, undefined]);
    expect(crew.load()?.childPid).toBeUndefined();
    const env = world.calls.find((c) => c.cmd[0] === "tirion")?.opts.env;
    expect(env?.TIRION_VORTEX_PROJECT).toBe("ishan5608_boltons-nightcrew");
    expect(readFileSync(tirionSummaryPath(stateDir, "NC-014"), "utf8")).toBe("Removed the jump.\n");
  });

  it("adds Tirion's cost to the crew's budgetSpentUsd", async () => {
    crew.update({ budgetSpentUsd: 1 });
    world.tirion.push(goodFix({ costMicros: 250_000 }));
    await builder().step("NC-014");
    expect(crew.load()?.budgetSpentUsd).toBeCloseTo(1.25);
  });

  it("writes a brief with every constraint and passes Tirion its absolute path", async () => {
    world.tirion.push(goodFix());
    const relState = relative(process.cwd(), stateDir);
    await builder({ stateDir: relState }).step("NC-014");
    const args = tirionCalls()[0] ?? [];
    const prompt = args[args.indexOf("--prompt") + 1] ?? "";
    const path = prompt.slice(1);
    expect(prompt.startsWith("@")).toBe(true);
    expect(isAbsolute(path)).toBe(true);
    expect(path).toBe(join(stateDir, "briefs", "NC-014.md"));
    const brief = readFileSync(path, "utf8");
    const constraints = config().briefConstraints;
    expect(constraints).toHaveLength(3);
    for (const line of constraints) expect(brief).toContain(line);
    expect(brief).toContain("Constraints:");
    expect(brief.trimEnd().endsWith("Do not commit, push, or create branches.")).toBe(true);
    expect(args).toContain("--cd");
    expect(args[args.indexOf("--cd") + 1]).toBe(targetDir);
  });

  it("uses the rule text when a lookup is given, and the message when it fails", async () => {
    world.tirion.push(goodFix());
    await builder({ ruleText: async () => "Jump statements should not be redundant" }).step("NC-014");
    expect(readFileSync(join(stateDir, "briefs", "NC-014.md"), "utf8")).toContain("Rule: Jump statements should not be redundant");
  });

  it.each([
    ["a file outside allowedFiles", { writes: { [FILE]: "x\n", "boltons/other.py": "y\n" }, status: { [FILE]: " M", "boltons/other.py": " M" } }, "outside allowedFiles"],
    ["too many changed lines", { writes: { [FILE]: "x\n" }, status: { [FILE]: " M" }, numstat: `100\t60\t${FILE}\n` }, "more than maxChangedLines 150"],
    ["a deleted test file", { writes: { [FILE]: "x\n" }, status: { [FILE]: " M" }, deleted: ["tests/test_strutils.py"] }, "deleted test files: tests/test_strutils.py"],
    ["a removed test function", { writes: { [FILE]: "x\n" }, status: { [FILE]: " M" }, diffU0: "--- a/x\n-def test_split():\n+pass\n" }, "removed test functions: def test_split():"],
  ])("fails the attempt on %s", async (_name, script, reason) => {
    world.tirion.push({ code: 0, ...script });
    const out = await builder().step("NC-014");
    expect(out.state).toBe("PLANNED");
    expect(out.attempts).toBe(1);
    expect(out.lastFailure).toContain(reason);
    expect(world.local.has(BRANCH)).toBe(false);
    expect(world.commits).toHaveLength(0);
    expect(world.changes.size).toBe(0);
  });

  describe("public API", () => {
    const OLD = "class D:\n    def update(self, E, **F):\n        return\n";
    const RENAMED = OLD.replace("E,", "other,");

    beforeEach(() => {
      world.realPublicApi = true;
    });

    it("fails the attempt that renames a public parameter, without a commit", async () => {
      world.files.set(`HEAD:${FILE}`, OLD);
      world.tirion.push(goodFix({ writes: { [FILE]: RENAMED } }));
      const runLog = new RunLog(join(dir, "run"), "r1", "Asia/Kolkata");
      const out = await builder({ log: runLog }).step("NC-014");
      expect(out.state).toBe("PLANNED");
      expect(out.lastFailure).toBe(`public API changed: ${FILE} D.update(E → other)`);
      expect(world.commits).toHaveLength(0);
      expect(world.staged).toHaveLength(0);
      expect(readFileSync(runLog.jsonlPath, "utf8")).toContain("rule_check_fail");
    });

    it("commits a change inside the function, and fails when the file is deleted", async () => {
      world.files.set(`HEAD:${FILE}`, OLD);
      world.tirion.push(goodFix({ writes: { [FILE]: OLD.replace("return", "pass") } }));
      expect((await builder().step("NC-014")).state).toBe("FIXED");
      items.upsert(item("BRANCHED", { branch: BRANCH }));
      world.local.set(BRANCH, 0);
      world.tirion.push(goodFix({ writes: { [FILE]: null }, status: { [FILE]: " D" } }));
      expect((await builder().step("NC-014")).lastFailure).toBe(`public API changed: ${FILE} D removed`);
    });

    it("lets a rework undo a rename its branch already has", async () => {
      items.upsert(item("REWORK", { branch: BRANCH, prNumber: 7, attempts: 1 }));
      world.files.set(`HEAD:${FILE}`, RENAMED);
      world.files.set(`sha-merge-base:${FILE}`, OLD);
      world.tirion.push(goodFix({ writes: { [FILE]: OLD } }));
      expect((await builder().step("NC-014")).state).toBe("FIXED");
    });

    it("fails a rework that edits only tests while its branch still has the rename", async () => {
      const TEST = "tests/test_strutils.py";
      items.upsert(item("REWORK", { branch: BRANCH, prNumber: 7, attempts: 1 }));
      mkdirSync(join(stateDir, "briefs"), { recursive: true });
      writeFileSync(join(stateDir, "briefs", "NC-014.md"), `Allowed files: ${FILE}, ${TEST}\n`);
      writeFileSync(join(targetDir, FILE), RENAMED);
      world.files.set(`sha-merge-base:${FILE}`, OLD);
      world.tirion.push({ code: 0, writes: { [TEST]: "x = 1\n" }, status: { [TEST]: " M" }, numstat: `1\t1\t${TEST}\n` });
      // Against HEAD only the test changed; against the merge base the renamed file did too.
      world.overrides.push((cmd) =>
        cmd.join(" ") === "git diff --numstat --no-renames sha-merge-base" ? { stdout: `1\t1\t${FILE}\n1\t1\t${TEST}\n` } : undefined,
      );
      const out = await builder().step("NC-014");
      expect(out.lastFailure).toBe(`public API changed: ${FILE} D.update(E → other)`);
      expect(world.commits).toHaveLength(0);
    });
  });

  it("skips the item on the second failed attempt", async () => {
    world.tirion.push({ code: 0 }, { code: 0 });
    const b = builder();
    expect((await b.step("NC-014")).state).toBe("PLANNED");
    expect((await b.step("NC-014")).state).toBe("BRANCHED");
    const out = await b.step("NC-014");
    expect(out.state).toBe("SKIPPED");
    expect(out.attempts).toBe(2);
    expect(out.skipReason).toBe("Tirion finished without changing any file");
  });

  describe("no change and a SonarQube re-read", () => {
    function logEvents(runLog: RunLog): LogEvent[] {
      return readFileSync(runLog.jsonlPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as LogEvent);
    }

    it("skips as stale after one Tirion call when SonarQube closed the issue, logging Tirion's text", async () => {
      const text = `_remove_injected_args is already small; the 20 in the brief looks old. ${"x".repeat(400)}`;
      world.tirion.push({ code: 0, finalText: text });
      const runLog = new RunLog(join(dir, "run"), "r1", "Asia/Kolkata");
      const refreshed: string[] = [];
      const refresh = async (i: WorkItem) => (refreshed.push(i.id), { open: false });
      const out = await builder({ log: runLog, refresh }).step("NC-014");
      expect(out.state).toBe("SKIPPED");
      expect(out.attempts).toBe(1);
      expect(out.skipReason).toMatch(/^stale: Tirion finished without changing any file and SonarQube no longer reports/);
      expect(refreshed).toEqual(["NC-014"]);
      expect(tirionCalls()).toHaveLength(1);
      const skipped = logEvents(runLog).find((e) => e.event === "skipped");
      expect(skipped?.data?.finalText).toBe(text.slice(0, 300));
    });

    it("retries as a normal failed attempt when SonarQube still reports the finding unchanged", async () => {
      world.tirion.push({ code: 0 }, { code: 0 });
      const b = builder({ refresh: async () => ({ open: true, lines: [10, 12], message: "Remove this redundant jump." }) });
      const first = await b.step("NC-014");
      expect(first.state).toBe("PLANNED");
      expect(first.attempts).toBe(1);
      expect(first.lastFailure).toBe("Tirion finished without changing any file");
      expect(existsSync(b.briefPath("NC-014"))).toBe(true);
      await b.step("NC-014");
      const out = await b.step("NC-014");
      expect(out.state).toBe("SKIPPED");
      expect(out.attempts).toBe(2);
      expect(out.skipReason).toBe("Tirion finished without changing any file");
    });

    it("doesn't re-read a REWORK item (its fix hasn't merged): the same commit goes back to the gate", async () => {
      items.upsert(item("REWORK", { branch: BRANCH, prNumber: 7, reworkBaseSha: "sha-base" }));
      world.local.set(BRANCH, 1);
      world.overrides.unshift((cmd) => (cmd[0] === "git" && cmd[1] === "rev-parse" ? { code: 0, stdout: "sha-base\n" } : undefined));
      world.tirion.push({ code: 0 });
      const calls: string[] = [];
      const out = await builder({ refresh: async (i) => (calls.push(i.id), { open: false }) }).step("NC-014");
      expect(calls).toEqual([]);
      expect(out).toMatchObject({ state: "FIXED", attempts: 0 });
      expect(out.skipReason).toBeUndefined();
      expect(tirionCalls()).toHaveLength(1);
    });

    it("retries with the new lines and a fresh brief when the finding moved", async () => {
      world.tirion.push({ code: 0, finalText: "Nothing to do at 10." });
      const runLog = new RunLog(join(dir, "run"), "r1", "Asia/Kolkata");
      const refresh = async () => ({ open: true, lines: [30, 31] as [number, number], message: "Remove this jump." });
      const b = builder({ log: runLog, refresh });
      const out = await b.step("NC-014");
      expect(out.state).toBe("PLANNED");
      expect(out.lines).toEqual([30, 31]);
      expect(out.message).toBe("Remove this jump.");
      expect(out.lastFailure).toBe("Tirion finished without changing any file; SonarQube now reports it at boltons/strutils.py:30-31 (Remove this jump.)");
      expect(existsSync(b.briefPath("NC-014"))).toBe(false);
      expect(logEvents(runLog).find((e) => e.event === "retry")?.data).toEqual({ finalText: "Nothing to do at 10." });
      world.tirion.push(goodFix());
      await b.step("NC-014");
      await b.step("NC-014");
      expect(readFileSync(b.briefPath("NC-014"), "utf8")).toContain("File: boltons/strutils.py, lines 30-31");
    });

    it("is a plain failed attempt when the re-read fails, and for hotspots", async () => {
      world.tirion.push({ code: 0 });
      const runLog = new RunLog(join(dir, "run"), "r1", "Asia/Kolkata");
      const out = await builder({ log: runLog, refresh: async () => Promise.reject(new Error("sonar down")) }).step("NC-014");
      expect(out.state).toBe("PLANNED");
      expect(out.lastFailure).toBe("Tirion finished without changing any file");
      expect(logEvents(runLog).find((e) => e.event === "refresh_failed")?.msg).toContain("sonar down");

      items.upsert(item("BRANCHED", { branch: BRANCH, kind: "hotspot" }));
      world.local.set(BRANCH, 0);
      world.current = BRANCH;
      world.tirion.push({ code: 0, finalText: "Looks risky." });
      const calls: string[] = [];
      const hot = await builder({ refresh: async (i) => (calls.push(i.id), { open: false }) }).step("NC-014");
      expect(hot.state).toBe("PLANNED");
      expect(calls).toEqual([]);
    });
  });

  it("feeds the last failure into the retry brief", async () => {
    items.upsert(item("BRANCHED", { branch: BRANCH, attempts: 1, lastFailure: "tests failed (exit 1)" }));
    world.tirion.push(goodFix());
    await builder().step("NC-014");
    expect(readFileSync(join(stateDir, "briefs", "NC-014.md"), "utf8")).toContain("Previous attempt failed because: tests failed (exit 1)");
  });

  describe("existing brief", () => {
    const briefFile = (): string => join(stateDir, "briefs", "NC-014.md");
    const plannerBrief = [
      "Item: NC-014 · python:S3626 · Planner title",
      "Do: planner instructions",
      `Allowed files: ${FILE}`,
      "",
      "Constraints:",
      "- keep python 3.7",
      "",
      "Do not commit, push, or create branches.",
      "",
    ].join("\n");

    beforeEach(() => {
      mkdirSync(join(stateDir, "briefs"), { recursive: true });
      writeFileSync(briefFile(), plannerBrief);
    });

    it("reuses the Planner's brief instead of overwriting it", async () => {
      world.tirion.push(goodFix());
      expect((await builder().step("NC-014")).state).toBe("FIXED");
      expect(readFileSync(briefFile(), "utf8")).toBe(plannerBrief);
    });

    it("adds the failure line on a retry, keeping constraints and the closing line", async () => {
      items.upsert(item("BRANCHED", { branch: BRANCH, attempts: 1, lastFailure: "tests failed (exit 1)" }));
      world.tirion.push(goodFix());
      await builder().step("NC-014");
      const text = readFileSync(briefFile(), "utf8");
      expect(text.match(/^Previous attempt failed because:/gm)).toHaveLength(1);
      expect(text).toContain("Previous attempt failed because: tests failed (exit 1)\n\nConstraints:\n- keep python 3.7");
      expect(text.startsWith("Item: NC-014 · python:S3626 · Planner title\nDo: planner instructions")).toBe(true);
      expect(text.trimEnd().split("\n").at(-1)).toBe("Do not commit, push, or create branches.");
    });

    it("replaces an older failure line", async () => {
      writeFileSync(briefFile(), plannerBrief.replace("\nConstraints:", "Previous attempt failed because: old reason\n\nConstraints:"));
      items.upsert(item("BRANCHED", { branch: BRANCH, attempts: 1, lastFailure: "new reason" }));
      world.tirion.push(goodFix());
      await builder().step("NC-014");
      const text = readFileSync(briefFile(), "utf8");
      expect(text).not.toContain("old reason");
      expect(text.match(/^Previous attempt failed because:/gm)).toEqual(["Previous attempt failed because:"]);
      expect(text).toContain("Previous attempt failed because: new reason");
      expect(text).toContain("Constraints:\n- keep python 3.7");
    });

    it("uses the brief's allowed files for the rule check", async () => {
      writeFileSync(briefFile(), plannerBrief.replace(`Allowed files: ${FILE}`, "Allowed files: boltons/other.py"));
      world.tirion.push(goodFix());
      const out = await builder().step("NC-014");
      expect(out.state).toBe("PLANNED");
      expect(out.lastFailure).toContain("outside allowedFiles (boltons/other.py)");
    });
  });

  it("moves a SAFE hotspot with no diff to NEEDS_PERSON", async () => {
    items.upsert(item("BRANCHED", { branch: BRANCH, kind: "hotspot" }));
    world.tirion.push({ code: 0, finalText: "SAFE: the hash is only a cache key." });
    const out = await builder().step("NC-014");
    expect(out.state).toBe("NEEDS_PERSON");
    expect(out.needsPersonReason).toBe("SAFE: the hash is only a cache key.");
    expect(out.attempts).toBe(0);
  });

  it("treats a non-SAFE empty hotspot answer as a failed attempt", async () => {
    items.upsert(item("BRANCHED", { branch: BRANCH, kind: "hotspot" }));
    world.tirion.push({ code: 0, finalText: "Looked at it." });
    expect((await builder().step("NC-014")).state).toBe("PLANNED");
  });

  it("reruns a retryable exit without using an attempt", async () => {
    world.tirion.push({ code: 75 }, { code: 75 }, goodFix());
    const out = await builder().step("NC-014");
    expect(out.state).toBe("FIXED");
    expect(out.attempts).toBe(0);
    expect(tirionCalls()).toHaveLength(3);
    expect(sleeps).toEqual([60_000, 120_000]);
  });

  it("counts an attempt after three retryable reruns", async () => {
    world.tirion.push({ code: 75 }, { code: 75 }, { code: 75 }, { code: 75 });
    const out = await builder().step("NC-014");
    expect(out.state).toBe("PLANNED");
    expect(out.attempts).toBe(1);
    expect(out.lastFailure).toContain("4 times");
    expect(sleeps).toEqual([...RETRY_DELAYS_MS]);
  });

  it("fails the attempt when Tirion fails", async () => {
    world.tirion.push({ code: 1, finalText: "permission refused" });
    const out = await builder().step("NC-014");
    expect(out.lastFailure).toBe("Tirion failed (failed): permission refused");
  });

  it("stages and commits an untracked file inside allowedFiles", async () => {
    items.upsert(item("BRANCHED", { branch: BRANCH, kind: "coverage", sonarKeys: [], file: FILE, coverageBefore: 40 }));
    world.tirion.push({ code: 0, writes: { "tests/test_new.py": "def test_a():\n    assert 1\n" } });
    const out = await builder().step("NC-014");
    expect(out.state).toBe("FIXED");
    expect(world.staged).toEqual([["tests/test_new.py"]]);
    expect(world.commits).toEqual(["NC-014: Remove redundant jump"]);
  });

  it("fails on an untracked file outside allowedFiles", async () => {
    world.tirion.push({ code: 0, writes: { [FILE]: "x\n", "notes.txt": "stray\n" }, status: { [FILE]: " M" } });
    const out = await builder().step("NC-014");
    expect(out.state).toBe("PLANNED");
    expect(out.lastFailure).toContain("notes.txt");
    expect(world.changes.has("notes.txt")).toBe(false);
  });
});

describe("test", () => {
  beforeEach(() => {
    items.upsert(item("FIXED", { branch: BRANCH }));
    world.local.set(BRANCH, 1);
  });

  it("runs testCmd in targetDir with COVERAGE_FILE under state/cov", async () => {
    const out = await builder().step("NC-014");
    expect(out.state).toBe("TESTED");
    const call = world.calls.find((c) => c.cmd[0] === "pytest");
    expect(call?.cmd).toEqual(["pytest", "-q"]);
    expect(call?.opts.cwd).toBe(targetDir);
    expect(call?.opts.timeoutMs).toBe(600_000);
    expect(call?.opts.env?.COVERAGE_FILE).toBe(join(stateDir, "cov", ".coverage.NC-014"));
    expect(world.commands).toContain(`git checkout ${BRANCH}`);
    expect(crew.load()?.childPid).toBeUndefined();
  });

  it("a test failure is a failed attempt", async () => {
    world.testResult = { code: 1, stdout: "1 failed, 620 passed" };
    const out = await builder().step("NC-014");
    expect(out.state).toBe("PLANNED");
    expect(out.lastFailure).toBe("tests failed (exit 1): 1 failed, 620 passed");
  });

  it("a timeout is a failed attempt, and a published item is skipped", async () => {
    items.upsert(item("FIXED", { branch: BRANCH, prNumber: 9 }));
    world.testResult = { code: null, timedOut: true, stderr: "killed" };
    const out = await builder().step("NC-014");
    expect(out.state).toBe("SKIPPED");
    expect(out.lastFailure).toContain("timed out after 600 s");
  });
});

describe("coverage items", () => {
  const FIXTURES = join(import.meta.dirname, "..", "fixtures", "coverage");
  let reports: string[];
  const TEST_FILE = "tests/test_strutils.py";
  const DIFF = [`+++ b/${TEST_FILE}`, "@@ -1,0 +1,2 @@", "+def test_x():", "+    assert strutils.slugify('a') == 'a'", ""].join("\n");

  function coverageBuilder(): Builder {
    return builder({ config: config({ pythonCmd: ["python"] }) });
  }

  beforeEach(() => {
    reports = [];
    world.overrides.push((cmd) => {
      if (cmd[0] !== "python") return undefined;
      const name = cmd[3] === "json" ? reports.shift() : undefined;
      if (name !== undefined) writeFileSync(cmd[5] ?? "", readFileSync(join(FIXTURES, `${name}.json`)));
      return { code: 0, stdout: "620 passed" };
    });
  });

  function events(): LogEvent[] {
    return readFileSync(join(dir, "runs", "r", "run.log.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as LogEvent);
  }

  async function branchAndCommit(log: RunLog): Promise<Builder> {
    items.upsert(item("PLANNED", { kind: "coverage", sonarKeys: [], file: FILE, coverageBefore: 62.5 }));
    reports = ["baseline"];
    const b = builder({ config: config({ pythonCmd: ["python"] }), log });
    expect((await b.step("NC-014")).state).toBe("BRANCHED");
    world.tirion.push({ code: 0, writes: { [TEST_FILE]: "def test_x():\n    assert 1\n" }, numstat: `2\t0\t${TEST_FILE}\n`, diffU0: DIFF });
    expect((await b.step("NC-014")).state).toBe("FIXED");
    return b;
  }

  it("measures the baseline before branching, then passes on a coverage gain", async () => {
    const log = new RunLog(join(dir, "runs", "r"), "r", "Asia/Kolkata");
    const b = await branchAndCommit(log);
    const cmds = world.commands;
    expect(cmds.indexOf("git checkout --detach origin/main")).toBeLessThan(cmds.indexOf(`git checkout -B ${BRANCH} origin/main`));
    reports = ["gain"];
    const out = await b.step("NC-014");
    expect(out.state).toBe("TESTED");
    expect(world.calls.some((c) => c.cmd[0] === "pytest")).toBe(false);
    const checks = events().filter((e) => e.event === "coverage_check");
    expect(checks.map((e) => e.data)).toEqual([
      { phase: "baseline", mainSha: "sha-main-0", file: FILE, before: 62.5 },
      { file: FILE, before: 62.5, after: 75.25, gain: 12.75, passed: true },
    ]);
    expect(crew.load()?.childPid).toBeUndefined();
  });

  it("a coverage gain below the threshold is a failed attempt with the reason as lastFailure", async () => {
    const log = new RunLog(join(dir, "runs", "r"), "r", "Asia/Kolkata");
    const b = await branchAndCommit(log);
    reports = ["small"];
    const out = await b.step("NC-014");
    expect(out.state).toBe("PLANNED");
    expect(out.lastFailure).toContain("from 62.5% to 62.9%");
    expect(events().at(-2)?.data).toMatchObject({ passed: false, before: 62.5, after: 62.9, gain: 0.4 });
  });

  it("reuses the baseline within the run", async () => {
    const planned = item("PLANNED", { kind: "coverage", sonarKeys: [], file: FILE });
    items.upsert(planned);
    reports = ["baseline"];
    const b = coverageBuilder();
    await b.step("NC-014");
    items.upsert({ ...planned, id: "NC-015" });
    expect((await b.step("NC-015")).state).toBe("BRANCHED");
    expect(world.calls.filter((c) => c.cmd[0] === "python")).toHaveLength(2);
  });
});

describe("rework", () => {
  beforeEach(() => {
    world.local.set(BRANCH, 1);
    world.remote.set(BRANCH, 1);
    world.current = "main";
    items.upsert(item("REWORK", { branch: BRANCH, attempts: 1, prNumber: 9, lastFailure: "SonarQube: new issue S1481", reworkBaseSha: world.sha(BRANCH) }));
  });

  it("adds a commit on top of the existing branch without resetting it", async () => {
    world.tirion.push(goodFix());
    const out = await builder().step("NC-014");
    expect(out.state).toBe("FIXED");
    expect(world.local.get(BRANCH)).toBe(2);
    expect(world.commands).toContain(`git checkout ${BRANCH}`);
    expect(world.commands.some((c) => c.startsWith("git checkout -B"))).toBe(false);
    expect(world.commands.some((c) => c.startsWith("git push"))).toBe(false);
    expect(readFileSync(join(stateDir, "briefs", "NC-014.md"), "utf8")).toContain("Previous attempt failed because: SonarQube: new issue S1481");
  });

  it("goes to FIXED when the branch already moved past reworkBaseSha", async () => {
    world.local.set(BRANCH, 2);
    const out = await builder().step("NC-014");
    expect(out.state).toBe("FIXED");
    expect(tirionCalls()).toHaveLength(0);
  });

  it("uses the remote head when there is no local branch", async () => {
    world.local.delete(BRANCH);
    world.remote.set(BRANCH, 3);
    expect((await builder().step("NC-014")).state).toBe("FIXED");
  });

  it.each(["smell", "hotspot"] as const)("no change in a %s rework goes to FIXED with the same commit and Tirion's new notes", async (kind) => {
    items.upsert(item("REWORK", { kind, branch: BRANCH, attempts: 1, prNumber: 9, reworkBaseSha: world.sha(BRANCH) }));
    const notes = "SAFE: the fix is right; a person should decide.";
    world.tirion.push({ code: 0, finalText: notes });
    const runLog = new RunLog(join(dir, "run"), "r1", "Asia/Kolkata");
    const out = await builder({ log: runLog }).step("NC-014");
    expect(out).toMatchObject({ state: "FIXED", attempts: 1 });
    expect(out.history.at(-1)?.note).toBe("no change in the rework: same commit");
    expect(world.local.get(BRANCH)).toBe(1);
    expect(world.commits).toEqual([]);
    expect(readFileSync(tirionSummaryPath(stateDir, "NC-014"), "utf8")).toBe(`${notes}\n`);
    expect(readFileSync(runLog.jsonlPath, "utf8")).toContain("rework_unchanged");
  });

  it("drops an earlier attempt's notes when Tirion ends without final text", async () => {
    mkdirSync(join(stateDir, "briefs"), { recursive: true });
    writeFileSync(tirionSummaryPath(stateDir, "NC-014"), "Old notes.\n");
    world.tirion.push(goodFix({ finalText: "" }));
    expect((await builder().step("NC-014")).state).toBe("FIXED");
    expect(existsSync(tirionSummaryPath(stateDir, "NC-014"))).toBe(false);
  });

  it("a failed rework skips the item and keeps the branch", async () => {
    world.tirion.push({ code: 1 });
    const out = await builder().step("NC-014");
    expect(out.state).toBe("SKIPPED");
    expect(world.local.get(BRANCH)).toBe(1);
  });
});

describe("brief helpers", () => {
  it("builds per-kind Do lines and allowed files", () => {
    expect(briefFromTemplate(item("PLANNED", { kind: "complexity" }), "").do).toContain("cognitive complexity of the function at boltons/strutils.py:10-12");
    expect(briefFromTemplate(item("PLANNED", { kind: "hotspot" }), "").do).toContain("start your final answer with `SAFE:`");
    const cov = briefFromTemplate(item("PLANNED", { kind: "coverage", coverageBefore: 42 }), "", "tests/");
    expect(cov.do).toContain("coverage now 42%");
    expect(cov.allowedFiles).toEqual(["tests/**"]);
    expect(cov.dont).toContain("change any non-test file");
    const bug = briefFromTemplate(item("PLANNED", { kind: "bug", lines: undefined, rule: undefined, message: undefined }), " ");
    expect(bug.do).toBe("Fix finding (no rule) at boltons/strutils.py. Keep behaviour identical.");
    expect(bug.allowedFiles).toEqual([FILE]);
  });

  it("states the line budget and the no-duplication rule", () => {
    const text = renderBrief(briefFromTemplate(item("PLANNED"), "", "tests", 150), []);
    expect(text).toContain("Keep the diff under 150 changed lines.");
    expect(text).toContain("Don't copy code blocks between functions: put a shared helper in one place.");
    expect(renderBrief(briefFromTemplate(item("PLANNED"), ""), [])).not.toContain("Keep the diff under");
  });

  it("counts test lines only for coverage items", () => {
    const stat = { files: ["a.py", "tests/t.py"], added: 30, deleted: 0, changedLines: 30, fileLines: { "a.py": 10, "tests/t.py": 20 } };
    expect(countedLines(stat, "smell", "tests")).toBe(10);
    expect(countedLines(stat, "coverage", "tests")).toBe(30);
  });

  it("caps test lines of a non-coverage item on their own", () => {
    const stat = { files: ["a.py", "tests/t.py"], added: 30, deleted: 0, changedLines: 30, fileLines: { "a.py": 10, "tests/t.py": 20 } };
    expect(testLinesProblem(stat, "smell", "tests", 20)).toBeNull();
    expect(testLinesProblem(stat, "smell", "tests/", 19)).toBe("changed 20 lines under tests/, more than maxChangedLines 19");
    expect(testLinesProblem(stat, "coverage", "tests", 5)).toBeNull();
  });

  it("renders without constraints and still ends with the no-commit line", () => {
    const text = renderBrief(briefFromTemplate(item("PLANNED", { rule: undefined, lines: undefined }), ""), []);
    expect(text).not.toContain("Constraints:");
    expect(text).toMatch(/^Item: NC-014 · Remove redundant jump\nFile: boltons\/strutils.py\n/);
    expect(text.endsWith("Do not commit, push, or create branches.\n")).toBe(true);
  });

  it("refreshes a brief without constraints and moves the closing line last", () => {
    const text = "Do: x\nDo not commit, push, or create branches.\nExtra note\n\n";
    expect(refreshBrief(text, "boom")).toBe("Do: x\nExtra note\nPrevious attempt failed because: boom\n\nDo not commit, push, or create branches.\n");
    expect(refreshBrief("Do: x\n")).toBe("Do: x\n\nDo not commit, push, or create branches.\n");
  });

  it("reads allowed files from a brief", () => {
    expect(allowedFilesIn("Allowed files: `a.py`, tests/**\n")).toEqual(["a.py", "tests/**"]);
    expect(allowedFilesIn("Allowed files: \n")).toBeNull();
    expect(allowedFilesIn("Do: x\n")).toBeNull();
  });

  it("formats commit messages and SAFE answers", () => {
    expect(commitMessage(item("FIXED", { sonarKeys: ["K"] }))).toBe("NC-014: Remove redundant jump [sonar K]");
    expect(isSafeAnswer("  SAFE: fine")).toBe(true);
    expect(isSafeAnswer(null)).toBe(false);
  });
});
