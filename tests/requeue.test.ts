import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lastMergeOnFile } from "../src/agents/scout.js";
import { crewPaths, runCrew } from "../src/crew.js";
import { parseConfig, type CrewConfig } from "../src/lib/config.js";
import type { FileCoverage, IssueState, SonarHotspot } from "../src/lib/sonar.js";
import { CrewStateStore, ItemStore, readJson, writeJsonAtomic } from "../src/lib/state.js";
import type { ItemState, WorkItem } from "../src/lib/types.js";
import { requeue, requeueMain, type RequeueSonar } from "../src/requeue.js";
import { FakeWorld, PREFLIGHT_ENV } from "./fixtures/fake-exec.js";

const baseConfig = JSON.parse(readFileSync(join(import.meta.dirname, "..", "config", "crew.config.json"), "utf8")) as Record<string, unknown>;
const FILE = "boltons/strutils.py";
const NOW = new Date("2026-12-22T04:00:00Z");
const DEAD_PID = 2 ** 30;

let root: string;
let lines: string[];
let open: Map<string, number>;
let hotspots: SonarHotspot[];
let coverage: FileCoverage[];

const paths = () => crewPaths(root);
const store = () => new ItemStore(paths().items, "Asia/Kolkata").load();

function config(): CrewConfig {
  return parseConfig({
    ...baseConfig,
    targetDir: join(root, "target"),
    pythonCmd: ["python"],
    testCmd: ["pytest", "-q"],
    tirion: { command: ["tirion"], timeoutSec: 30 },
    minQueueToStart: 0,
    minMinutesPerItem: 0,
  });
}

const sonar: RequeueSonar = {
  refreshIssue: async (key): Promise<IssueState | null> => {
    const line = open.get(key);
    return line === undefined ? null : { key, open: true, line, message: `Fix ${key}.` };
  },
  searchHotspots: async () => hotspots,
  fileCoverage: async () => coverage,
  lastAnalysis: async () => ({ key: "A", date: "2026-12-21T22:31:56+0000", revision: "sha9" }),
};

