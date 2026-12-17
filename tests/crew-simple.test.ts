import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  crewPaths,
  FlagError,
  heartbeat,
  newRunId,
  parseCrewFlags,
  resumeLine,
  ruleTextLookup,
  runCrew,
  type CrewDeps,
  type CrewFlags,
  type CrewSonar,
} from "../src/crew-simple.js";
import { parseConfig, type CrewConfig } from "../src/lib/config.js";
import { RunLog } from "../src/lib/log.js";
import type { SonarIssue } from "../src/lib/sonar.js";
import { CrewStateStore, ItemStore, readJson, writeJsonAtomic } from "../src/lib/state.js";
import type { CrewState, ItemState, LogEvent, WorkItem } from "../src/lib/types.js";
import { FakeWorld } from "./fixtures/fake-exec.js";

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
  return parseConfig({ ...baseConfig, targetDir, testCmd: ["pytest", "-q"], tirion: { command: ["tirion"], timeoutSec: 30 }, ...patch });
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

function events(runId: string): LogEvent[] {
  const file = join(root, "runs", runId, "run.log.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as LogEvent);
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

  it("refuses when preflight fails, keeping the run unfinished and releasing the lock", async () => {
    expect(await runCrew(flags(), deps({ config: config({ requireVortex: true }) }))).toBe(1);
    expect(names(RUN_ID)).toEqual(["run_start", "preflight_fail"]);
    expect(lines[0]).toMatch(/Preflight failed: Tirion Vortex is not ready/);
    expect(existsSync(paths().lock)).toBe(false);
    expect(new CrewStateStore(paths().crew).load()?.endedAt).toBeUndefined();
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
    expect(ev.filter((e) => e === "vortex_unavailable")).toHaveLength(1);
    expect(ev).toEqual(expect.arrayContaining(["preflight_ok", "scout_scan", "plan_fallback", "tirion_start", "tests_pass", "dry_run"]));
    expect(ev.at(-1)).toBe("run_end");
    expect(events(RUN_ID).at(-1)?.msg).toContain("queue empty");
    expect(world.commands.some((c) => c.startsWith("git push") || c.startsWith("gh pr create") || c.startsWith("gh pr merge"))).toBe(false);
    expect(ruleCalls).toEqual(["python:S3626"]);
    expect(readFileSync(join(root, "state", "briefs", "NC-001.md"), "utf8")).toContain("Rule: Jump statements should not be redundant. Remove it.");
    expect(existsSync(join(root, "runs", RUN_ID, "metrics.jsonl"))).toBe(true);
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

  it("logs a failed scan and an item error, and keeps going", async () => {
    const broken: CrewSonar = { ...sonar, searchIssues: async () => Promise.reject(new Error("sonar down")) };
    new ItemStore(paths().items).load().upsert(item("NC-001", "PLANNED"));
    world.overrides.unshift((cmd) => (cmd[0] === "git" && cmd[1] === "fetch" ? { code: 128, stderr: "network down" } : undefined));
    expect(await runCrew(flags(), deps({ sonar: broken }))).toBe(0);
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
    expect(ev.map((e) => e.event).slice(0, 5)).toEqual(["restart_detected", "vortex_unavailable", "preflight_ok", "cleanup", "resume"]);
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
    expect(resumeLine({ discarded: false, merged: 0, now: "2026-12-21T03:14:00+05:30" })).toBe(
      "Resuming the run: no item was in progress. Skipping 0 items already merged.",
    );
    expect(resumeLine({ item: item("NC-1", "TESTED"), discarded: false, merged: 2, now: "x" })).toContain("at TESTED: continuing (attempt 1)");
    expect(resumeLine({ discarded: true, merged: 0, now: "" })).toContain("after discarding unfinished edits");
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
