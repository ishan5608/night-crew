import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentWorkflowRunner, type AgentWorkflowRunOutput } from "@future-agi/omega-core";
import type { GitHubPort } from "../src/agents/gatekeeper.js";
import {
  budgetLevel,
  checkpointPath,
  checkpointProblem,
  CrewEnd,
  failClosedApproval,
  ModelCaps,
  traceFile,
  waitForQuota,
  crewPaths,
  defineRoles,
  FlagError,
  freshen,
  heartbeat,
  isIndeterminate,
  ITEM_STEPS,
  ITEM_WORKFLOW_ID,
  lastLogTs,
  newRunId,
  omegaFixer,
  parseCrewFlags,
  readCheckpoint,
  resumeLine,
  ROLE_DESCRIPTIONS,
  ruleTextLookup,
  runCrew,
  stepIndexOf,
  TIRION_FIX_TOOL,
  tirionFixTool,
  type CrewDeps,
  type CrewFlags,
  type CrewSonar,
  type SavedCheckpoint,
} from "../src/crew.js";
import { parseConfig, type CrewConfig } from "../src/lib/config.js";
import type { RunOptions, RunResult } from "../src/lib/exec.js";
import type { PrCheck, PullRequest } from "../src/lib/github.js";
import type { Runner } from "../src/lib/tirion.js";
import { RunLog } from "../src/lib/log.js";
import type { SonarIssue } from "../src/lib/sonar.js";
import { CrewStateStore, ItemStore, readJson, writeJsonAtomic } from "../src/lib/state.js";
import type { CrewState, ItemState, LogEvent, WorkItem } from "../src/lib/types.js";
import { FakeWorld, PREFLIGHT_ENV } from "./fixtures/fake-exec.js";
import { hasToken, scanDir } from "../src/lib/secretscan.js";

const baseConfig = JSON.parse(readFileSync(join(import.meta.dirname, "..", "config", "crew.config.json"), "utf8")) as Record<string, unknown>;

const FILE = "boltons/strutils.py";
/** 22:00 in Asia/Kolkata. */
const NOW = new Date("2026-12-20T16:30:00Z");
const RUN_ID = "2026-12-20-2200";
const OLD_RUN = "2026-12-19-2100";
const DEAD_PID = 2 ** 30;

let root: string;
let targetDir: string;
let world: FakeWorld;
let lines: string[];
let killed: number[];
let issues: SonarIssue[];
let ruleCalls: string[];

function config(patch: Record<string, unknown> = {}): CrewConfig {
  return parseConfig({ ...baseConfig, targetDir, pythonCmd: ["python"], testCmd: ["pytest", "-q"], tirion: { command: ["tirion"], timeoutSec: 30 }, minQueueToStart: 0, minMinutesPerItem: 0, ...patch });
}

const sonar: CrewSonar = {
  searchIssues: async () => issues,
  searchHotspots: async () => [],
  fileCoverage: async () => [],
  projectMeasures: async () => ({ bugs: 0, vulnerabilities: 0, codeSmells: issues.length, hotspots: 0, coverage: 80 }),
  qualityGate: async () => "OK",
  ruleDetails: async (key) => {
    ruleCalls.push(key);
    return { key, name: "Jump statements should not be redundant", description: "Remove it." };
  },
};

function deps(patch: Partial<CrewDeps> = {}): CrewDeps {
  return {
    config: config(),
    root,
    sonar,
    runner: world.runner,
    out: (line) => lines.push(line),
    now: () => NOW,
    sleep: async () => undefined,
    kill: (pid) => killed.push(pid),
    // No real model: every Planner and Verifier call fails, so they fall back (template brief, verifier skipped).
    providerFromModel: (model) => functionModel({ id: model, respond: () => new Error("429 rate limited") }),
    env: PREFLIGHT_ENV,
    ...patch,
  };
}

const flags = (patch: Partial<CrewFlags> = {}): CrewFlags => ({ dryRun: true, newRun: false, ...patch });

function item(id: string, state: ItemState, extra: Partial<WorkItem> = {}): WorkItem {
  return {
    id,
    kind: "smell",
    title: "Remove redundant jump",
    sonarKeys: [`key-${id}`],
    rule: "python:S3626",
    message: "Remove this redundant jump.",
    file: FILE,
    priority: 60,
    state,
    attempts: 0,
    tirionSessionIds: [],
    costUsd: 0,
    omegaRunIds: [],
    createdAt: "2026-12-19T21:00:00+05:30",
    updatedAt: "2026-12-19T21:00:00+05:30",
    history: [],
    ...extra,
  };
}

function goodFix() {
  return { code: 0, writes: { [FILE]: "x = 1\n" }, status: { [FILE]: " M" }, numstat: `1\t1\t${FILE}\n` };
}

function crewState(patch: Partial<CrewState> = {}): CrewState {
  return {
    runId: OLD_RUN,
    startedAt: "2026-12-20T21:00:00+05:30",
    lastHeartbeat: "2026-12-20T21:58:30+05:30",
    restarts: 0,
    budgetSpentUsd: 0,
    consecutiveFailures: 0,
    nextItemNumber: 5,
    ...patch,
  };
}