function item(id: string, state: ItemState, extra: Partial<WorkItem> = {}): WorkItem {
  return {
    id,
    kind: "smell",
    title: "Old title",
    sonarKeys: [`${id}-a`, `${id}-b`],
    rule: "python:S3626",
    file: FILE,
    priority: 63,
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

const used = { attempts: 2, branch: "nightcrew/old", prNumber: 4, prUrl: "u", lastFailure: "f", tirionSessionIds: ["s"], costUsd: 1, personDecides: true };

const go = (...ids: string[]) => requeue(ids, { config: config(), root, sonar, out: (l) => lines.push(l), now: () => NOW });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nc-requeue-"));
  mkdirSync(join(root, "target", "boltons"), { recursive: true });
  lines = [];
  hotspots = [];
  coverage = [];
  open = new Map([["NC-001-a", 12], ["NC-001-b", 40], ["NC-002-a", 7]]);
  const items = store();
  items.upsert(item("NC-001", "SKIPPED", { ...used, skipReason: "tests failed" }));
  items.upsert(item("NC-002", "NEEDS_PERSON", { ...used, needsPersonReason: "disagreement" }));
  items.upsert(item("NC-003", "MERGED"));
  new CrewStateStore(paths().crew).save({
    runId: "2026-12-21-2201",
    startedAt: "2026-12-21T22:01:00+05:30",
    endedAt: "2026-12-22T05:00:00+05:30",
    restarts: 0,
    budgetSpentUsd: 0,
    consecutiveFailures: 0,
    nextItemNumber: 5,
  });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("requeue", () => {
  it("adds a clean item with the same findings, and leaves out one that is gone", async () => {
    expect(await go("NC-002", "NC-001")).toBe(0);
    expect(lines).toEqual([
      "NC-002: queued again as NC-005 (1 finding); SonarQube no longer reports NC-002-b.",
      "NC-001: queued again as NC-006 (2 findings).",
    ]);
    const items = store();
    const retry = items.get("NC-006");
    expect(retry).toMatchObject({
      state: "QUEUED",
      retryOf: "NC-001",
      sonarKeys: ["NC-001-a", "NC-001-b"],
      findings: [{ key: "NC-001-a", line: 12, message: "Fix NC-001-a." }, { key: "NC-001-b", line: 40, message: "Fix NC-001-b." }],
      lines: [12, 40],
      rule: "python:S3626",
      priority: 63,
      attempts: 0,
      costUsd: 0,
      tirionSessionIds: [],
      history: [],
    });
    for (const field of ["branch", "prNumber", "prUrl", "lastFailure", "skipReason", "personDecides"]) expect(retry).not.toHaveProperty(field);
    expect(items.get("NC-005")).toMatchObject({ retryOf: "NC-002", sonarKeys: ["NC-002-a"] });
    expect(items.get("NC-001")?.state).toBe("SKIPPED");
    expect(new CrewStateStore(paths().crew).load()?.nextItemNumber).toBe(7);
    expect(existsSync(paths().lock)).toBe(false);
  });

  it("says how fresh the findings are only when the crew merged the analysed commit; else any merge to the file counts", async () => {
    const MERGED_AT = "2026-12-22T04:00:00+05:30";
    const items = store();
    items.upsert(item("NC-003", "MERGED", { mergedAt: MERGED_AT, mergeSha: "sha3" }));
    expect(await go("NC-001")).toBe(0);
    const retry = store().get("NC-005");
    expect(retry).not.toHaveProperty("refreshedAt");
    // The retry was created after that merge, but its findings may be older.
    expect(retry && lastMergeOnFile(retry, store().list())?.id).toBe("NC-003");

    items.load().upsert(item("NC-003", "MERGED", { mergedAt: MERGED_AT, mergeSha: "sha9" }));
    expect(await go("NC-002")).toBe(0);
    const fresh = store().get("NC-006");
    expect(fresh?.refreshedAt).toBe(MERGED_AT);
    expect(fresh && lastMergeOnFile(fresh, store().list())).toBeUndefined();
  });

  it("says when nothing is left to requeue", async () => {
    open.clear();
    expect(await go("NC-001")).toBe(0);
    expect(lines).toEqual(["NC-001: nothing to requeue, SonarQube no longer reports NC-001-a, NC-001-b."]);
    expect(store().list()).toHaveLength(3);
  });

  it("looks hotspots and coverage up where SonarQube keeps them", async () => {
    const items = store();
    items.upsert(item("NC-010", "NEEDS_PERSON", { kind: "hotspot", sonarKeys: ["h1"] }));
    items.upsert(item("NC-011", "NEEDS_PERSON", { kind: "hotspot", sonarKeys: ["h2"] }));
    items.upsert(item("NC-012", "SKIPPED", { kind: "coverage", sonarKeys: [], rule: undefined, coverageBefore: 20 }));
    items.upsert(item("NC-013", "SKIPPED", { kind: "coverage", sonarKeys: [], rule: undefined, file: "boltons/done.py" }));
    hotspots = [{ key: "h1", component: `p:${FILE}`, line: 5 }];
    coverage = [{ path: FILE, coverage: 45, uncoveredLines: 60 }, { path: "boltons/done.py", coverage: 99, uncoveredLines: 1 }];
    expect(await go("NC-010", "NC-011", "NC-012", "NC-013")).toBe(0);
    expect(lines).toEqual([
      "NC-010: queued again as NC-005 (1 finding).",
      "NC-011: nothing to requeue, SonarQube no longer reports h2.",
      "NC-012: queued again as NC-006 (coverage).",
      "NC-013: nothing to requeue, SonarQube no longer reports low coverage of boltons/done.py.",
    ]);
    expect(store().get("NC-006")).toMatchObject({ kind: "coverage", coverageBefore: 45, retryOf: "NC-012" });
  });

  describe("refuses, and changes nothing", () => {
    async function refused(ids: string[], expected: string[]): Promise<void> {
      const before = readFileSync(paths().items, "utf8");
      const crew = readFileSync(paths().crew, "utf8");
      expect(await go(...ids)).toBe(1);
      expect(lines).toEqual(expected);
      expect(readFileSync(paths().items, "utf8")).toBe(before);
      expect(readFileSync(paths().crew, "utf8")).toBe(crew);
    }

    it("an unknown id and any other state, with one line per id", () =>
      refused(
        ["NC-001", "NC-404", "NC-003"],
        [
          "NC-001: not requeued, because another id was refused.",
          "NC-404: refused, no such item.",
          "NC-003: refused, it is MERGED, and only SKIPPED or NEEDS_PERSON items can be requeued.",
        ],
      ));

    it("an item whose retry, or a retry of that, is unfinished", async () => {
      const items = store();
      items.upsert(item("NC-020", "SKIPPED", { retryOf: "NC-001" }));
      items.upsert(item("NC-021", "PR_OPEN", { retryOf: "NC-020" }));
      await refused(
        ["NC-001", "NC-020"],
        ["NC-001: refused, already requeued as NC-021, which is still PR_OPEN.", "NC-020: refused, already requeued as NC-021, which is still PR_OPEN."],
      );
    });

    it("an item whose finding an unfinished leftover of its retry holds", async () => {
      const items = store();
      items.upsert(item("NC-020", "MERGED", { retryOf: "NC-001", sonarKeys: ["NC-001-a"] }));
      items.upsert(item("NC-021", "QUEUED", { leftoverFrom: "NC-020", sonarKeys: ["NC-001-b"] }));
      await refused(["NC-001"], ["NC-001: refused, NC-021 has the same finding and is still QUEUED."]);
    });

    it("two ids that share a finding without being retries of each other", async () => {
      store().upsert(item("NC-021", "SKIPPED", { leftoverFrom: "NC-020", sonarKeys: ["NC-001-b"] }));
      await refused(
        ["NC-001", "NC-021"],
        ["NC-001: not requeued, because another id was refused.", "NC-021: refused, it shares a finding with NC-001."],
      );
    });

    it("two ids with the same findings", async () => {
      store().upsert(item("NC-020", "SKIPPED", { retryOf: "NC-001" }));
      await refused(
        ["NC-001", "NC-020"],
        ["NC-001: not requeued, because another id was refused.", "NC-020: refused, it has the same findings as NC-001."],
      );
    });

    it("while a run is in progress, leaving its lock", async () => {
      const lock = { pid: process.pid, runId: "2026-12-21-2201", startedAt: "2026-12-21T22:01:00+05:30", host: "h" };
      writeJsonAtomic(paths().lock, lock);
      const before = readFileSync(paths().items, "utf8");
      expect(await go("NC-001")).toBe(1);
      expect(lines[0]).toMatch(/^Night Crew is already running .*Nothing requeued/);
      expect(readFileSync(paths().items, "utf8")).toBe(before);
      expect(readJson(paths().lock, undefined)).toEqual(lock);
    });

    it("no ids", async () => {
      expect(await go()).toBe(2);
      expect(lines[0]).toMatch(/^usage: npm run requeue/);
    });
  });

  it("allows another retry once the last one ended, and puts a killed crew's lock back", async () => {
    store().upsert(item("NC-004", "SKIPPED", { retryOf: "NC-001" }));
    const lock = { pid: DEAD_PID, runId: "2026-12-21-2201", startedAt: "2026-12-21T22:01:00+05:30", host: "h" };
    writeJsonAtomic(paths().lock, lock);
    expect(await go("NC-001")).toBe(0);
    expect(store().get("NC-005")?.retryOf).toBe("NC-001");
    expect(readJson(paths().lock, undefined)).toEqual(lock);
  });

  it("changes nothing and frees the lock when SonarQube fails", async () => {
    const down: RequeueSonar = { ...sonar, refreshIssue: async () => Promise.reject(new Error("sonar down")) };
    await expect(requeue(["NC-001"], { config: config(), root, sonar: down })).rejects.toThrow("sonar down");
    expect(store().list()).toHaveLength(3);
    expect(existsSync(paths().lock)).toBe(false);
  });

  it("runs with the config file", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    writeJsonAtomic(join(root, "crew.config.json"), config());
    expect(await requeueMain(["NC-404"], root, "crew.config.json")).toBe(1);
    expect(log).toHaveBeenCalledWith("NC-404: refused, no such item.");
    log.mockRestore();
    warn.mockRestore();
  });

  it("lets the crew plan the new item on a new branch", async () => {
    expect(await go("NC-001")).toBe(0);
    const world = new FakeWorld(join(root, "target"));
    world.overrides.push((cmd) => (cmd[0] === "tirion" && cmd[1] === "doctor" ? { code: 0, stdout: '{"data":{}}' } : undefined));
    world.tirion.push({ code: 0, writes: { [FILE]: "x = 1\n" }, status: { [FILE]: " M" }, numstat: `1\t1\t${FILE}\n` });
    const code = await runCrew(
      { dryRun: true, newRun: false },
      {
        config: config(),
        root,
        sonar: {
          searchIssues: async () => [],
          searchHotspots: async () => [],
          fileCoverage: async () => [],
          projectMeasures: async () => ({ bugs: 0, vulnerabilities: 0, codeSmells: 0, hotspots: 0, coverage: 80 }),
          qualityGate: async () => "OK",
          ruleDetails: async (key) => ({ key, name: "Redundant jump", description: "Remove it." }),
        },
        runner: world.runner,
        out: () => undefined,
        now: () => NOW,
        sleep: async () => undefined,
        providerFromModel: (id) => functionModel({ id, respond: () => new Error("429 rate limited") }),
        env: PREFLIGHT_ENV,
      },
    );
    expect(code).toBe(0);
    expect(store().get("NC-005")).toMatchObject({ state: "TESTED", branch: "nightcrew/NC-005", retryOf: "NC-001" });
    expect(world.commands).toContain("git checkout -B nightcrew/NC-005 origin/main");
    const brief = readFileSync(join(root, "state", "briefs", "NC-005.md"), "utf8");
    expect(brief).toContain("- line 12: Fix NC-001-a.\n- line 40: Fix NC-001-b.");
    const log = readFileSync(join(root, "runs", "2026-12-22-0930", "run.log.jsonl"), "utf8");
    expect(log).toContain("Brief written for NC-005 (template), retry of NC-001.");
  });
});
