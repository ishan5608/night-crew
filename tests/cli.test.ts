import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { SonarReader } from "../src/agents/scout.js";
import { defaultDeps, formatScoutReport, main, type CliDeps } from "../src/cli.js";
import { parseConfig } from "../src/lib/config.js";
import type { SonarIssue } from "../src/lib/sonar.js";
import type { WorkItem } from "../src/lib/types.js";

const rawConfig = {
  ...(JSON.parse(readFileSync(join(import.meta.dirname, "..", "config", "crew.config.json"), "utf8")) as object),
  targetDir: "/nowhere",
  pythonCmd: ["python"],
  testCmd: ["pytest", "-q"],
  minMinutesPerItem: 0,
};

function issue(n: number, rule = "python:S3626"): SonarIssue {
  return { key: `k${n}`, rule, severity: "MINOR", message: `m${n}`, component: `proj:boltons/f${n}.py`, type: "CODE_SMELL", line: n };
}

function deps(issues: SonarIssue[], existing: WorkItem[] = []): { deps: CliDeps; lines: string[]; sonarCalls: string[] } {
  const lines: string[] = [];
  const sonarCalls: string[] = [];
  const sonar: SonarReader = {
    searchIssues: async () => {
      sonarCalls.push("issues");
      return issues;
    },
    searchHotspots: async () => [],
    fileCoverage: async () => [],
    projectMeasures: async () => {
      throw new Error("not expected");
    },
    qualityGate: async () => "NONE",
  };
  return {
    lines,
    sonarCalls,
    deps: {
      loadConfig: () => parseConfig(rawConfig),
      makeSonar: () => sonar,
      readItems: () => existing,
      readCrew: () => undefined,
      out: (line) => lines.push(line),
      crew: async () => 0,
      report: async () => 0,
      replay: async () => 0,
      site: async () => 0,
      requeue: async () => 0,
    },
  };
}

describe("cli", () => {
  it("scout prints the top 20 queued items, totals and needs-person count", async () => {
    const issues = Array.from({ length: 22 }, (_, i) => issue(i + 1));
    issues.push(issue(99, "python:S1244"));
    const { deps: d, lines, sonarCalls } = deps(issues);
    expect(await main(["scout"], d)).toBe(0);
    expect(sonarCalls).toEqual(["issues"]);
    expect(lines[0]).toBe("Scan added 23 new items (read-only: nothing saved).");
    expect(lines[1]).toBe("Top 20 of 22 queued items:");
    const itemLines = lines.filter((l) => l.startsWith("NC-"));
    expect(itemLines).toHaveLength(20);
    expect(itemLines[0]).toBe(`NC-001  smell       python:S3626            boltons/f1.py:1 m1`);
    expect(lines).toContain("  smell      22");
    expect(lines).toContain("Needs a person: 1");
  });

  it("scout only reads the target repo: it never fetches", async () => {
    const left: WorkItem = {
      id: "NC-055",
      kind: "smell",
      title: "t",
      sonarKeys: ["k1"],
      file: "boltons/f1.py",
      priority: 60,
      state: "MERGED",
      attempts: 1,
      tirionSessionIds: [],
      costUsd: 0,
      omegaRunIds: [],
      createdAt: "2026-12-21T00:00:00+05:30",
      updatedAt: "2026-12-21T00:00:00+05:30",
      mergedAt: "2026-12-21T01:00:00+05:30",
      mergeSha: "sha55",
      history: [],
    };
    const { deps: d, lines } = deps([issue(1), issue(2, "python:S117")], [left]);
    const sonar = d.makeSonar(parseConfig(rawConfig));
    d.makeSonar = () => ({ ...sonar, lastAnalysis: async () => ({ key: "A", date: "2026-12-20T19:40:00+0000", revision: "person" }) });
    const commands: string[] = [];
    d.runner = async (cmd) => {
      commands.push(cmd.join(" "));
      return { code: 0, stdout: cmd.includes("merge-base") ? "sha55\n" : "", stderr: "", timedOut: false, durationMs: 1 };
    };
    expect(await main(["scout"], d)).toBe(0);
    expect(lines[0]).toBe("Scan added 2 new items (read-only: nothing saved).");
    expect(commands).toContain("git merge-base sha55 person");
    expect(commands.some((c) => c.startsWith("git ls-tree"))).toBe(true);
    expect(commands.filter((c) => c.includes("fetch"))).toEqual([]);
  });

  it("rejects an unknown command", async () => {
    const { deps: d, lines } = deps([]);
    expect(await main(["nope"], d)).toBe(2);
    expect(lines[0]).toMatch(/unknown command: nope/);
    expect(await main([], d)).toBe(2);
  });

  it("passes crew flags to the crew runner and returns its exit code", async () => {
    const { deps: d } = deps([]);
    const seen: (readonly string[])[] = [];
    d.crew = async (argv) => {
      seen.push(argv);
      return 3;
    };
    expect(await main(["crew", "--dry-run", "--max-items", "3"], d)).toBe(3);
    expect(seen).toEqual([["--dry-run", "--max-items", "3"]]);
  });

  it("passes report arguments to the reporter and returns its exit code", async () => {
    const { deps: d } = deps([]);
    const seen: (readonly string[])[] = [];
    d.report = async (argv) => {
      seen.push(argv);
      return 4;
    };
    expect(await main(["report", "2026-12-20-2158"], d)).toBe(4);
    expect(seen).toEqual([["2026-12-20-2158"]]);
  });

  it("passes ids to requeue and returns its exit code", async () => {
    const { deps: d } = deps([]);
    const seen: (readonly string[])[] = [];
    d.requeue = async (argv) => {
      seen.push(argv);
      return 1;
    };
    expect(await main(["requeue", "NC-060", "NC-072"], d)).toBe(1);
    expect(seen).toEqual([["NC-060", "NC-072"]]);
  });

  it("formats an empty report", () => {
    expect(formatScoutReport([])).toContain("Needs a person: 0");
  });

  it("has default dependencies", () => {
    expect(Array.isArray(defaultDeps.readItems())).toBe(true);
    expect(() => defaultDeps.readCrew()).not.toThrow();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    defaultDeps.out("hello");
    expect(log).toHaveBeenCalledWith("hello");
    expect(defaultDeps.makeSonar(parseConfig(rawConfig))).toBeDefined();
    log.mockRestore();
    warn.mockRestore();
  });
});
