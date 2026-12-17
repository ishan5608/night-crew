import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MemoryCrew,
  MemoryItems,
  globToRegExp,
  isTestFile,
  kindOf,
  materialize,
  scan,
  type Draft,
  type SonarReader,
} from "../../src/agents/scout.js";
import { parseConfig, type CrewConfig } from "../../src/lib/config.js";
import { RunLog } from "../../src/lib/log.js";
import type { FileCoverage, SonarHotspot, SonarIssue } from "../../src/lib/sonar.js";
import { CrewStateStore, ItemStore } from "../../src/lib/state.js";
import type { CrewState, ItemState, LogEvent, WorkItem } from "../../src/lib/types.js";

const FIXTURES = join(import.meta.dirname, "..", "fixtures", "sonar");
const fixture = (name: string): unknown => JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
const baseConfig = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "config", "crew.config.json"), "utf8")) as Record<
  string,
  unknown
>;

function config(patch: Record<string, unknown> = {}): CrewConfig {
  return parseConfig({ ...baseConfig, sonar: { ...(baseConfig.sonar as object), targetProjectKey: "proj" }, ...patch });
}

const fixtureIssues = [
  ...(fixture("issues-page1.json") as { issues: SonarIssue[] }).issues,
  ...(fixture("issues-page2.json") as { issues: SonarIssue[] }).issues,
];
const fixtureHotspots = (fixture("hotspots.json") as { hotspots: SonarHotspot[] }).hotspots;

function fakeSonar(data: { issues?: SonarIssue[]; hotspots?: SonarHotspot[]; coverage?: FileCoverage[] } = {}): SonarReader {
  return {
    searchIssues: async () => data.issues ?? [],
    searchHotspots: async () => data.hotspots ?? [],
    fileCoverage: async () => data.coverage ?? [],
    projectMeasures: async () => ({ bugs: 4, vulnerabilities: 1, codeSmells: 330, hotspots: 2, coverage: 75.2 }),
    qualityGate: async () => "ERROR",
  };
}

function smell(key: string, line: number, file = "boltons/strutils.py", rule = "python:S3626"): SonarIssue {
  return { key, rule, severity: "MINOR", message: "Remove this redundant jump.", component: `proj:${file}`, type: "CODE_SMELL", line };
}

function crewState(next = 1): CrewState {
  return { runId: "2026-12-21-0100", startedAt: "2026-12-21T01:00:00+05:30", restarts: 0, budgetSpentUsd: 0, consecutiveFailures: 0, nextItemNumber: next };
}

