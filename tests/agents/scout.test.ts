import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ALREADY_FIXED,
  MemoryCrew,
  MemoryItems,
  analysisCovers,
  isStaleSkip,
  lastMergeOnFile,
  mergedAtOf,
  mergesOf,
  needsFreshness,
  STALE_CLOSED,
  refreshChanged,
  refreshedItem,
  refreshItem,
  globToRegExp,
  isTestFile,
  kindOf,
  materialize,
  scan,
  type Draft,
  type SonarReader,
} from "../../src/agents/scout.js";
import { parseConfig, type CrewConfig } from "../../src/lib/config.js";
import { Git } from "../../src/lib/git.js";
import { RunLog } from "../../src/lib/log.js";
import type { FileCoverage, SonarHotspot, SonarIssue } from "../../src/lib/sonar.js";
import { CrewStateStore, ItemStore } from "../../src/lib/state.js";
import type { CrewState, ItemState, LogEvent, WorkItem } from "../../src/lib/types.js";
import { FakeWorld } from "../fixtures/fake-exec.js";

const FIXTURES = join(import.meta.dirname, "..", "fixtures", "sonar");
const fixture = (name: string): unknown => JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
const baseConfig = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "config", "crew.config.json"), "utf8")) as Record<
  string,
  unknown
>;