function allEvents(runId: string): LogEvent[] {
  const file = join(root, "runs", runId, "run.log.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as LogEvent);
}

/** The run's own events: the Reporter's `report_written` comes after `run_end` and is checked on its own. */
function events(runId: string): LogEvent[] {
  return allEvents(runId).filter((e) => e.event !== "report_written");
}

const names = (runId: string): string[] => events(runId).map((e) => e.event);
const paths = () => crewPaths(root);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nc-crew-"));
  targetDir = join(root, "target");
  mkdirSync(join(targetDir, "boltons"), { recursive: true });
  world = new FakeWorld(targetDir);
  world.overrides.push((cmd) => {
    if (cmd[0] !== "tirion") return undefined;
    if (cmd[1] === "vortex") return { code: 1, stderr: "not set up" };
    if (cmd[1] === "doctor") return { code: 0, stdout: '{"data":{}}' };
    return undefined;
  });
  lines = [];
  killed = [];
  issues = [];
  ruleCalls = [];
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("refusing to start", () => {
  it("refuses with a STOP file", async () => {
    writeFileSync(join(root, "STOP"), "");
    expect(await runCrew(flags(), deps())).toBe(1);
    expect(lines).toEqual(["A STOP file exists: remove STOP to start."]);
    expect(existsSync(paths().lock)).toBe(false);
    expect(world.calls).toHaveLength(0);
  });

  it("refuses when the lock's pid is alive, and leaves the lock alone", async () => {
    const lock = { pid: process.pid, runId: OLD_RUN, startedAt: "2026-12-20T21:00:00+05:30", host: "h" };
    writeJsonAtomic(paths().lock, lock);
    expect(await runCrew(flags(), deps())).toBe(1);
    expect(lines[0]).toMatch(/already running \(pid \d+/);
    expect(readJson(paths().lock, undefined)).toEqual(lock);
    expect(world.calls).toHaveLength(0);
  });

  it("refuses when preflight fails, ending the unstarted run and releasing the lock", async () => {
    expect(await runCrew(flags(), deps({ env: { SONAR_TOKEN: "fake-sonar-value" } }))).toBe(1);
    expect(names(RUN_ID)).toEqual(["run_start", "preflight_fail", "run_end"]);
    expect(events(RUN_ID)[1]?.data).toEqual({ check: "model provider key", resume: false });
    expect(lines[0]).toBe("Preflight failed: model provider key: no key for google: set GEMINI_API_KEY or GOOGLE_API_KEY. Not starting.");
    expect(existsSync(paths().lock)).toBe(false);
    expect(new CrewStateStore(paths().crew).load()?.endedAt).toBeDefined();
    expect(world.commands.some((c) => c.startsWith("tirion"))).toBe(false);
  });
});

describe("a new dry run", () => {
  it("scans, builds and tests the item, then stops at TESTED without push, PR or merge", async () => {
    issues = [{ key: "AX1", rule: "python:S3626", severity: "MINOR", message: "Remove this redundant jump.", component: `p:${FILE}`, type: "CODE_SMELL", line: 10 }];
    world.tirion.push(goodFix());
    expect(await runCrew(flags({ maxItems: 3 }), deps())).toBe(0);

    const items = new ItemStore(paths().items).load().list();
    expect(items.map((i) => [i.id, i.state])).toEqual([["NC-001", "TESTED"]]);
    const state = new CrewStateStore(paths().crew).load();
    expect(state?.runId).toBe(RUN_ID);
    expect(state?.endedAt).toBeDefined();
    expect(state?.currentItemId).toBeUndefined();
    expect(existsSync(paths().lock)).toBe(false);

    const ev = names(RUN_ID);
    expect(ev[0]).toBe("run_start");
    expect(ev).not.toContain("vortex_unavailable");
    expect(world.commands).not.toContain("tirion vortex status");
    expect(ev).toEqual(expect.arrayContaining(["preflight_ok", "scout_scan", "plan_fallback", "tirion_start", "tests_pass", "dry_run"]));
    expect(ev.at(-1)).toBe("run_end");
    expect(events(RUN_ID).at(-1)?.msg).toContain("queue empty");
    expect(world.commands.some((c) => c.startsWith("git push") || c.startsWith("gh pr create") || c.startsWith("gh pr merge"))).toBe(false);
    expect(ruleCalls).toEqual(["python:S3626"]);
    expect(readFileSync(join(root, "state", "briefs", "NC-001.md"), "utf8")).toContain("Rule: Jump statements should not be redundant. Remove it.");
    expect(existsSync(join(root, "runs", RUN_ID, "metrics.jsonl"))).toBe(true);
  });

  it("leaves an S117 finding on a public parameter to a person", async () => {
    issues = [2, 4].map((line) => ({ key: `AX${line}`, rule: "python:S117", severity: "MINOR", message: "Rename this parameter.", component: `p:${FILE}`, type: "CODE_SMELL", line }));
    world.realPublicApi = true;
    world.files.set(`origin/main:${FILE}`, "class D:\n    def update(self, E):\n        pass\n    def _update(self, E):\n        pass\n");
    world.tirion.push(goodFix());
    expect(await runCrew(flags({ maxItems: 3 }), deps())).toBe(0);
    const items = new ItemStore(paths().items).load().list();
    expect(items.map((i) => [i.sonarKeys, i.state, i.needsPersonReason])).toEqual([
      [["AX2"], "NEEDS_PERSON", "renaming a public parameter changes the API"],
      [["AX4"], "TESTED", undefined],
    ]);
  });

  it("ends a run with --new-run as abandoned and keeps the item numbering", async () => {
    new CrewStateStore(paths().crew).save(crewState({ nextItemNumber: 9 }));
    expect(await runCrew(flags({ newRun: true }), deps())).toBe(0);
    const old = events(OLD_RUN);
    expect(old.map((e) => e.event)).toEqual(["run_end"]);
    expect(old[0]?.data).toEqual({ abandoned: true });
    const state = new CrewStateStore(paths().crew).load();
    expect(state?.runId).toBe(RUN_ID);
    expect(state?.nextItemNumber).toBe(9);
    expect(state?.restarts).toBe(0);
  });

  it("writes the morning report after run_end, without a model call when nothing merged", async () => {
    new ItemStore(paths().items).load().upsert(item("NC-001", "PLANNED"));
    world.tirion.push(goodFix());
    const posts: string[] = [];
    const fetch = async (url: string) => (posts.push(url), { ok: true, status: 204 });
    expect(await runCrew(flags(), deps({ env: PREFLIGHT_ENV, fetch }))).toBe(0);
    const all = allEvents(RUN_ID);
    expect(all.map((e) => e.event).slice(-2)).toEqual(["run_end", "report_written"]);
    expect(all.at(-1)).toMatchObject({ agent: "reporter", data: { trigger: "run_end", words: "template" } });
    const md = readFileSync(join(root, "runs", RUN_ID, "MORNING_REPORT.md"), "utf8");
    expect(md).toContain("(dry run)");
    expect(md).toContain("| NC-001 |");
    expect(existsSync(join(root, "runs", RUN_ID, "MORNING_REPORT.html"))).toBe(true);
    expect(posts).toEqual([]);
    // Nothing merged, so there is nothing to ask a model.
    expect(new CrewStateStore(paths().crew).load()?.reporterCallsUsed).toBeUndefined();
    expect(md).toContain("Builder: This was a dry run, so nothing was meant to merge.");
  });

  it("writes a best-effort report from the crash handler and rethrows", async () => {
    new ItemStore(paths().items).load().upsert(item("NC-001", "PLANNED", { branch: "nightcrew/NC-001" }));
    const broken: GitHubPort = {
      findPr: async () => Promise.reject(new Error("gh exploded")),
      createPr: async () => Promise.reject(new Error("no")),
      prChecks: async () => [],
      mergePr: async () => undefined,
      closePr: async () => undefined,
    };
    await expect(runCrew(flags(), deps({ github: broken }))).rejects.toThrow("gh exploded");
    expect(allEvents(RUN_ID).at(-1)).toMatchObject({ event: "report_written", data: { trigger: "crash" } });
    expect(readFileSync(join(root, "runs", RUN_ID, "MORNING_REPORT.md"), "utf8")).toContain("no run_end yet");
    expect(existsSync(paths().lock)).toBe(false);
  });

  it("logs a failed scan and an item error, and keeps going", async () => {
    // Preflight's own scan and fetch succeed; every later one fails.
    let scans = 0;
    let fetches = 0;
    const broken: CrewSonar = { ...sonar, searchIssues: async () => (scans++ === 0 ? [] : Promise.reject(new Error("sonar down"))) };
    new ItemStore(paths().items).load().upsert(item("NC-001", "PLANNED"));
    world.overrides.unshift((cmd) => (cmd[0] === "git" && cmd[1] === "fetch" && fetches++ > 0 ? { code: 128, stderr: "network down" } : undefined));
    expect(await runCrew(flags({ dryRun: false }), deps({ sonar: broken }))).toBe(0);
    const ev = events(RUN_ID);
    expect(ev.find((e) => e.agent === "scout" && e.event === "error")?.msg).toContain("sonar down");
    expect(ev.find((e) => e.agent === "crew" && e.event === "error")?.msg).toMatch(/NC-001 stopped with an error: .*network down/);
  });
});

describe("resume", () => {
  beforeEach(() => {
    new CrewStateStore(paths().crew).save(crewState({ currentItemId: "NC-002", childPid: DEAD_PID }));
    const store = new ItemStore(paths().items).load();
    store.upsert(item("NC-001", "MERGED", { branch: "nightcrew/NC-001" }));
    store.upsert(item("NC-002", "BRANCHED", { branch: "nightcrew/NC-002", attempts: 1, priority: 90 }));
    store.upsert(item("NC-003", "QUEUED", { priority: 10 }));
    writeJsonAtomic(paths().lock, { pid: DEAD_PID, runId: OLD_RUN, startedAt: "2026-12-20T21:00:00+05:30", host: "h" });
  });

  it("resumes the unfinished run id, prints the resume line in bold, and starts with the interrupted item", async () => {
    world.changes.set(FILE, " M");
    world.local.set("nightcrew/NC-002", 0);
    world.current = "nightcrew/NC-002";
    world.tirion.push(goodFix());
    expect(await runCrew(flags({ maxItems: 1 }), deps())).toBe(0);

    const state = new CrewStateStore(paths().crew).load();
    expect(state?.runId).toBe(OLD_RUN);
    expect(state?.restarts).toBe(1);
    expect(state?.childPid).toBeUndefined();
    expect(existsSync(join(root, "runs", RUN_ID))).toBe(false);

    const expected =
      "Resuming NC-002 at BRANCHED: discarded unfinished edits, retrying (attempt 2). Skipping 1 items already merged. Stopped at 21:58:30, down for 2 min.";
    expect(lines).toContain(`\u001b[1m${expected}\u001b[0m`);
    const ev = events(OLD_RUN);
    expect(ev.map((e) => e.event).slice(0, 4)).toEqual(["restart_detected", "preflight_ok", "cleanup", "resume"]);
    expect(ev[0]?.msg).toBe("Restart detected. Last heartbeat 21:58:30");
    expect(ev.find((e) => e.event === "resume")?.msg).toBe(expected);
    expect(ev.map((e) => e.event)).not.toContain("run_start");
    expect(events(OLD_RUN).at(-1)?.msg).toContain("--max-items 1 reached");

    const items = new ItemStore(paths().items).load();
    expect(items.get("NC-002")?.state).toBe("TESTED");
    expect(items.get("NC-003")?.state).toBe("QUEUED");
    // Merged items are never worked again; the Scout verifies this one because its key is no longer open.
    expect(items.get("NC-001")?.state).toBe("VERIFIED");
    expect(world.commands.some((c) => c.includes("nightcrew/NC-001"))).toBe(false);
    expect(killed).toEqual([]);
  });

  it("kills a leftover child that is still alive", async () => {
    new CrewStateStore(paths().crew).update({ childPid: process.pid });
    expect(await runCrew(flags({ maxItems: 1, hours: 0.001 }), deps())).toBe(0);
    expect(killed).toEqual([process.pid]);
    expect(names(OLD_RUN)).toContain("killed_leftover_child");
  });

  it("reconciles an item whose PR already merged", async () => {
    world.prs = [{ number: 7, state: "MERGED", url: "u7" }];
    expect(await runCrew(flags({ maxItems: 1 }), deps())).toBe(0);
    const merged = new ItemStore(paths().items).load().get("NC-002");
    expect(merged?.prNumber).toBe(7);
    // The Scout's scan right after may already verify it (its key is no longer open).
    expect(merged?.history.find((h) => h.to === "MERGED")?.note).toMatch(/^reconciled: PR #7 merged/);
    expect(names(OLD_RUN)).toContain("reconciled");
  });

  it("ends at once when the run is past its hours", async () => {
    new CrewStateStore(paths().crew).update({ startedAt: "2026-12-20T13:00:00+05:30" });
    expect(await runCrew(flags(), deps())).toBe(0);
    expect(events(OLD_RUN).at(-1)?.msg).toContain("8 h limit reached");
    expect(world.calls.filter((c) => c.cmd[0] === "tirion" && c.cmd[1] === "--prompt")).toHaveLength(0);
  });

  it("finishes the step and stops when a STOP file appears", async () => {
    world.local.set("nightcrew/NC-002", 0);
    world.current = "nightcrew/NC-002";
    world.tirion.push(goodFix());
    world.overrides.unshift((cmd) => {
      if (cmd[0] === "tirion" && cmd[1] === "--prompt") writeFileSync(join(root, "STOP"), "");
      return undefined;
    });
    expect(await runCrew(flags(), deps())).toBe(0);
    expect(new ItemStore(paths().items).load().get("NC-002")?.state).toBe("FIXED");
    const ev = names(OLD_RUN);
    expect(ev.slice(-2)).toEqual(["stop_file", "run_end"]);
  });
});

describe("helpers", () => {
  it("parses flags", () => {
    expect(parseCrewFlags([])).toEqual({ dryRun: false, newRun: false });
    expect(parseCrewFlags(["--hours", "1.5", "--max-items", "3", "--dry-run", "--new-run"])).toEqual({
      hours: 1.5,
      maxItems: 3,
      dryRun: true,
      newRun: true,
    });
    expect(() => parseCrewFlags(["--max-items", "1.5"])).toThrow(FlagError);
    expect(() => parseCrewFlags(["--hours"])).toThrow("--hours needs a positive number");
    expect(() => parseCrewFlags(["--nope"])).toThrow("unknown flag --nope");
  });

  it("makes run ids from local time", () => {
    expect(newRunId("2026-12-21T03:12:40+05:30")).toBe("2026-12-21-0312");
  });

  it("writes resume lines without an item or heartbeat", () => {
    expect(resumeLine({ maxAttempts: 2, discarded: false, merged: 0, now: "2026-12-21T03:14:00+05:30" })).toBe(
      "Resuming the run: no item was in progress. Skipping 0 items already merged.",
    );
    expect(resumeLine({ item: item("NC-1", "TESTED"), maxAttempts: 2, discarded: false, merged: 2, now: "x" })).toContain("at TESTED: continuing (attempt 1)");
    expect(resumeLine({ maxAttempts: 2, discarded: true, merged: 0, now: "" })).toContain("after discarding unfinished edits");
  });

  it("caches rule text per rule, but not failures", async () => {
    let calls = 0;
    let fail = true;
    const lookup = ruleTextLookup(
      {
        ruleDetails: async (key) => {
          calls++;
          if (fail) throw new Error("down");
          return { key, name: "Name", description: key === "long" ? "d".repeat(700) : "" };
        },
      },
      "org",
    );
    await expect(lookup("r")).rejects.toThrow("down");
    fail = false;
    expect(await lookup("r")).toBe("Name");
    expect(await lookup("r")).toBe("Name");
    expect(calls).toBe(2);
    expect((await lookup("long")).endsWith("…")).toBe(true);
  });

  it("writes a heartbeat with the current item", () => {
    const crew = new CrewStateStore(paths().crew);
    crew.save(crewState({ currentItemId: "NC-1" }));
    const items = new ItemStore(paths().items);
    items.upsert(item("NC-1", "FIXED"));
    const log = new RunLog(join(root, "runs", "hb"), "hb", "Asia/Kolkata", { now: () => NOW });
    const cfg = config();
    heartbeat({ config: cfg, now: () => NOW, crew, items, log });
    expect(crew.load()?.lastHeartbeat).toBe("2026-12-20T22:00:00+05:30");
    crew.update({ currentItemId: undefined });
    heartbeat({ config: cfg, now: () => NOW, crew, items, log });
    expect(names("hb")).toEqual(["heartbeat", "heartbeat"]);
    expect(events("hb").map((e) => e.msg)).toEqual(["Working on NC-1 at FIXED.", "Idle between items."]);
  });

  it("runs the heartbeat on a timer while the crew works", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      world.overrides.unshift((cmd) => {
        if (cmd[0] === "tirion" && cmd[1] === "--prompt") vi.advanceTimersByTime(61_000);
        return undefined;
      });
      new ItemStore(paths().items).load().upsert(item("NC-001", "PLANNED"));
      world.tirion.push(goodFix());
      expect(await runCrew(flags(), deps())).toBe(0);
      expect(names(RUN_ID)).toContain("heartbeat");
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---- Omega (step 09 part A) ----

const PASS: PrCheck = { name: "tests", state: "SUCCESS", bucket: "pass" };

/** An in-memory GitHub: one PR per branch; merging marks it MERGED. */
class FakeGitHub implements GitHubPort {
  prs = new Map<string, PullRequest>();
  merges: number[] = [];
  private next = 1;
  findPr = async (branch: string): Promise<PullRequest | null> => this.prs.get(branch) ?? null;
  createPr = async (opts: { branch: string }): Promise<{ number: number; url: string }> => {
    const pr = { number: this.next++, state: "OPEN", url: `https://example.test/pr/${this.next}` };
    this.prs.set(opts.branch, pr);
    return { number: pr.number, url: pr.url };
  };
  prChecks = async (): Promise<PrCheck[]> => [PASS];
  mergePr = async (n: number): Promise<void> => {
    this.merges.push(n);
    for (const [branch, pr] of this.prs) if (pr.number === n) this.prs.set(branch, { ...pr, state: "MERGED" });
  };
  closes: { n: number; comment: string }[] = [];
  closePr = async (n: number, comment: string): Promise<void> => {
    this.closes.push({ n, comment });
    for (const [branch, pr] of this.prs) if (pr.number === n) this.prs.set(branch, { ...pr, state: "CLOSED" });
  };
}

function issue(key: string, rule: string, line: number): SonarIssue {
  return { key, rule, severity: "MINOR", message: `Fix ${rule}.`, component: `p:${FILE}`, type: "CODE_SMELL", line };
}

function savedCheckpoint(id: string, completed: string[], patch: Partial<SavedCheckpoint> = {}): SavedCheckpoint {
  return {
    workflowId: ITEM_WORKFLOW_ID,
    itemId: id,
    workflowRunId: "wfr-old",
    checkpoint: {
      id: "cp-1",
      phase: "after_superstep",
      superstep: completed.length - 1,
      createdAt: "2026-12-20T16:00:00.000Z",
      completedNodeIds: completed,
      scheduledNodeIds: [],
      matchedEdgeIds: [],
      nextNodeIds: [],
      state: { input: { itemId: id } },
    },
    ...patch,
  };
}

async function until(cond: () => boolean, ms = 10_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

const count = (list: readonly string[], value: string): number => list.filter((v) => v === value).length;

describe("the Omega team", () => {
  it("defines the five roles with SPEC 5 descriptions; tool roles have no model, model roles use config", () => {
    const cfg = config();
    const roles = defineRoles(cfg, [tirionFixTool(cfg, world.runner, {})]);
    expect(Object.keys(roles).sort()).toEqual(["builder", "gatekeeper", "planner", "reporter", "scout"]);
    for (const [id, role] of Object.entries(roles)) {
      expect(role.spec.description).toBe(ROLE_DESCRIPTIONS[id as keyof typeof ROLE_DESCRIPTIONS]);
      expect(role.spec.promptCaching).toBe(false);
    }
    // Tool roles name no model; Omega gives them its keyless `echo` default, never a paid one.
    expect(roles.scout.spec.model).toBe("echo");
    expect(roles.builder.spec.model).toBe("echo");
    expect(roles.planner.spec.model).toBe(cfg.models.planner);
    expect(roles.gatekeeper.spec.model).toBe(cfg.models.verifier);
    expect(roles.reporter.spec.model).toBe(cfg.models.reporter);
    expect(roles.builder.tools.map((t) => t.name)).toEqual([TIRION_FIX_TOOL]);
  });

  it("maps each SPEC 6 row to one step", () => {
    expect(ITEM_STEPS.map((s) => s.state)).toEqual(["QUEUED", "PLANNED", "BRANCHED", "FIXED", "TESTED", "PR_OPEN", "REWORK", "GATE_PASSED"]);
    expect(stepIndexOf("MERGED")).toBe(-1);
  });

  it("runs tirion_fix with the config's Tirion settings when called without a slot", async () => {
    const cfg = config();
    world.tirion.push({ code: 0, finalText: "fixed", sessionId: "sess-9" });
    const fix = tirionFixTool(cfg, world.runner, {});
    const out = (await fix.execute({ briefPath: "/tmp/b.md" }, {} as never)) as { status: string; sessionId: string };
    expect(out).toMatchObject({ status: "done", sessionId: "sess-9" });
    expect(world.calls[0]?.cmd.slice(0, 3)).toEqual(["tirion", "--prompt", "@/tmp/b.md"]);
    expect(world.calls[0]?.opts.cwd).toBe(cfg.targetDir);
  });

  it("reports a failed tirion_fix run, and passes a thrown runner error on", async () => {
    const cfg = config();
    const failing: AgentWorkflowRunOutput = { status: "failed", steps: [{ status: "failed", error: "boom" }] } as unknown as AgentWorkflowRunOutput;
    const slot = {};
    const runner = { run: async () => failing } as unknown as AgentWorkflowRunner;
    const opts = { cmdPrefix: ["tirion"], briefPath: "b.md", cwd: cfg.targetDir, timeoutSec: 30, vortexProject: "p" };
    await expect(omegaFixer(runner, slot)(opts)).rejects.toThrow("Omega tirion_fix run ended failed: boom");

    const broken: Runner = async () => Promise.reject(new Error("spawn failed"));
    const tool = tirionFixTool(cfg, broken, slot);
    await expect(tool.execute({ briefPath: "b.md" }, {} as never)).rejects.toThrow("spawn failed");
  });

  it("tells indeterminate runs apart", () => {
    const out = (status: string, error?: string, statusReason?: string): AgentWorkflowRunOutput =>
      ({ status, statusReason, steps: [{ status: "failed", error }] }) as unknown as AgentWorkflowRunOutput;
    expect(isIndeterminate(out("failed", "Durable tool step x is started; its external effect is indeterminate"))).toBe(true);
    expect(isIndeterminate(out("failed", undefined, "INDETERMINATE"))).toBe(true);
    expect(isIndeterminate(out("failed", "network down"))).toBe(false);
    expect(isIndeterminate(out("succeeded", "indeterminate"))).toBe(false);
  });

  it("checks a saved checkpoint against the reconciled item", () => {
    const at = (state: ItemState) => item("NC-002", state);
    expect(checkpointProblem(savedCheckpoint("NC-002", ["input", "plan", "branch"]), at("BRANCHED"))).toBeNull();
    // An in-flight step that already took effect: resuming re-runs it, and it sees the later state.
    expect(checkpointProblem(savedCheckpoint("NC-002", ["input", "plan"]), at("FIXED"))).toBeNull();
    expect(checkpointProblem(savedCheckpoint("NC-002", ["input", "plan", "branch", "fix"]), at("PLANNED"))).toBe(
      "the checkpoint resumes at test but NC-002 is at PLANNED",
    );
    expect(checkpointProblem(savedCheckpoint("NC-002", ITEM_STEPS.map((s) => s.id)), at("FIXED"))).toContain("resumes at the end");
    expect(checkpointProblem(savedCheckpoint("NC-009", []), at("FIXED"))).toBe(`the checkpoint belongs to ${ITEM_WORKFLOW_ID}/NC-009`);
  });

  it("reads the last log line's time", () => {
    const file = join(root, "run.log.jsonl");
    expect(lastLogTs(file)).toBeUndefined();
    writeFileSync(file, "\n");
    expect(lastLogTs(file)).toBeUndefined();
    writeFileSync(file, '{"ts":"2026-12-20T21:00:00+05:30"}\n{"ts":"2026-12-20T21:58:30+05:30"}\n');
    expect(lastLogTs(file)).toBe("2026-12-20T21:58:30+05:30");
    writeFileSync(file, "not json\n");
    expect(lastLogTs(file)).toBeUndefined();
    writeFileSync(file, '{"ts":5}\n');
    expect(lastLogTs(file)).toBeUndefined();
  });
});

describe("items as durable Omega workflows", () => {
  let gh: FakeGitHub;
  beforeEach(() => {
    gh = new FakeGitHub();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("merges three items, one workflow each, between run_start and run_end", async () => {
    issues = [issue("AX1", "python:S3626", 10), issue("AX2", "python:S1481", 20), issue("AX3", "python:S1192", 30)];
    world.tirion.push(goodFix(), goodFix(), goodFix());
    expect(await runCrew(flags({ dryRun: false }), deps({ github: gh }))).toBe(0);

    const items = new ItemStore(paths().items).load().list();
    expect(items.map((i) => [i.id, i.state])).toEqual([
      ["NC-001", "MERGED"],
      ["NC-002", "MERGED"],
      ["NC-003", "MERGED"],
    ]);
    expect(gh.merges).toHaveLength(3);
    for (const i of items) {
      expect(i.omegaRunIds.length).toBeGreaterThan(0);
      const saved = readCheckpoint(checkpointPath(paths(), i.id));
      expect(saved?.itemId).toBe(i.id);
      expect(i.omegaRunIds).toContain(saved?.workflowRunId);
      expect(saved?.checkpoint.completedNodeIds).toEqual(expect.arrayContaining(ITEM_STEPS.map((s) => s.id)));
    }
    const ev = names(RUN_ID);
    expect(ev[0]).toBe("run_start");
    expect(ev.at(-1)).toBe("run_end");
    expect(count(ev, "merged")).toBe(3);
    expect(count(ev, "tirion_end")).toBe(3);
    expect(ev).toContain("verifier_skipped");
    expect(ev).not.toContain("omega_new_run");
    expect(world.calls.filter((c) => c.cmd[0] === "tirion" && c.cmd[1] === "--prompt")).toHaveLength(3);
  });

  describe("Tirion stands by its fix and changes nothing in the rework", () => {
    const NOTES = "The brief's way breaks callers; this needs a person to decide.";
    let judged: string[];
    /** The Planner falls back to its template; the Verifier rejects every time. */
    const rejecting = (id: string) =>
      functionModel({
        id,
        respond: (request) => {
          const text = JSON.stringify(request);
          if (!text.includes("<builder_notes>")) return new Error("429 rate limited");
          judged.push(text);
          return '{"ok": false, "reasons": ["changes behaviour"]}';
        },
      });

    beforeEach(() => {
      judged = [];
      issues = [issue("AX1", "python:S3626", 10)];
      world.tirion.push({ ...goodFix(), finalText: "First notes." }, { code: 0, finalText: NOTES });
    });

    const run = (patch: Partial<CrewDeps> = {}) =>
      runCrew(flags({ dryRun: false, maxItems: 1 }), deps({ github: gh, providerFromModel: rejecting, ...patch }));
    const nc1 = () => new ItemStore(paths().items).load().get("NC-001");

    it("the Verifier judges the same commit with the new notes, then a person decides", async () => {
      expect(await run()).toBe(0);
      expect(judged).toHaveLength(2);
      expect(judged[0]).toContain("First notes.");
      expect(judged[1]).toContain(NOTES);
      expect(judged[1]).not.toContain("First notes.");

      const done = nc1();
      expect(done).toMatchObject({ state: "NEEDS_PERSON", attempts: 2 });
      expect(done?.skipReason).toBeUndefined();
      expect(done?.needsPersonReason).toContain("Verifier: changes behaviour");
      expect(done?.needsPersonReason).toContain(`Tirion: ${NOTES}`);
      expect(gh.closes).toEqual([{ n: 1, comment: expect.stringContaining(NOTES) as string }]);
      expect(gh.closes[0]?.comment).toContain("Verifier: changes behaviour");
      expect(gh.merges).toEqual([]);
      expect(world.commits).toHaveLength(1);
      expect(count(names(RUN_ID), "rework_unchanged")).toBe(1);
      expect(names(RUN_ID)).not.toContain("skipped");
      expect(Math.max(...events(RUN_ID).map((e) => e.attempt ?? 0))).toBe(2);
      expect(new CrewStateStore(paths().crew).load()?.consecutiveFailures).toBe(0);
    });

    it("a gate that fails again skips the item with the gate's reason", async () => {
      const red: CrewSonar = { ...sonar, qualityGate: async (opts) => ("pullRequest" in opts ? "ERROR" : "OK") };
      expect(await run({ sonar: red })).toBe(0);
      expect(judged).toEqual([]);
      expect(nc1()).toMatchObject({ state: "SKIPPED", attempts: 2 });
      expect(nc1()?.skipReason).toContain("SonarQube quality gate failed");
      expect(gh.closes).toHaveLength(1);
      expect(new CrewStateStore(paths().crew).load()?.consecutiveFailures).toBe(1);
    });
  });

  it("resumes from the saved checkpoint after a crash mid-step, without re-running finished steps or merging twice", async () => {
    new ItemStore(paths().items).load().upsert(item("NC-001", "QUEUED"));
    let hang = true;
    let tirionStarted = false;
    const hanging = (cmd: string[], opts: RunOptions): Promise<RunResult> => {
      if (hang && cmd[0] === "tirion" && cmd[1] === "--prompt") {
        tirionStarted = true;
        opts.onSpawn?.(DEAD_PID);
        return new Promise<RunResult>(() => undefined);
      }
      return world.runner(cmd, opts);
    };
    // First process: dies (never returns) while Tirion runs in the fix step.
    void runCrew(flags({ dryRun: false }), deps({ github: gh, runner: hanging, heartbeatMs: 1e9 }));
    const file = checkpointPath(paths(), "NC-001");
    await until(() => tirionStarted && (readCheckpoint(file)?.checkpoint.completedNodeIds.includes("branch") ?? false));
    const saved = readCheckpoint(file);
    expect(saved?.checkpoint.completedNodeIds).not.toContain("fix");
    expect(new CrewStateStore(paths().crew).load()?.lastHeartbeat).toBeUndefined();

    // The machine restarts: the lock's pid is dead and Tirion left half an edit.
    hang = false;
    writeJsonAtomic(paths().lock, { pid: DEAD_PID, runId: RUN_ID, startedAt: "2026-12-20T22:00:00+05:30", host: "h" });
    world.changes.set(FILE, " M");
    world.tirion.push(goodFix());
    expect(await runCrew(flags({ dryRun: false }), deps({ github: gh }))).toBe(0);

    const ev = events(RUN_ID);
    const evNames = ev.map((e) => e.event);
    expect(evNames).toEqual(expect.arrayContaining(["restart_detected", "cleanup", "resume", "omega_resume", "merged", "run_end"]));
    expect(evNames).not.toContain("omega_new_run");
    expect(count(evNames, "run_start")).toBe(1);
    expect(ev.find((e) => e.event === "restart_detected")?.msg).toBe("Restart detected. Last heartbeat unknown; last log line 22:00:00");
    expect(ev.find((e) => e.event === "resume")?.msg).toBe(
      // The Tirion run the crash cut counts as attempt 1, so the rerun is attempt 2.
      "Resuming NC-001 at BRANCHED: discarded unfinished edits, retrying (attempt 2). Skipping 0 items already merged. Stopped at 22:00:00, down for 0 min.",
    );
    expect(ev.find((e) => e.event === "omega_resume")?.msg).toBe(`Resuming NC-001's Omega run ${saved?.workflowRunId} at fix.`);

    // Finished steps ran once across both processes; the merge happened once.
    expect(count(evNames, "plan_fallback")).toBe(1);
    expect(count(world.commands, "git checkout -B nightcrew/NC-001 origin/main")).toBe(1);
    expect(gh.merges).toHaveLength(1);
    const done = new ItemStore(paths().items).load().get("NC-001");
    expect(done?.state).toBe("VERIFIED");
    expect(done?.omegaRunIds[0]).toBe(saved?.workflowRunId);

    // A third start finds nothing to do and never merges again.
    expect(await runCrew(flags({ dryRun: false }), deps({ github: gh }))).toBe(0);
    expect(gh.merges).toHaveLength(1);
  });

  it("starts a new Omega run when the checkpoint disagrees with the reconciled state", async () => {
    new ItemStore(paths().items).load().upsert(item("NC-002", "BRANCHED", { branch: "nightcrew/NC-002" }));
    world.local.set("nightcrew/NC-002", 0);
    world.current = "nightcrew/NC-002";
    writeJsonAtomic(checkpointPath(paths(), "NC-002"), savedCheckpoint("NC-002", ["input", "plan", "branch", "fix", "test"]));
    world.tirion.push(goodFix());
    expect(await runCrew(flags({ dryRun: false }), deps({ github: gh }))).toBe(0);

    const ev = events(RUN_ID);
    const newRun = ev.find((e) => e.event === "omega_new_run");
    expect(newRun?.msg).toBe("Starting a new Omega run for NC-002: the checkpoint resumes at open_pr but NC-002 is at BRANCHED.");
    expect(newRun?.data).toEqual({ oldRunId: "wfr-old" });
    expect(ev.map((e) => e.event)).not.toContain("omega_resume");
    const done = new ItemStore(paths().items).load().get("NC-002");
    // Merged, then verified by the Scout's rescan: its key is no longer open.
    expect(done?.state).toBe("VERIFIED");
    expect(done?.omegaRunIds.length).toBeGreaterThan(0);
    expect(done?.omegaRunIds).not.toContain("wfr-old");
  });

  it("starts a new Omega run when Omega reports the resumed run as indeterminate, or can't resume it", async () => {
    const indeterminate = {
      id: "wfr-resumed",
      status: "failed",
      steps: [{ nodeId: "fix", status: "failed", error: "Durable tool step fix is started; its external effect is indeterminate" }],
    } as unknown as AgentWorkflowRunOutput;
    const resume = vi.spyOn(AgentWorkflowRunner.prototype, "resume").mockResolvedValueOnce(indeterminate).mockRejectedValueOnce(new Error("bad checkpoint"));
    const store = new ItemStore(paths().items).load();
    for (const id of ["NC-001", "NC-002"]) {
      store.upsert(item(id, "PLANNED"));
      writeJsonAtomic(checkpointPath(paths(), id), savedCheckpoint(id, ["input", "plan"]));
    }
    world.tirion.push(goodFix(), goodFix());
    expect(await runCrew(flags({ dryRun: false }), deps({ github: gh }))).toBe(0);

    expect(resume).toHaveBeenCalledTimes(2);
    const msgs = events(RUN_ID).filter((e) => e.event === "omega_new_run").map((e) => e.msg);
    expect(msgs).toEqual([
      "Starting a new Omega run for NC-001: Omega reports run wfr-old as indeterminate.",
      "Starting a new Omega run for NC-002: Omega could not resume run wfr-old: bad checkpoint.",
    ]);
    const items = new ItemStore(paths().items).load();
    for (const id of ["NC-001", "NC-002"]) {
      expect(items.get(id)?.state).toBe("VERIFIED");
      expect(items.get(id)?.omegaRunIds).not.toContain("wfr-old");
      expect(readCheckpoint(checkpointPath(paths(), id))?.workflowRunId).not.toBe("wfr-old");
    }
    expect(gh.merges).toHaveLength(2);
  });
});

// ---- Part B: budget, caps, approvals, tracing, loop control, quota ----

describe("budget, caps and approvals", () => {
  it("rates spend against the budget", () => {
    const cfg = { budgetUsd: 40, budgetStopFraction: 0.9 };
    expect(budgetLevel(cfg, 29.99)).toBe("ok");
    expect(budgetLevel(cfg, 30)).toBe("warning");
    expect(budgetLevel(cfg, 36)).toBe("stop");
    expect(budgetLevel({ budgetUsd: 0, budgetStopFraction: 0.9 }, 100)).toBe("ok");
  });

  it("caps model and Reporter calls, logging model_cap_reached once per cap", () => {
    const state: Partial<CrewState> = { modelCallsUsed: 0, reporterCallsUsed: 0 };
    const store = { load: () => state as CrewState, update: (p: Partial<CrewState>) => Object.assign(state, p) as CrewState };
    const logged: string[] = [];
    const caps = new ModelCaps({ maxModelCallsPerRun: 3, maxReporterCalls: 1 }, store, { event: (_a, e) => (logged.push(e), {} as LogEvent) });
    expect(caps.allowsReporter()).toBe(true);
    caps.recordReporterCall();
    expect(state.reporterCallsUsed).toBe(1);
    // The Reporter falls back to template text; the Planner and Verifier still may call.
    expect(caps.allowsReporter()).toBe(false);
    expect(caps.allowsReporter()).toBe(false);
    expect(caps.allows()).toBe(true);
    state.modelCallsUsed = 3;
    expect(caps.allows()).toBe(false);
    expect(caps.allows()).toBe(false);
    expect(logged).toEqual(["model_cap_reached", "model_cap_reached"]);
  });

  it("denies every approval at once", () => {
    const log = new RunLog(join(root, "runs", "ap"), "ap", "Asia/Kolkata", { now: () => NOW });
    const decision = failClosedApproval(log)({ toolName: "tirion_fix", reason: "high risk" } as never);
    expect(decision.approved).toBe(false);
    expect(decision.reason).toContain("never waits for a person");
    expect(names("ap")).toEqual(["approval_denied"]);
    expect(failClosedApproval()({ toolName: "x", reason: "y" } as never).approved).toBe(false);
  });

  it("points OMEGA_TRACE_FILE at the run's folder", async () => {
    expect(await runCrew(flags(), deps())).toBe(0);
    expect(process.env.OMEGA_TRACE_FILE).toBe(traceFile(paths(), RUN_ID));
    expect(traceFile(paths(), RUN_ID)).toBe(join(root, "runs", RUN_ID, "omega-trace.jsonl"));
  });
});

describe("loop control", () => {
  let gh: FakeGitHub;
  let slept: number[];
  beforeEach(() => {
    gh = new FakeGitHub();
    slept = [];
  });
  const sleep = async (ms: number): Promise<void> => {
    slept.push(ms);
  };

  it("warns at 75% of the budget and stops starting items at budgetStopFraction", async () => {
    issues = [issue("AX1", "python:S3626", 10), issue("AX2", "python:S1481", 20), issue("AX3", "python:S1192", 30)];
    world.tirion.push({ ...goodFix(), costMicros: 800_000 }, { ...goodFix(), costMicros: 800_000 }, goodFix());
    const cfg = config({ budgetUsd: 1, budgetStopFraction: 0.9 });
    expect(await runCrew(flags({ dryRun: false }), deps({ config: cfg, github: gh }))).toBe(0);

    const ev = events(RUN_ID);
    expect(count(ev.map((e) => e.event), "budget_warning")).toBe(1);
    expect(ev.find((e) => e.event === "budget_stop")?.msg).toBe("Spent $1.60 of $1: starting no new items.");
    expect(ev.at(-1)?.data).toEqual({ reason: "budget stop" });
    expect(gh.merges).toHaveLength(2);
    expect(new ItemStore(paths().items).load().get("NC-003")?.state).toBe("QUEUED");
  });

  it("falls back to templates at the model-call cap and logs model_cap_reached once", async () => {
    issues = [issue("AX1", "python:S3626", 10), issue("AX2", "python:S1481", 20)];
    world.tirion.push(goodFix(), goodFix());
    let modelCalls = 0;
    const providerFromModel: CrewDeps["providerFromModel"] = (model) =>
      functionModel({ id: model, respond: () => (modelCalls++, new Error("429 rate limited")) });
    const cfg = config({ maxModelCallsPerRun: 1 });
    expect(await runCrew(flags({ dryRun: false }), deps({ config: cfg, github: gh, providerFromModel }))).toBe(0);

    const ev = events(RUN_ID);
    expect(count(ev.map((e) => e.event), "model_cap_reached")).toBe(1);
    expect(ev.filter((e) => e.event === "plan_fallback").at(-1)?.msg).toBe("Model call cap reached; using the template brief.");
    const skipped = ev.filter((e) => e.event === "verifier_skipped");
    expect(skipped).toHaveLength(2);
    expect(skipped.at(-1)?.data).toEqual({ detail: expect.stringContaining("model call cap reached") });
    expect(modelCalls).toBeLessThanOrEqual(2);
    expect(gh.merges).toHaveLength(2);
  });

  it("pauses after pauseAfterFailures failed items, then stops at stopAfterFailures", async () => {
    issues = [1, 2, 3, 4].map((n) => issue(`AX${n}`, `python:S10${n}`, n * 10));
    // No scripted Tirion runs: every attempt fails, so each item is skipped after maxAttemptsPerItem.
    const cfg = config({ pauseAfterFailures: 2, stopAfterFailures: 3, pauseMinutes: 15 });
    expect(await runCrew(flags({ dryRun: false }), deps({ config: cfg, github: gh, sleep }))).toBe(0);

    const ev = events(RUN_ID);
    expect(count(ev.map((e) => e.event), "failure_pause")).toBe(1);
    expect(ev.find((e) => e.event === "failure_pause")?.item).toBe("NC-002");
    expect(slept.reduce((a, b) => a + b, 0)).toBe(15 * 60_000);
    expect(slept.every((ms) => ms <= 60_000)).toBe(true);
    expect(ev.find((e) => e.event === "failure_stop")?.msg).toBe("3 items failed in a row: stopping the run.");
    expect(ev.at(-1)?.data).toEqual({ reason: "3 failures in a row" });
    const items = new ItemStore(paths().items).load();
    expect([1, 2, 3].map((n) => items.get(`NC-00${n}`)?.state)).toEqual(["SKIPPED", "SKIPPED", "SKIPPED"]);
    expect(items.get("NC-004")?.state).toBe("QUEUED");
  });

  it("ends cleanly after the current step when a STOP file appears", async () => {
    issues = [issue("AX1", "python:S3626", 10), issue("AX2", "python:S1481", 20)];
    world.tirion.push(goodFix(), goodFix());
    world.overrides.unshift((cmd) => {
      if (cmd[0] === "tirion" && cmd[1] === "--prompt") writeFileSync(join(root, "STOP"), "");
      return undefined;
    });
    expect(await runCrew(flags({ dryRun: false }), deps({ github: gh }))).toBe(0);
    const items = new ItemStore(paths().items).load();
    expect(items.get("NC-001")?.state).toBe("FIXED");
    expect(items.get("NC-002")?.state).toBe("QUEUED");
    expect(names(RUN_ID).slice(-2)).toEqual(["stop_file", "run_end"]);
    expect(existsSync(paths().lock)).toBe(false);
    expect(new CrewStateStore(paths().crew).load()?.endedAt).toBeDefined();
  });

  it("ends after 60 minutes of an empty queue, rescanning every scoutIntervalMinutes", async () => {
    expect(await runCrew(flags({ dryRun: false }), deps({ github: gh, sleep }))).toBe(0);
    const ev = names(RUN_ID);
    expect(count(ev, "queue_empty")).toBe(1);
    expect(count(ev, "scout_scan")).toBe(3);
    expect(slept.reduce((a, b) => a + b, 0)).toBe(60 * 60_000);
    expect(events(RUN_ID).at(-1)?.data).toEqual({ reason: "queue empty for 60 min" });
  });
});

describe("network blips and unexpected errors", () => {
  const BLIP = { code: 1, stderr: "error connecting to api.github.com" };
  let prs: Map<string, PullRequest>;
  let merges: number[];
  let prLists: number;
  /** Answers for `gh pr list`; undefined means the normal answer. */
  let listAnswer: (branch: string) => Partial<RunResult> | undefined;

  const stateOf = (id: string): ItemState | undefined => new ItemStore(paths().items).load().get(id)?.state;

  function ghList(branch: string): Partial<RunResult> {
    prLists++;
    const pr = prs.get(branch);
    return listAnswer(branch) ?? { code: 0, stdout: JSON.stringify(pr ? [pr] : []) };
  }

  function ghCreate(cmd: string[]): Partial<RunResult> {
    const branch = cmd[cmd.indexOf("--head") + 1] ?? "";
    const n = prs.size + 1;
    const url = `https://github.com/o/r/pull/${n}`;
    prs.set(branch, { number: n, state: "OPEN", url });
    return { code: 0, stdout: `${url}\n` };
  }

  function ghMerge(cmd: string[]): Partial<RunResult> {
    const n = Number(cmd[3]);
    merges.push(n);
    for (const [branch, pr] of prs) if (pr.number === n) prs.set(branch, { ...pr, state: "MERGED" });
    return { code: 0 };
  }

  beforeEach(() => {
    prs = new Map();
    merges = [];
    prLists = 0;
    listAnswer = () => undefined;
    // A stateful fake `gh`, so the crew's real GitHub class (and its retries) runs.
    world.overrides.unshift((cmd) => {
      if (cmd[0] !== "gh") return undefined;
      const verb = `${cmd[1]} ${cmd[2]}`;
      if (verb === "pr list") return ghList(cmd[4] ?? "");
      if (verb === "pr create") return ghCreate(cmd);
      if (verb === "pr checks") return { code: 0, stdout: JSON.stringify([PASS]) };
      if (verb === "pr merge") return ghMerge(cmd);
      return { code: 0, stdout: "" };
    });
  });

  it("waits out a blip on gh pr list: the item merges and one network_wait is logged", async () => {
    issues = [issue("AX1", "python:S3626", 10)];
    world.tirion.push(goodFix());
    let blips = 2;
    listAnswer = (branch) => (stateOf("NC-001") === "GATE_PASSED" && prs.has(branch) && blips-- > 0 ? BLIP : undefined);
    const slept: number[] = [];
    expect(await runCrew(flags({ dryRun: false }), deps({ sleep: async (ms) => void slept.push(ms) }))).toBe(0);

    expect(stateOf("NC-001")).toBe("MERGED");
    expect(merges).toEqual([1]);
    const ev = events(RUN_ID);
    const waits = ev.filter((e) => e.event === "network_wait");
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ item: "NC-001", data: { level: "warn", cmd: "gh pr list" } });
    expect(slept).toEqual(expect.arrayContaining([15_000, 30_000]));
    expect(ev.map((e) => e.event)).not.toContain("error");
  });

  it("resumes an item that errored at GATE_PASSED after the next item, without retrying the error, and merges it once", async () => {
    issues = [issue("AX1", "python:S3626", 10), issue("AX2", "python:S1481", 20)];
    world.tirion.push(goodFix(), goodFix());
    let fails = 1;
    listAnswer = (branch) =>
      branch === "nightcrew/NC-001" && stateOf("NC-001") === "GATE_PASSED" && fails-- > 0 ? { code: 1, stderr: "HTTP 404: Not Found" } : undefined;
    expect(await runCrew(flags({ dryRun: false }), deps())).toBe(0);

    const items = new ItemStore(paths().items).load();
    expect(items.get("NC-001")?.state).toBe("MERGED");
    expect(items.get("NC-001")?.attempts).toBe(0);
    expect(items.get("NC-002")?.state).toBe("MERGED");
    // NC-002 went first after the error; each PR merged once.
    expect(merges).toEqual([2, 1]);
    const ev = events(RUN_ID);
    const names = ev.map((e) => e.event);
    expect(names).not.toContain("network_wait");
    expect(ev.find((e) => e.event === "error")).toMatchObject({ item: "NC-001", data: { state: "GATE_PASSED", network: false } });
    expect(ev.find((e) => e.event === "requeued")?.msg).toBe("NC-001 goes back in the queue at GATE_PASSED; resuming it after the next item (1 of 3).");
    expect(ev.find((e) => e.event === "resume")?.msg).toBe("Resuming NC-001 at GATE_PASSED after an error (attempt 0 kept).");
    expect(new CrewStateStore(paths().crew).load()?.consecutiveFailures).toBe(0);
  });

  it("gives up after 3 resumes on a non-network error and counts one failure, even with 'timeout' or '504' in its text", async () => {
    issues = [issue("AX1", "python:S3626", 10)];
    world.tirion.push(goodFix());
    const fake = new FakeGitHub();
    const findPr = fake.findPr;
    // Not a gh/git network failure, though its text looks like one.
    fake.findPr = async (branch) => {
      if (stateOf("NC-001") === "GATE_PASSED") throw new Error("Tirion run timed out (timeout after 900 s, HTTP 504)");
      return findPr(branch);
    };
    const cfg = config({ pauseAfterFailures: 5, stopAfterFailures: 5 });
    expect(await runCrew(flags({ dryRun: false }), deps({ config: cfg, github: fake }))).toBe(0);

    const ev = events(RUN_ID);
    const names = ev.map((e) => e.event);
    expect(count(names, "error")).toBe(4);
    expect(count(names, "requeued")).toBe(3);
    expect(count(names, "gave_up")).toBe(1);
    expect(names).not.toContain("network_wait");
    expect(ev.find((e) => e.event === "gave_up")?.data).toEqual({ state: "GATE_PASSED", network: false });
    expect(new CrewStateStore(paths().crew).load()?.consecutiveFailures).toBe(1);
    expect(stateOf("NC-001")).toBe("GATE_PASSED");
  });

  it("gives up on an item after 3 resumes, doesn't count network errors as failures, and lists it at run_end with its PR", async () => {
    issues = [issue("AX1", "python:S3626", 10)];
    world.tirion.push(goodFix());
    listAnswer = (branch) => (prs.has(branch) && stateOf("NC-001") === "GATE_PASSED" ? BLIP : undefined);
    const cfg = config({ pauseAfterFailures: 1, stopAfterFailures: 1 });
    expect(await runCrew(flags({ dryRun: false }), deps({ config: cfg }))).toBe(0);

    expect(stateOf("NC-001")).toBe("GATE_PASSED");
    expect(merges).toEqual([]);
    const ev = events(RUN_ID);
    const names = ev.map((e) => e.event);
    expect(count(names, "error")).toBe(4);
    expect(count(names, "requeued")).toBe(3);
    expect(count(names, "network_wait")).toBe(4);
    expect(ev.find((e) => e.event === "gave_up")?.data).toEqual({ state: "GATE_PASSED", network: true });
    expect(names).not.toContain("failure_stop");
    expect(new CrewStateStore(paths().crew).load()?.consecutiveFailures).toBe(0);
    const end = ev.at(-1);
    expect(end?.event).toBe("run_end");
    expect(end?.data).toMatchObject({ inFlight: [{ id: "NC-001", state: "GATE_PASSED", prUrl: "https://github.com/o/r/pull/1" }] });
    expect(end?.msg).toContain("Still in flight: NC-001 at GATE_PASSED (PR https://github.com/o/r/pull/1).");
    expect(lines).toContain("Still in flight: NC-001 at GATE_PASSED (PR https://github.com/o/r/pull/1).");
    expect(prLists).toBeGreaterThan(4 * 9);
  });
});

describe("quota exhaustion", () => {
  const QUOTA = (h: number, m: number) => ({ code: 1, stderr: `error: quota exhausted; resets in ${h}h ${m}m (2026-12-21 03:20)\n` });
  let gh: FakeGitHub;
  let clock: number;
  let tirionAt: number[];
  beforeEach(() => {
    gh = new FakeGitHub();
    clock = NOW.getTime();
    tirionAt = [];
    new ItemStore(paths().items).load().upsert(item("NC-001", "PLANNED"));
  });
  const now = () => new Date(clock);
  const sleep = async (ms: number): Promise<void> => {
    clock += ms;
  };
  function quotaOnce(h: number, m: number): void {
    let first = true;
    world.overrides.unshift((cmd) => {
      if (cmd[0] !== "tirion" || cmd[1] !== "--prompt") return undefined;
      tirionAt.push(clock);
      if (!first) return undefined;
      first = false;
      return QUOTA(h, m);
    });
  }

  it("is not a failed attempt: waits until the reset + 2 min, then reruns the same step", async () => {
    quotaOnce(0, 30);
    world.tirion.push(goodFix());
    expect(await runCrew(flags({ dryRun: false }), deps({ github: gh, now, sleep }))).toBe(0);

    const ev = events(RUN_ID);
    const quota = ev.find((e) => e.event === "tirion_quota");
    expect(quota?.data).toEqual({ resetsAt: "2026-12-20T22:30:00+05:30", resumeAt: "2026-12-20T22:32:00+05:30" });
    expect(tirionAt).toEqual([NOW.getTime(), NOW.getTime() + 32 * 60_000]);
    expect(ev.map((e) => e.event)).not.toContain("retry");
    const done = new ItemStore(paths().items).load().get("NC-001");
    expect(done?.attempts).toBe(0);
    expect(done?.history.map((h) => h.to)).toEqual(["BRANCHED", "FIXED", "TESTED", "PR_OPEN", "GATE_PASSED", "MERGED", "VERIFIED"]);
    expect(new CrewStateStore(paths().crew).load()?.consecutiveFailures).toBe(0);
    expect(gh.merges).toHaveLength(1);
  });

  it("ends the run with reason quota when the reset falls after maxHours", async () => {
    quotaOnce(4, 7);
    expect(await runCrew(flags({ dryRun: false, hours: 1 }), deps({ github: gh, now, sleep }))).toBe(0);
    const ev = events(RUN_ID);
    expect(ev.find((e) => e.event === "tirion_quota")?.msg).toContain("after the run's end");
    expect(ev.at(-1)?.event).toBe("run_end");
    expect(ev.at(-1)?.data).toEqual({ reason: "quota", inFlight: [{ id: "NC-001", state: "BRANCHED" }] });
    expect(ev.at(-1)?.msg).toContain("Still in flight: NC-001 at BRANCHED.");
    expect(ev.map((e) => e.event)).not.toContain("error");
    const it1 = new ItemStore(paths().items).load().get("NC-001");
    expect(it1?.state).toBe("BRANCHED");
    expect(it1?.attempts).toBe(0);
    expect(it1?.branch).toBe("nightcrew/NC-001");
    expect(tirionAt).toHaveLength(1);
    expect(clock).toBe(NOW.getTime());
  });

  it("stops waiting for the quota when a STOP file appears", async () => {
    const ctx = {
      crew: new CrewStateStore(paths().crew),
      flags: flags(),
      config: config(),
      log: new RunLog(join(root, "runs", "q"), "q", "Asia/Kolkata", { now }),
      now,
      paths: paths(),
      sleep: async (ms: number) => {
        clock += ms;
        writeFileSync(join(root, "STOP"), "");
      },
    };
    ctx.crew.save(crewState({ startedAt: "2026-12-20T22:00:00+05:30" }));
    await expect(waitForQuota(ctx, "NC-001", { resetsAt: "2026-12-20T23:00:00+05:30" })).rejects.toThrow(CrewEnd);
    expect(clock).toBe(NOW.getTime() + 60_000);
    expect(names("q")).toEqual(["tirion_quota", "stop_file"]);
  });
});

describe("stale items after an earlier merge to the same file", () => {
  const OTHER = "boltons/other.py";
  const MERGED_AT = "2026-12-20T21:30:00+05:30";
  const BEFORE = "2026-12-20T21:00:00+05:30";
  const AFTER = "2026-12-20T21:45:00+05:30";
  let clock: number;
  let analyses: string[];
  let refreshes: string[];
  let open: boolean;
  let fixesAt: string[];
  const now = () => new Date(clock);
  const sleep = async (ms: number): Promise<void> => {
    clock += ms;
  };
  /** SonarQube's last analysis dates, one per call; the last one repeats. */
  const fresh = (dates: string[]): CrewSonar => ({
    ...sonar,
    lastAnalysis: async () => ({ key: "A", date: dates.length > 1 ? (dates.shift() as string) : (dates[0] as string) }),
    refreshIssue: async (key) => (refreshes.push(key), { key, open, line: 30, message: "Remove this jump." }),
  });
  const queued = (id: string, extra: Partial<WorkItem> = {}) => item(id, "QUEUED", { lines: [10, 10], ...extra });
  const fixFor = (file: string) => ({ code: 0, writes: { [file]: "x = 1\n" }, status: { [file]: " M" }, numstat: `1\t1\t${file}\n` });

  beforeEach(() => {
    clock = NOW.getTime();
    analyses = [];
    refreshes = [];
    open = true;
    fixesAt = [];
    const store = new ItemStore(paths().items).load();
    store.upsert(item("NC-001", "MERGED", { history: [{ ts: MERGED_AT, from: "GATE_PASSED", to: "MERGED" }] }));
    world.overrides.unshift((cmd) => {
      const prompt = cmd[0] === "tirion" ? cmd.indexOf("--prompt") : -1;
      if (prompt !== -1) fixesAt.push(String(cmd[prompt + 1]).split("/").at(-1) ?? "");
      return undefined;
    });
  });

  it("waits for SonarQube's analysis while another item goes first, then plans with the refreshed line", async () => {
    const store = new ItemStore(paths().items).load();
    store.upsert(queued("NC-002"));
    store.upsert(queued("NC-003", { file: OTHER, sonarKeys: ["key-NC-003"] }));
    world.tirion.push(fixFor(OTHER), goodFix());
    analyses = [BEFORE, AFTER];
    expect(await runCrew(flags(), deps({ sonar: fresh(analyses), now, sleep }))).toBe(0);

    const ev = events(RUN_ID);
    expect(ev.find((e) => e.event === "analysis_wait")).toMatchObject({ item: "NC-002", data: { file: FILE, mergedAt: MERGED_AT } });
    expect(fixesAt).toEqual(["NC-003.md", "NC-002.md"]);
    expect(refreshes).toEqual(["key-NC-002"]);
    expect(ev.find((e) => e.event === "item_refreshed")?.data).toEqual({
      before: { lines: [10, 10], message: "Remove this redundant jump." },
      after: { lines: [30, 30], message: "Remove this jump." },
    });
    const items = new ItemStore(paths().items).load();
    expect(items.get("NC-002")).toMatchObject({ state: "TESTED", lines: [30, 30], message: "Remove this jump." });
    expect(items.get("NC-002")?.refreshedAt).toBeDefined();
    expect(readFileSync(join(root, "state", "briefs", "NC-002.md"), "utf8")).toContain(`File: ${FILE}, lines 30-30`);
  });

  it("skips an item SonarQube closed with no Tirion call, and doesn't count it as a failure", async () => {
    new ItemStore(paths().items).load().upsert(queued("NC-002"));
    open = false;
    expect(await runCrew(flags(), deps({ sonar: fresh([AFTER]), now, sleep }))).toBe(0);

    const got = new ItemStore(paths().items).load().get("NC-002");
    expect(got).toMatchObject({ state: "SKIPPED", skipReason: "already fixed on main" });
    expect(fixesAt).toEqual([]);
    expect(names(RUN_ID)).not.toContain("tirion_start");
    expect(events(RUN_ID).find((e) => e.event === "skipped")).toMatchObject({ agent: "scout", item: "NC-002" });
    expect(new CrewStateStore(paths().crew).load()?.consecutiveFailures).toBe(0);
  });

  it("polls alone while nothing else is queued, and refreshes anyway after gateWaitMinutes", async () => {
    new ItemStore(paths().items).load().upsert(queued("NC-002"));
    world.tirion.push(goodFix());
    expect(await runCrew(flags(), deps({ sonar: fresh([BEFORE]), now, sleep }))).toBe(0);

    const ev = events(RUN_ID);
    expect(count(names(RUN_ID), "analysis_wait")).toBe(1);
    expect(ev.find((e) => e.event === "analysis_wait_timeout")?.item).toBe("NC-002");
    expect(clock - NOW.getTime()).toBe(config().gateWaitMinutes * 60_000);
    expect(refreshes).toEqual(["key-NC-002"]);
    expect(fixesAt).toEqual(["NC-002.md"]);
  });

  it("starts a new wait when another merge to the same file lands", async () => {
    const store = new ItemStore(paths().items).load();
    const target = store.upsert(queued("NC-002"));
    const merged = (id: string, mergeSha: string, mergedAt: string) => store.upsert(item(id, "MERGED", { mergeSha, mergedAt }));
    merged("NC-001", "sha1", "2026-12-20T21:59:00+05:30");
    const old: CrewSonar = { ...fresh([AFTER]), lastAnalysis: async () => ({ key: "A", date: AFTER, revision: "sha0" }) };
    const log = new RunLog(join(root, "runs", "w"), "w", "Asia/Kolkata", { now });
    const loop = { budgetWarned: false, idleMs: 0, errorStreaks: new Map(), held: new Set<string>(), analysisWaits: new Map() };
    const git = { fetch: async () => undefined, mergeBase: async () => "sha0" };
    const look = () => freshen({ config: config(), git, sonar: old, items: store, log, now, loop }, target);
    const minutes = (n: number) => (clock += n * 60_000);

    expect(await look()).toBe("wait");
    minutes(config().gateWaitMinutes);
    merged("NC-003", "sha3", "2026-12-20T22:19:55+05:30");
    expect(await look()).toBe("wait");
    expect(names("w")).toEqual(["analysis_wait", "analysis_wait"]);
    minutes(config().gateWaitMinutes - 1);
    expect(await look()).toBe("wait");
    minutes(1);
    expect(await look()).toBe("go");
    expect(events("w").find((e) => e.event === "analysis_wait_timeout")?.data).toMatchObject({ mergeSha: "sha3" });
  });

  describe("when a person merged the analysed commit", () => {
    const person: CrewSonar = { ...sonar, lastAnalysis: async () => ({ key: "A", date: AFTER, revision: "person" }), refreshIssue: async (key) => (refreshes.push(key), { key, open, line: 30 }) };
    const ASK = "git merge-base sha3 person";
    const asked = (): string[] => world.commands.filter((c) => c === ASK || c.startsWith("git fetch"));
    /** What git answers for `ASK`, one per call; the last one repeats. */
    const answers = (...list: Partial<RunResult>[]): void => {
      world.overrides.unshift((cmd) => (cmd.join(" ") === ASK ? (list.length > 1 ? list.shift() : list[0]) : undefined));
    };
    const UNKNOWN = { code: 128, stderr: "fatal: Not a valid object name person" };

    beforeEach(() => {
      const store = new ItemStore(paths().items).load();
      store.upsert(item("NC-001", "MERGED", { mergeSha: "sha1", mergedAt: "2026-12-20T21:20:00+05:30" }));
      store.upsert(item("NC-003", "MERGED", { mergeSha: "sha3", mergedAt: MERGED_AT }));
      store.upsert(queued("NC-004", { retryOf: "NC-090" }));
      store.upsert(queued("NC-005", { retryOf: "NC-091" }));
      world.tirion.push(goodFix(), goodFix());
    });

    it("starts both requeued items at once when that commit contains the merges", async () => {
      answers({ stdout: "sha3\n" });
      expect(await runCrew(flags(), deps({ sonar: person, now, sleep }))).toBe(0);
      expect(names(RUN_ID)).not.toContain("analysis_wait");
      expect(refreshes).toEqual(["key-NC-004", "key-NC-005"]);
      expect(fixesAt).toEqual(["NC-004.md", "NC-005.md"]);
      expect(clock).toBe(NOW.getTime());
      const items = new ItemStore(paths().items).load();
      for (const id of ["NC-004", "NC-005"]) expect(items.get(id)?.refreshedAt).toBeDefined();
    });

    it("waits as before when that commit doesn't contain the merge", async () => {
      answers({ stdout: "base\n" });
      expect(await runCrew(flags(), deps({ sonar: person, now, sleep }))).toBe(0);
      expect(count(names(RUN_ID), "analysis_wait")).toBe(2);
      expect(count(names(RUN_ID), "analysis_wait_timeout")).toBe(2);
      expect(clock - NOW.getTime()).toBeGreaterThanOrEqual(config().gateWaitMinutes * 60_000);
    });

    it("fetches once when git doesn't know the commit, and asks again", async () => {
      answers(UNKNOWN, { stdout: "sha3\n" });
      expect(await runCrew(flags(), deps({ sonar: person, now, sleep }))).toBe(0);
      const from = asked().indexOf(ASK);
      expect(asked().slice(from, from + 3)).toEqual([ASK, "git fetch --prune origin", ASK]);
      expect(names(RUN_ID)).not.toContain("analysis_wait");
    });

    it("waits when git still can't tell, without fetching on every poll", async () => {
      const store = new ItemStore(paths().items).load();
      const log = new RunLog(join(root, "runs", "w"), "w", "Asia/Kolkata", { now });
      const loop = { budgetWarned: false, idleMs: 0, errorStreaks: new Map(), held: new Set<string>(), analysisWaits: new Map() };
      let fetches = 0;
      let online = false;
      const git = { fetch: async () => (fetches++, online ? undefined : Promise.reject(new Error("offline"))), mergeBase: async () => Promise.reject(new Error("bad object")) };
      const look = () => freshen({ config: config(), git, sonar: person, items: store, log, now, loop }, store.get("NC-004") as WorkItem);
      expect(await look()).toBe("wait");
      online = true;
      for (let i = 0; i < 3; i++) expect(await look()).toBe("wait");
      // The failed fetch is tried again; the one that worked isn't.
      expect(fetches).toBe(2);
      expect(names("w")).toEqual(["analysis_wait"]);
    });
  });

  it("goes on unchanged when SonarQube can't be asked, or the item was scanned after the merge", async () => {
    const store = new ItemStore(paths().items).load();
    store.upsert(queued("NC-002"));
    store.upsert(queued("NC-003", { createdAt: AFTER, sonarKeys: ["key-NC-003"] }));
    world.tirion.push(goodFix(), goodFix());
    const broken: CrewSonar = { ...fresh([AFTER]), lastAnalysis: async () => Promise.reject(new Error("sonar down")) };
    expect(await runCrew(flags(), deps({ sonar: broken, now, sleep }))).toBe(0);

    expect(events(RUN_ID).find((e) => e.event === "error" && e.item === "NC-002")?.msg).toContain("sonar down");
    expect(refreshes).toEqual([]);
    expect(fixesAt).toEqual(["NC-002.md", "NC-003.md"]);
  });

  it("skips as stale after one Tirion call that changed nothing when SonarQube closed the issue", async () => {
    new ItemStore(paths().items).load().upsert(item("NC-002", "PLANNED", { createdAt: AFTER }));
    world.tirion.push({ code: 0, finalText: "Already small; the brief looks like an older revision." });
    open = false;
    expect(await runCrew(flags(), deps({ sonar: fresh([AFTER]), now, sleep }))).toBe(0);

    const got = new ItemStore(paths().items).load().get("NC-002");
    expect(got?.state).toBe("SKIPPED");
    expect(got?.skipReason).toMatch(/^stale: /);
    expect(fixesAt).toEqual(["NC-002.md"]);
    expect(events(RUN_ID).find((e) => e.event === "skipped")?.data).toEqual({ finalText: "Already small; the brief looks like an older revision." });
    expect(new CrewStateStore(paths().crew).load()?.consecutiveFailures).toBe(0);
  });
});

describe("preflight (step 12)", () => {
  const failOf = (): LogEvent | undefined => events(RUN_ID).find((e) => e.event === "preflight_fail");

  async function refuses(check: string, d: CrewDeps = deps()): Promise<LogEvent | undefined> {
    expect(await runCrew(flags(), d)).toBe(1);
    const fail = failOf();
    expect(fail?.data).toEqual({ check, resume: false });
    expect(lines.at(-1)).toMatch(/^Preflight failed: .*Not starting\.$/);
    const ev = names(RUN_ID);
    expect(ev.slice(-2)).toEqual(["preflight_fail", "run_end"]);
    expect(ev.filter((e) => !["item_added", "scout_scan", "metrics"].includes(e))).toEqual(["run_start", "preflight_fail", "run_end"]);
    expect(world.commands.some((c) => c.startsWith("tirion --prompt") || c.startsWith("tirion vortex"))).toBe(false);
    expect(existsSync(paths().lock)).toBe(false);
    return fail;
  }

  it("passes on a new run and logs every check it ran, without tirion vortex status", async () => {
    issues = [issue("AX1", "python:S3626", 10)];
    world.tirion.push(goodFix());
    expect(await runCrew(flags({ maxItems: 1 }), deps({ config: config({ minQueueToStart: 1 }) }))).toBe(0);
    const ok = events(RUN_ID).find((e) => e.event === "preflight_ok");
    expect(ok?.data).toEqual({ checks: ["gh", "sonar", "provider_key", "public_api", "tirion", "target", "queue"], queued: 1, resume: false });
    expect(world.commands).toEqual(expect.arrayContaining(["gh auth status", "tirion doctor --json", "git pull --ff-only origin main"]));
    expect(world.commands.some((c) => c.includes("vortex"))).toBe(false);
    // The loop doesn't rescan right after preflight's scan.
    expect(count(names(RUN_ID), "scout_scan")).toBe(1);
  });

  it("stops when gh is not logged in", async () => {
    world.overrides.unshift((cmd) => (cmd.join(" ") === "gh auth status" ? { code: 1, stderr: "You are not logged into any GitHub hosts." } : undefined));
    expect((await refuses("gh auth status"))?.msg).toContain("not logged into any GitHub hosts");
  });

  it("stops when SONAR_TOKEN is missing or SonarQube rejects it", async () => {
    expect((await refuses("SonarQube", deps({ env: { GEMINI_API_KEY: "k-value" } })))?.msg).toContain("SONAR_TOKEN is not set");
  });

  it("stops when SonarQube rejects the token", async () => {
    const rejecting: CrewSonar = { ...sonar, validateToken: async () => false } as CrewSonar;
    expect((await refuses("SonarQube", deps({ sonar: rejecting })))?.msg).toContain("rejected SONAR_TOKEN");
  });

  it("stops when Tirion's doctor reports a problem", async () => {
    world.overrides.unshift((cmd) => (cmd[1] === "doctor" ? { code: 1, stdout: '{"error":"no provider is configured"}' } : undefined));
    expect((await refuses("Tirion"))?.msg).toContain("no provider is configured");
  });

  it("stops when the target tree is dirty", async () => {
    world.changes.set(FILE, " M");
    expect((await refuses("target"))?.msg).toContain("uncommitted changes");
    expect(world.changes.get(FILE)).toBe(" M");
  });

  it("stops when main has diverged from origin/main", async () => {
    world.overrides.unshift((cmd) => (cmd[1] === "pull" ? { code: 128, stderr: "fatal: Not possible to fast-forward, aborting." } : undefined));
    expect((await refuses("target"))?.msg).toContain("can't fast-forward");
  });

  it("stops when main is ahead of origin/main", async () => {
    world.local.set("main", 1);
    expect((await refuses("target"))?.msg).toContain("differs from origin/main");
  });

  it("switches a clean target on another branch to main and goes on", async () => {
    world.current = "nightcrew/NC-009";
    expect(await runCrew(flags(), deps())).toBe(0);
    expect(world.commands).toContain("git checkout main");
    expect(events(RUN_ID).find((e) => e.event === "preflight_note")?.msg).toBe("The target was on nightcrew/NC-009; switched to main.");
    expect(names(RUN_ID)).toContain("preflight_ok");
  });

  it("stops when the queue is shorter than minQueueToStart after the scan", async () => {
    issues = [issue("AX1", "python:S3626", 10)];
    const fail = await refuses("queue", deps({ config: config({ minQueueToStart: 2 }) }));
    expect(fail?.msg).toContain("1 items queued after the scan, fewer than minQueueToStart 2");
  });

  it("stops when the scan fails", async () => {
    const broken: CrewSonar = { ...sonar, searchIssues: async () => Promise.reject(new Error("sonar down")) };
    expect((await refuses("queue", deps({ sonar: broken })))?.msg).toContain("the scan failed: sonar down");
  });

  it("stops when the public API check can't run, before any item pays for it", async () => {
    world.overrides.unshift((cmd) => (cmd.includes("-I") ? { code: 127, stderr: "spawn python ENOENT" } : undefined));
    expect((await refuses("public API check"))?.msg).toContain("spawn python ENOENT");
  });

  it("runs only gh, SonarQube, the key and the public API check on a resume, leaving the dirty work branch to the reconciler", async () => {
    new CrewStateStore(paths().crew).save(crewState());
    world.changes.set(FILE, " M");
    world.current = "nightcrew/NC-002";
    expect(await runCrew(flags(), deps({ config: config({ minQueueToStart: 50 }) }))).toBe(0);
    const ok = events(OLD_RUN).find((e) => e.event === "preflight_ok");
    expect(ok?.data).toEqual({ checks: ["gh", "sonar", "provider_key", "public_api"], resume: true });
    expect(world.commands).not.toContain("tirion doctor --json");
    expect(names(OLD_RUN)).toContain("cleanup");
  });

  it("keeps a resumed run unfinished when its preflight fails", async () => {
    new CrewStateStore(paths().crew).save(crewState());
    expect(await runCrew(flags(), deps({ env: {} }))).toBe(1);
    expect(names(OLD_RUN)).toEqual(["preflight_fail"]);
    expect(new CrewStateStore(paths().crew).load()?.endedAt).toBeUndefined();
  });
});

describe("guardrails (step 12)", () => {
  it("paces items minMinutesPerItem apart, in sleeps of at most a minute", async () => {
    issues = [issue("AX1", "python:S3626", 10), issue("AX2", "python:S1481", 20), issue("AX3", "python:S1192", 30)];
    world.tirion.push(goodFix(), goodFix(), goodFix());
    const slept: number[] = [];
    const gh = new FakeGitHub();
    const cfg = config({ minMinutesPerItem: 2 });
    expect(await runCrew(flags({ dryRun: false, maxItems: 3 }), deps({ config: cfg, github: gh, sleep: async (ms) => void slept.push(ms) }))).toBe(0);
    expect(gh.merges).toHaveLength(3);
    // The clock stands still, so items 2 and 3 each wait the full 2 minutes.
    expect(slept).toEqual([60_000, 60_000, 60_000, 60_000]);
  });

  it("masks every token in both log files over a whole fake run", async () => {
    const gh = `ghp_${"A1b2C3d4".repeat(4)}`;
    const sq = `sqp_${"0f".repeat(20)}`;
    const sk = `sk-${"x9".repeat(15)}`;
    const google = `AIza${"Q".repeat(35)}`;
    const envSecret = "plain-secret-value-from-env";
    vi.stubEnv("NC_TEST_SECRET_TOKEN", envSecret);
    try {
      issues = [issue("AX1", "python:S3626", 10)];
      let scans = 0;
      const leaky: CrewSonar = {
        ...sonar,
        searchIssues: async () => (scans++ === 0 ? issues : Promise.reject(new Error(`401 for token ${sq} and ${google}`))),
      };
      let fetches = 0;
      world.overrides.unshift((cmd) =>
        cmd[1] === "fetch" && fetches++ === 1 ? { code: 128, stderr: `fatal: error connecting to https://x:${gh}@github.com (${envSecret}, ${sk})` } : undefined,
      );
      world.tirion.push({ ...goodFix(), finalText: `Done. Used ${sk} and ${gh}.` });
      expect(await runCrew(flags({ dryRun: false }), deps({ sonar: leaky, github: new FakeGitHub() }))).toBe(0);

      const dir = join(root, "runs", RUN_ID);
      const jsonl = readFileSync(join(dir, "run.log.jsonl"), "utf8");
      const human = readFileSync(join(dir, "run.log"), "utf8");
      expect(names(RUN_ID)).toEqual(expect.arrayContaining(["network_wait", "merged", "run_end"]));
      expect(events(RUN_ID).some((e) => e.agent === "scout" && e.event === "error")).toBe(true);
      for (const text of [jsonl, human]) {
        for (const secret of [gh, sq, sk, google, envSecret]) expect(text).not.toContain(secret);
        expect(text.split("\n").some(hasToken)).toBe(false);
        expect(text).toContain("***");
      }
      expect(scanDir(join(root, "runs"))).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