function item(id: string, state: ItemState, extra: Partial<WorkItem> = {}): WorkItem {
  return {
    id,
    kind: "smell",
    title: id,
    sonarKeys: [],
    file: "boltons/a.py",
    priority: 50,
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

async function run(sonar: SonarReader, existing: WorkItem[] = [], cfg = config()) {
  const items = new MemoryItems(existing);
  const crew = new MemoryCrew(crewState(10));
  const result = await scan({ config: cfg, sonar, items, crew, now: () => new Date("2026-12-20T20:00:00Z") });
  return { result, items, crew };
}

describe("helpers", () => {
  it("matches globs", () => {
    expect(globToRegExp("tests/**").test("tests/a/b.py")).toBe(true);
    expect(globToRegExp("docs/**").test("boltons/docs.py")).toBe(false);
    expect(globToRegExp("**/conf.py").test("conf.py")).toBe(true);
    expect(globToRegExp("**/conf.py").test("a/b/conf.py")).toBe(true);
    expect(globToRegExp("boltons/*.py").test("boltons/x/y.py")).toBe(false);
    expect(globToRegExp("a?.py").test("ab.py")).toBe(true);
    expect(globToRegExp("pyproject.toml").test("pyprojectXtoml")).toBe(false);
  });

  it("recognizes test files", () => {
    expect(isTestFile("tests/test_a.py")).toBe(true);
    expect(isTestFile("pkg/test_a.py")).toBe(true);
    expect(isTestFile("pkg/a_test.py")).toBe(true);
    expect(isTestFile("src/x.test.ts")).toBe(true);
    expect(isTestFile("spec/a.py", "spec")).toBe(true);
    expect(isTestFile("spec/a.py", "spec//")).toBe(true);
    expect(isTestFile("specs/a.py", "spec/")).toBe(false);
    expect(isTestFile("boltons/testutils.py")).toBe(false);
  });

  it("maps kinds from type or impacts", () => {
    expect(kindOf({ rule: "python:S3776", type: "CODE_SMELL" })).toBe("complexity");
    expect(kindOf({ rule: "x", type: "VULNERABILITY" })).toBe("security");
    expect(kindOf({ rule: "x", impacts: [{ softwareQuality: "SECURITY" }] })).toBe("security");
    expect(kindOf({ rule: "x", type: "BUG" })).toBe("bug");
    expect(kindOf({ rule: "x", impacts: [{ softwareQuality: "RELIABILITY", severity: "HIGH" }] })).toBe("bug");
    expect(kindOf({ rule: "x", impacts: [{ softwareQuality: "MAINTAINABILITY" }] })).toBe("smell");
    expect(kindOf({ rule: "x" })).toBe("smell");
  });

  it("never reuses an id that is already taken", () => {
    const draft: Draft = { kind: "smell", title: "t", sonarKeys: ["k"], file: "f", priority: 1, state: "QUEUED" };
    const { items, nextNumber } = materialize([draft, draft], 5, new Set(["NC-006"]), "ts");
    expect(items.map((i) => i.id)).toEqual(["NC-005", "NC-007"]);
    expect(nextNumber).toBe(8);
  });
});

describe("scan", () => {
  it("turns issues into items by kind, with ids from nextItemNumber", async () => {
    const { result, crew } = await run(fakeSonar({ issues: fixtureIssues }), [], config({ needsPersonRules: [] }));
    const byKey = new Map(result.added.map((i) => [i.sonarKeys[0], i]));
    expect(byKey.get("AX-cx1")?.kind).toBe("complexity");
    expect(byKey.get("AX-bug1")?.kind).toBe("bug");
    expect(byKey.get("AX-bug1")?.severity).toBe("HIGH");
    expect(byKey.get("AX-vul1")?.kind).toBe("security");
    expect(byKey.get("AX-cx1")).toMatchObject({ file: "boltons/iterutils.py", lines: [120, 120], rule: "python:S3776" });
    expect(result.added.map((i) => i.id).sort()).toEqual(["NC-010", "NC-011", "NC-012"]);
    expect(crew.load()?.nextItemNumber).toBe(13);
    expect(result.added.every((i) => i.state === "QUEUED" && i.createdAt === "2026-12-21T01:30:00+05:30")).toBe(true);
    expect(result.metrics).toBeUndefined();
  });

  it("groups 4 same-rule smells in one file into 3 keys plus 1", async () => {
    const issues = [smell("s4", 40), smell("s1", 10), smell("s3", 30), smell("s2", 20), smell("o1", 5, "boltons/other.py")];
    const { result } = await run(fakeSonar({ issues }));
    const strutils = result.added.filter((i) => i.file === "boltons/strutils.py");
    expect(strutils.map((i) => i.sonarKeys)).toEqual([["s1", "s2", "s3"], ["s4"]]);
    expect(strutils[0]?.lines).toEqual([10, 30]);
    expect(result.added).toHaveLength(3);
  });

  it("orders kinds security, hotspot, bug, complexity, coverage, smell", async () => {
    const major = (key: string, extra: Partial<SonarIssue>): SonarIssue => ({ ...smell(key, 1), severity: "MAJOR", ...extra });
    const issues = [
      major("sm", {}),
      major("cx", { rule: "python:S3776" }),
      major("bg", { type: "BUG" }),
      major("vu", { type: "VULNERABILITY" }),
    ];
    const hotspots: SonarHotspot[] = [{ key: "hs", component: "proj:boltons/h.py", vulnerabilityProbability: "MEDIUM" }];
    const coverage: FileCoverage[] = [{ path: "boltons/c.py", coverage: 10, uncoveredLines: 50 }];
    const { result } = await run(fakeSonar({ issues, hotspots, coverage }), [], config({ needsPersonRules: [] }));
    const kinds = [...result.added].sort((a, b) => a.priority - b.priority).map((i) => i.kind);
    expect(kinds).toEqual(["security", "hotspot", "bug", "complexity", "coverage", "smell"]);
  });

  it("does not group bugs", async () => {
    const issues = [1, 2].map((n) => ({ ...smell(`b${n}`, n), type: "BUG" }));
    const { result } = await run(fakeSonar({ issues }));
    expect(result.added).toHaveLength(2);
  });

  it("skips keys already in any item, including SKIPPED ones", async () => {
    const existing = [item("NC-001", "SKIPPED", { sonarKeys: ["s1"] }), item("NC-002", "QUEUED", { sonarKeys: ["s2"] })];
    const { result } = await run(fakeSonar({ issues: [smell("s1", 1), smell("s2", 2), smell("s3", 3)] }), existing);
    expect(result.added.map((i) => i.sonarKeys)).toEqual([["s3"]]);
  });

  it("applies skipRules, skipPaths and test-file filters", async () => {
    const issues = [
      smell("todo", 1, "boltons/a.py", "python:S1135"),
      smell("doc", 1, "docs/conf.py"),
      smell("test", 1, "tests/test_a.py"),
      smell("keep", 1, "boltons/a.py"),
    ];
    const { result } = await run(fakeSonar({ issues }));
    expect(result.added.map((i) => i.sonarKeys[0])).toEqual(["keep"]);
  });

  it("creates needsPersonRules issues and hotspots directly as NEEDS_PERSON, never queued", async () => {
    const issues = [...fixtureIssues, { ...smell("f1", 686, "boltons/iterutils.py", "python:S1244"), type: "BUG" }];
    const { result } = await run(fakeSonar({ issues, hotspots: fixtureHotspots }));
    const person = result.added.filter((i) => i.state === "NEEDS_PERSON");
    expect(person.map((i) => i.sonarKeys[0]).sort()).toEqual(["AX-vul1", "HS-1", "f1"]);
    for (const p of person) {
      expect(p.needsPersonReason).toBe(`rule needs a person: ${p.rule}`);
      expect(p.history).toEqual([]);
    }
    const hs2 = result.added.find((i) => i.sonarKeys[0] === "HS-2");
    expect(hs2).toMatchObject({ kind: "hotspot", state: "QUEUED", rule: "python:S5332", lines: [40, 41], severity: "MEDIUM" });
  });

  it("queues low-coverage files within the thresholds, excluding tests", async () => {
    const coverage = (fixture("component_tree.json") as { components: { key: string; measures: { metric: string; value: string }[] }[] }).components.map(
      (c): FileCoverage => ({
        path: c.key.slice(c.key.indexOf(":") + 1),
        coverage: Number(c.measures[0]?.value),
        uncoveredLines: Number(c.measures[1]?.value),
      }),
    );
    coverage.push({ path: "boltons/nodata.py", coverage: null, uncoveredLines: null });
    const { result } = await run(fakeSonar({ coverage }));
    expect(result.added.map((i) => [i.file, i.coverageBefore])).toEqual([
      ["boltons/strutils.py", 55],
      ["boltons/ioutils.py", 70.5],
    ]);
    expect(result.added[0]).toMatchObject({ kind: "coverage", sonarKeys: [], state: "QUEUED" });
  });

  it("respects coverage.maxQueued and one item per file", async () => {
    const coverage: FileCoverage[] = ["a", "b", "c", "d"].map((n, i) => ({ path: `boltons/${n}.py`, coverage: 10, uncoveredLines: 100 - i }));
    const existing = [
      item("NC-001", "QUEUED", { kind: "coverage", file: "boltons/a.py" }),
      item("NC-002", "VERIFIED", { kind: "coverage", file: "boltons/zz.py" }),
    ];
    const cfg = config({ coverage: { fileThreshold: 80, minUncoveredLines: 10, minGainPoints: 1, maxQueued: 2 } });
    const { result } = await run(fakeSonar({ coverage }), existing, cfg);
    expect(result.added.map((i) => i.file)).toEqual(["boltons/b.py"]);
  });

  it("verifies MERGED items whose findings are gone", async () => {
    const existing = [
      item("NC-001", "MERGED", { sonarKeys: ["gone"] }),
      item("NC-002", "MERGED", { sonarKeys: ["s1"] }),
      item("NC-003", "MERGED", { kind: "coverage", file: "boltons/c.py", coverageBefore: 50 }),
      item("NC-004", "MERGED", { kind: "coverage", file: "boltons/d.py", coverageBefore: 50 }),
      item("NC-005", "QUEUED", { sonarKeys: ["gone2"] }),
    ];
    const coverage: FileCoverage[] = [
      { path: "boltons/c.py", coverage: 62, uncoveredLines: 3 },
      { path: "boltons/d.py", coverage: 50, uncoveredLines: 3 },
    ];
    const { result, items } = await run(fakeSonar({ issues: [smell("s1", 1)], coverage }), existing);
    expect(result.verified.map((i) => i.id)).toEqual(["NC-001", "NC-003"]);
    expect(items.list().find((i) => i.id === "NC-001")?.state).toBe("VERIFIED");
    expect(items.list().find((i) => i.id === "NC-005")?.state).toBe("QUEUED");
  });
});

describe("scan with a run folder", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nc-scout-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("saves items and the id counter, appends metrics and logs events", async () => {
    const items = new ItemStore(join(dir, "state", "items.json"), "Asia/Kolkata").load();
    items.upsert(item("NC-001", "MERGED", { sonarKeys: ["gone"] }));
    const crew = new CrewStateStore(join(dir, "state", "crew.json"));
    crew.save(crewState(2));
    const runDir = join(dir, "runs", "r1");
    const log = new RunLog(runDir, "r1", "Asia/Kolkata");
    const sonar = fakeSonar({ issues: fixtureIssues, hotspots: fixtureHotspots });

    const result = await scan({ config: config(), sonar, items, crew, log, runDir });

    expect(crew.load()?.nextItemNumber).toBe(2 + result.added.length);
    expect(new ItemStore(items.path).load().list()).toHaveLength(1 + result.added.length);
    const metrics = readFileSync(join(runDir, "metrics.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as unknown);
    expect(metrics).toHaveLength(1);
    expect(metrics[0]).toMatchObject({ openIssues: 3, hotspotsToReview: 2, coverage: 75.2, qualityGate: "ERROR", merged: 1, needsPerson: 2, queued: 3 });
    const events = readFileSync(log.jsonlPath, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as LogEvent).event);
    expect(new Set(events)).toEqual(new Set(["item_verified", "item_added", "scout_scan", "metrics"]));
    expect(events.filter((e) => e === "item_added")).toHaveLength(result.added.length);
  });
});

describe("MemoryItems / MemoryCrew", () => {
  it("replace items by id and reject unknown ids", () => {
    const items = new MemoryItems([item("NC-001", "QUEUED")]);
    items.upsert(item("NC-001", "PLANNED"));
    expect(items.list().map((i) => i.state)).toEqual(["PLANNED"]);
    expect(() => items.transition("NC-404", "SKIPPED")).toThrow(/unknown item/);
    expect(() => new MemoryCrew(undefined).update({ nextItemNumber: 2 })).toThrow(/no crew state/);
  });

  it("starts ids at 1 without a crew state", async () => {
    const items = new MemoryItems();
    const result = await scan({ config: config(), sonar: fakeSonar({ issues: [smell("s1", 1)] }), items, crew: new MemoryCrew(undefined) });
    expect(result.added[0]?.id).toBe("NC-001");
  });
});