function config(patch: Record<string, unknown> = {}): CrewConfig {
  return parseConfig({
    ...baseConfig,
    targetDir: ".",
    pythonCmd: ["python"],
    testCmd: ["pytest", "-q"],
    sonar: { ...(baseConfig.sonar as object), targetProjectKey: "proj" },
    minMinutesPerItem: 0,
    ...patch,
  });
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
    expect(strutils[0]?.findings?.map((f) => [f.key, f.line])).toEqual([["s1", 10], ["s2", 20], ["s3", 30]]);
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

  describe("S117 on a parameter", () => {
    const FILE = "boltons/dictutils.py";
    const SOURCE = [
      "class D:",
      "    def update(self, E, G, **F):", // 2
      "        Local = E", // 3
      "    def _update_from_omd(self, E):", // 4
      "        pass",
      "",
    ].join("\n");
    const s117 = (key: string, line: number): SonarIssue => smell(key, line, FILE, "python:S117");
    const issues = [s117("p1", 2), s117("p2", 2), s117("local", 3), s117("private", 4), smell("jump", 2, FILE)];

    async function scanWith(source: string | null, log?: RunLog) {
      const world = new FakeWorld(".");
      world.realPublicApi = true;
      if (source !== null) world.files.set(`origin/main:${FILE}`, source);
      const git = new Git({ targetDir: "." }, { runner: world.runner });
      const items = new MemoryItems();
      const crew = new MemoryCrew(crewState());
      const { added } = await scan({ config: config(), sonar: fakeSonar({ issues }), items, crew, git, runner: world.runner, ...(log ? { log } : {}) });
      return added;
    }

    it("needs a person in a public signature, one item each; the rest is queued", async () => {
      const added = await scanWith(SOURCE);
      const person = added.filter((i) => i.state === "NEEDS_PERSON");
      expect(person.map((i) => i.sonarKeys)).toEqual([["p1"], ["p2"]]);
      expect(person.every((i) => i.needsPersonReason === "renaming a public parameter changes the API")).toBe(true);
      const queued = added.filter((i) => i.state === "QUEUED");
      expect(queued.map((i) => i.sonarKeys).sort()).toEqual([["jump"], ["local", "private"]]);
    });

    it.each([
      ["is missing", null],
      ["doesn't parse", "def ("],
    ])("is queued with a warning when the file %s", async (_name, source) => {
      const dir = mkdtempSync(join(tmpdir(), "nc-scout-"));
      try {
        const log = new RunLog(dir, "r1", "Asia/Kolkata");
        const added = await scanWith(source, log);
        expect(added.every((i) => i.state === "QUEUED")).toBe(true);
        expect(readFileSync(log.jsonlPath, "utf8")).toContain(`Could not check ${FILE} for public parameters`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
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

describe("findings a merge left open", () => {
  const FILE = "boltons/iterutils.py";
  const MERGED_AT = "2026-12-21T01:00:00+05:30";
  const open = (key: string, line: number, rule?: string) => smell(key, line, FILE, rule);
  /** An item stored before findings were kept, merged as `sha55`. */
  const parent = (extra: Partial<WorkItem> = {}) =>
    item("NC-055", "MERGED", { sonarKeys: ["a", "b", "c"], file: FILE, mergedAt: MERGED_AT, mergeSha: "sha55", branch: "nightcrew/NC-055", prNumber: 9, attempts: 1, ...extra });
  const analysed = (issues: SonarIssue[], revision = "sha55", hotspots: SonarHotspot[] = []): SonarReader => ({
    ...fakeSonar({ issues, hotspots }),
    lastAnalysis: async () => ({ key: "A", date: "2026-12-20T19:40:00+0000", revision }),
  });
  const byId = (items: MemoryItems, id: string) => items.list().find((i) => i.id === id);

  it("moves the 2 of 3 still open to one clean item, once, and verifies the merged one", async () => {
    const sonar = analysed([open("b", 413), open("c", 1585)]);
    const { result, items, crew } = await run(sonar, [parent()]);
    expect(result.added).toHaveLength(1);
    const left = result.added[0];
    expect(left).toMatchObject({ id: "NC-010", state: "QUEUED", leftoverFrom: "NC-055", sonarKeys: ["b", "c"], attempts: 0, refreshedAt: MERGED_AT });
    expect(left?.findings?.map((f) => f.line)).toEqual([413, 1585]);
    for (const field of ["branch", "prNumber", "personDecides"]) expect(left).not.toHaveProperty(field);
    expect(byId(items, "NC-055")).toMatchObject({ state: "VERIFIED", sonarKeys: ["a"] });
    const again = await scan({ config: config(), sonar, items, crew });
    expect(again.added).toEqual([]);
  });

  it("doesn't requeue a key that survives its second try", async () => {
    const second = parent({ id: "NC-056", sonarKeys: ["b"], leftoverFrom: "NC-055", mergeSha: "sha56" });
    const { result, items } = await run(analysed([open("b", 413)], "sha56"), [parent({ sonarKeys: ["a"] }), second]);
    expect(result.added).toEqual([]);
    expect(byId(items, "NC-056")?.state).toBe("MERGED");
  });

  it("doesn't call a merge that closed nothing verified", async () => {
    const { items } = await run(analysed([open("a", 1)]), [parent({ sonarKeys: ["a"] })]);
    expect(byId(items, "NC-055")).toMatchObject({ state: "MERGED", sonarKeys: [] });
    expect(byId(items, "NC-010")?.sonarKeys).toEqual(["a"]);
  });

  it("waits until SonarQube has analysed main at or after the merge", async () => {
    const issues = [open("b", 413)];
    const { result, items } = await run(analysed(issues, "older"), [parent()]);
    expect(result.added).toEqual([]);
    expect(byId(items, "NC-055")?.sonarKeys).toEqual(["a", "b", "c"]);
    expect((await run(fakeSonar({ issues }), [parent()])).result.added).toEqual([]);
  });

  it.each([
    ["contains the merge", async () => "sha55", 1],
    ["doesn't contain it", async () => "base", 0],
    ["is unknown to git", async () => Promise.reject(new Error("bad object")), 0],
  ])("asks git about an analysed commit a person merged: it %s", async (_name, mergeBase, added) => {
    const items = new MemoryItems([parent()]);
    const git = { showFile: async () => null, fetch: async () => undefined, mergeBase };
    const result = await scan({ config: config(), sonar: analysed([open("b", 413)], "person"), items, crew: new MemoryCrew(crewState(10)), git });
    expect(result.added).toHaveLength(added);
  });

  it("reads the findings again after the analysis, so one that just closed isn't requeued", async () => {
    let searches = 0;
    const sonar: SonarReader = { ...analysed([]), searchIssues: async () => (searches++ === 0 ? [open("b", 413), open("c", 1585)] : [open("c", 1580)]) };
    const { result } = await run(sonar, [parent()]);
    expect(result.added.map((i) => [i.sonarKeys, i.lines])).toEqual([[["c"], [1580, 1580]]]);
  });

  it("checks the lines again when another merge to the file came after the analysis", async () => {
    const later = parent({ id: "NC-057", sonarKeys: [], mergeSha: "sha57", mergedAt: "2026-12-21T01:20:00+05:30" });
    const { result, items } = await run(analysed([open("b", 413)]), [parent(), later]);
    const left = result.added[0];
    expect(left && lastMergeOnFile(left, items.list())?.id).toBe("NC-057");
  });

  it("checks the lines again when the crew merged between a person's commit and its analysis", async () => {
    // The analysis is dated 01:10, the later merge 01:05: the date alone would hide it.
    const later = parent({ id: "NC-057", sonarKeys: [], mergeSha: "sha57", mergedAt: "2026-12-21T01:05:00+05:30" });
    const items = new MemoryItems([parent(), later]);
    const git = { showFile: async () => null, mergeBase: async () => "sha55" };
    const result = await scan({ config: config(), sonar: analysed([open("b", 413)], "person"), items, crew: new MemoryCrew(crewState(10)), git });
    const left = result.added[0];
    expect(left?.refreshedAt).toBe(MERGED_AT);
    expect(left && lastMergeOnFile(left, items.list())?.id).toBe("NC-057");
  });

  it("applies the filters for new findings: a public parameter goes to a person, a skipped rule stays", async () => {
    const world = new FakeWorld(".");
    world.realPublicApi = true;
    world.files.set(`sha55:${FILE}`, "class D:\n    def update(self, E):\n        Local = E\n");
    const git = new Git({ targetDir: "." }, { runner: world.runner });
    const items = new MemoryItems([parent(), parent({ id: "NC-058", sonarKeys: ["todo"] })]);
    const issues = [open("b", 2, "python:S117"), open("c", 3, "python:S117"), open("todo", 1, "python:S1135")];
    const { added } = await scan({ config: config(), sonar: analysed(issues), items, crew: new MemoryCrew(crewState(10)), git, runner: world.runner });
    expect(added.map((i) => [i.sonarKeys, i.state, i.needsPersonReason, i.leftoverFrom])).toEqual([
      [["b"], "NEEDS_PERSON", "renaming a public parameter changes the API", "NC-055"],
      [["c"], "QUEUED", undefined, "NC-055"],
    ]);
    expect(byId(items, "NC-058")?.sonarKeys).toEqual(["todo"]);
  });

  it("moves an open hotspot too", async () => {
    const hotspot: SonarHotspot = { key: "h", component: `proj:${FILE}`, ruleKey: "python:S5332", line: 4 };
    const { result } = await run(analysed([], "sha55", [hotspot]), [parent({ kind: "hotspot", sonarKeys: ["h"] })]);
    expect(result.added[0]).toMatchObject({ kind: "hotspot", leftoverFrom: "NC-055", sonarKeys: ["h"] });
  });

  it("finishes a move that a crash cut between the two saves", async () => {
    const left = item("NC-060", "QUEUED", { sonarKeys: ["b"], file: FILE, leftoverFrom: "NC-055" });
    const findings = ["a", "b"].map((key) => ({ key }));
    const { result, items } = await run(analysed([open("b", 413)]), [parent({ sonarKeys: ["a", "b"], findings }), left]);
    expect(result.added).toEqual([]);
    expect(byId(items, "NC-055")).toMatchObject({ state: "VERIFIED", sonarKeys: ["a"], findings: [{ key: "a" }] });
  });

  it("logs a failed check and still finishes the scan", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nc-scout-"));
    try {
      const log = new RunLog(dir, "r1", "Asia/Kolkata");
      const sonar: SonarReader = { ...analysed([open("b", 413), open("new", 7)]), lastAnalysis: async () => Promise.reject(new Error("sonar down")) };
      const { added } = await scan({ config: config(), sonar, items: new MemoryItems([parent()]), crew: new MemoryCrew(crewState(10)), log });
      expect(added.map((i) => i.sonarKeys)).toEqual([["new"]]);
      expect(readFileSync(log.jsonlPath, "utf8")).toContain("Could not requeue findings that merged items left open: sonar down");
      await scan({ config: config(), sonar: analysed([open("b", 413)]), items: new MemoryItems([parent()]), crew: new MemoryCrew(crewState(10)), log });
      expect(readFileSync(log.jsonlPath, "utf8")).toContain("NC-010 queued, left over from NC-055: ");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fills in the findings of a queued item stored without them", async () => {
    const { items } = await run(fakeSonar({ issues: [open("a", 379), open("b", 413)] }), [item("NC-061", "QUEUED", { sonarKeys: ["a", "b"], file: FILE })]);
    expect(byId(items, "NC-061")).toMatchObject({ lines: [379, 413], findings: [{ key: "a", line: 379 }, { key: "b", line: 413 }] });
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

describe("freshness", () => {
  const merged = (id: string, ts: string, extra: Partial<WorkItem> = {}): WorkItem =>
    item(id, "MERGED", { history: [{ ts, from: "GATE_PASSED", to: "MERGED" }], ...extra });

  it("finds the latest merge to the same file after the item was scanned or refreshed", () => {
    const target = item("NC-039", "QUEUED", { sonarKeys: ["K"], createdAt: "2026-12-18T19:00:00+05:30" });
    const all = [
      target,
      merged("NC-030", "2026-12-18T18:00:00+05:30"),
      merged("NC-037", "2026-12-18T19:20:00+05:30"),
      merged("NC-038", "2026-12-18T19:10:00+05:30"),
      merged("NC-040", "2026-12-18T19:30:00+05:30", { file: "boltons/other.py" }),
      item("NC-041", "PR_OPEN", { history: [{ ts: "2026-12-18T19:40:00+05:30", from: "GATE_PASSED", to: "MERGED" }] }),
    ];
    expect(lastMergeOnFile(target, all)).toEqual({ id: "NC-037", mergedAt: "2026-12-18T19:20:00+05:30" });
    expect(lastMergeOnFile({ ...target, refreshedAt: "2026-12-18T19:25:00+05:30" }, all)).toBeUndefined();
    expect(mergedAtOf(item("NC-042", "VERIFIED", { history: [{ ts: "t1", from: "GATE_PASSED", to: "MERGED" }] }))).toBe("t1");
    expect(mergedAtOf(item("NC-043", "VERIFIED"))).toBeUndefined();
  });

  it("prefers GitHub's mergedAt over the history time (a restart moves the history time late)", () => {
    const target = item("NC-039", "QUEUED", { sonarKeys: ["K"], createdAt: "2026-12-18T19:00:00+05:30" });
    const late = merged("NC-037", "2026-12-18T23:50:00+05:30", { mergedAt: "2026-12-18T19:20:00+05:30", mergeSha: "sha37" });
    const other = merged("NC-038", "2026-12-18T19:30:00+05:30");
    expect(mergedAtOf(late)).toBe("2026-12-18T19:20:00+05:30");
    expect(mergesOf([other, late, target]).map((m) => m.id)).toEqual(["NC-037", "NC-038"]);
    expect(lastMergeOnFile(target, [target, late, other])).toEqual({ id: "NC-038", mergedAt: "2026-12-18T19:30:00+05:30" });
    expect(lastMergeOnFile(target, [target, late])).toEqual({ id: "NC-037", mergedAt: "2026-12-18T19:20:00+05:30", mergeSha: "sha37" });
  });

  it("covers queued issue items only", () => {
    expect(needsFreshness(item("A", "QUEUED", { sonarKeys: ["K"] }))).toBe(true);
    expect(needsFreshness(item("B", "QUEUED"))).toBe(false);
    expect(needsFreshness(item("C", "QUEUED", { sonarKeys: ["K"], kind: "hotspot" }))).toBe(false);
    expect(needsFreshness(item("D", "PLANNED", { sonarKeys: ["K"] }))).toBe(false);
  });

  describe("analysisCovers", () => {
    const at = (date: string, revision?: string) => (revision === undefined ? { key: "a", date } : { key: "a", date, revision });
    const A = { id: "NC-036", mergedAt: "2026-12-18T19:00:00+05:30", mergeSha: "shaA" };
    const B = { id: "NC-037", mergedAt: "2026-12-18T19:20:00+05:30", mergeSha: "shaB" };
    const C = { id: "NC-038", mergedAt: "2026-12-18T19:40:00+05:30", mergeSha: "shaC" };
    const merges = [A, B, C];
    const LATER = "2026-12-18T14:30:00+0000";
    const git = (mergeBase: () => Promise<string>) => ({ mergeBase });

    it("doesn't accept an older revision even when it is dated after the merge", async () => {
      expect(await analysisCovers(at(LATER, "shaA"), B, merges, git(async () => "shaA"))).toBe(false);
      expect(await analysisCovers(at(LATER, "unknown"), B, merges)).toBeUndefined();
    });

    it("accepts the merge's own revision or a later merge's, without asking git", async () => {
      const never = git(async () => Promise.reject(new Error("asked")));
      expect(await analysisCovers(at("2026-12-18T13:00:00+0000", "shaB"), B, merges, never)).toBe(true);
      expect(await analysisCovers(at(LATER, "shaC"), B, merges, never)).toBe(true);
    });

    it("asks git about any other revision, and can't tell when git doesn't know it", async () => {
      expect(await analysisCovers(at(LATER, "person"), B, merges, git(async () => "shaB"))).toBe(true);
      expect(await analysisCovers(at(LATER, "person"), B, merges, git(async () => Promise.reject(new Error("bad object"))))).toBeUndefined();
    });

    it("falls back to the date when the merge SHA or the revision is missing", async () => {
      const noSha = { id: B.id, mergedAt: B.mergedAt };
      expect(await analysisCovers(at("2026-12-18T14:00:00+0000", "shaA"), noSha, merges)).toBe(true);
      expect(await analysisCovers(at("2026-12-18T13:40:00+0000", "shaA"), noSha, merges)).toBe(false);
      expect(await analysisCovers(at("2026-12-18T14:00:00+0000"), B, merges)).toBe(true);
    });
  });

  it("refreshes every key: open keys give lines and message, none open means closed", async () => {
    const states: Record<string, { key: string; open: boolean; line?: number; message?: string } | null> = {
      K1: { key: "K1", open: false },
      K2: { key: "K2", open: true, line: 40, message: "m2" },
      K3: { key: "K3", open: true, line: 44 },
      K4: null,
    };
    const sonar = { refreshIssue: async (k: string) => states[k] ?? null };
    expect(await refreshItem(sonar, { sonarKeys: ["K1", "K2", "K3"] })).toEqual({
      open: true,
      lines: [40, 44],
      message: "m2",
      findings: [{ key: "K2", line: 40, message: "m2" }, { key: "K3", line: 44 }],
    });
    expect(await refreshItem(sonar, { sonarKeys: ["K1", "K4"] })).toEqual({ open: false });
    expect(await refreshItem({ refreshIssue: async () => ({ key: "K", open: true }) }, { sonarKeys: ["K"] })).toEqual({ open: true, findings: [{ key: "K" }] });
  });

  it("detects a moved finding and rewrites lines, message and title", () => {
    const old = item("NC-039", "QUEUED", { lines: [626, 640], message: "complexity 20", rule: "python:S3776" });
    expect(refreshChanged(old, { open: true, lines: [626, 640], message: "complexity 20" })).toBe(false);
    expect(refreshChanged(old, { open: true })).toBe(false);
    expect(refreshChanged(old, { open: true, lines: [600, 640] })).toBe(true);
    expect(refreshChanged(old, { open: true, lines: [626, 641] })).toBe(true);
    expect(refreshChanged(old, { open: true, message: "complexity 17" })).toBe(true);
    const moved = refreshedItem(old, { open: true, lines: [600, 610], message: "complexity 17" });
    expect(moved).toMatchObject({ lines: [600, 610], message: "complexity 17", title: "boltons/a.py:600 complexity 17" });
    expect(refreshedItem(item("X", "QUEUED"), { open: true }).title).toBe("boltons/a.py finding");
  });

  it("updates each finding, and sees one in the middle move or close", () => {
    const findings = [{ key: "a", line: 10, message: "m" }, { key: "b", line: 20, message: "m" }, { key: "c", line: 30, message: "m" }];
    const old = item("NC-055", "QUEUED", { lines: [10, 30], message: "m", findings });
    const same = { open: true, lines: [10, 30] as [number, number], message: "m" };
    expect(refreshChanged(old, { ...same, findings })).toBe(false);
    const moved = [{ key: "a", line: 10 }, { key: "b", line: 22 }, { key: "c", line: 30 }];
    expect(refreshChanged(old, { ...same, findings: moved })).toBe(true);
    expect(refreshedItem(old, { ...same, findings: moved }).findings?.[1]).toEqual({ key: "b", line: 22, message: "m" });
    const closed = [findings[0], findings[2]].flatMap((f) => f ?? []);
    expect(refreshChanged(old, { ...same, findings: closed })).toBe(true);
    expect(refreshedItem(old, { ...same, findings: closed }).findings?.map((f) => f.key)).toEqual(["a", "c"]);
  });

  it("tells stale skips from failures", () => {
    expect(isStaleSkip(item("A", "SKIPPED", { skipReason: ALREADY_FIXED }))).toBe(true);
    expect(isStaleSkip(item("B", "SKIPPED", { skipReason: STALE_CLOSED }))).toBe(true);
    expect(isStaleSkip(item("B2", "SKIPPED", { skipReason: "Tirion finished without changing any file" }))).toBe(false);
    expect(isStaleSkip(item("C", "SKIPPED", { skipReason: "tests failed" }))).toBe(false);
    expect(isStaleSkip(item("D", "SKIPPED"))).toBe(false);
    expect(isStaleSkip(item("E", "QUEUED", { skipReason: ALREADY_FIXED }))).toBe(false);
  });
});
