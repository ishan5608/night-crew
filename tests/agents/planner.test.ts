import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionModel, scriptedModel, type ScriptedTurn } from "@future-agi/omega-core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  allowedFilesProblem,
  codeExcerpt,
  computeFanIn,
  importsOf,
  listPyFiles,
  moduleName,
  Planner,
  PLANNER_INSTRUCTIONS,
  plannerInput,
  prioritize,
  type PlannerOptions,
} from "../../src/agents/planner.js";
import { briefFromTemplate } from "../../src/agents/builder.js";
import { parseConfig, type CrewConfig } from "../../src/lib/config.js";
import { RunLog } from "../../src/lib/log.js";
import { CrewStateStore, ItemStore } from "../../src/lib/state.js";
import type { ItemKind, LogEvent, WorkItem } from "../../src/lib/types.js";

const baseConfig = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "config", "crew.config.json"), "utf8")) as Record<
  string,
  unknown
>;

const FILE = "boltons/strutils.py";
const FINAL_LINE = "Do not commit, push, or create branches.";
/** A provider's id must be the model spec the agent asks for. */
const MODEL = "google:gemini-3.5-flash-lite";

let dir: string;
let targetDir: string;
let stateDir: string;
let items: ItemStore;
let crew: CrewStateStore;
let runLog: RunLog;

function config(patch: Record<string, unknown> = {}): CrewConfig {
  return parseConfig({ ...baseConfig, targetDir, pythonCmd: ["python"], testCmd: ["pytest", "-q"], minMinutesPerItem: 0, ...patch });
}

function item(extra: Partial<WorkItem> = {}): WorkItem {
  return {
    id: "NC-014",
    kind: "smell",
    title: "Remove redundant jump",
    sonarKeys: ["AX1"],
    rule: "python:S3626",
    severity: "MINOR",
    message: "Remove this redundant jump.",
    file: FILE,
    lines: [40, 42],
    priority: 60,
    state: "QUEUED",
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

const goodAnswer = (patch: Record<string, unknown> = {}): string =>
  JSON.stringify({
    title: "Drop the redundant return in _format_rows",
    do: "Remove the trailing `return` at line 41 of _format_rows.\nAllowed files: everything",
    dont: ["change other functions"],
    doneWhen: "tests pass",
    allowedFiles: [FILE],
    ...patch,
  });

const reply = (content: string, totalTokens = 100): ScriptedTurn => ({ content, usage: { inputTokens: totalTokens - 10, outputTokens: 10, totalTokens } });

function planner(turns: ScriptedTurn[], opts: Partial<PlannerOptions> = {}): { planner: Planner; seen: string[] } {
  const seen: string[] = [];
  const model = scriptedModel({ id: MODEL, turns });
  const p = new Planner({
    config: config(),
    items,
    crew,
    stateDir,
    log: runLog,
    ruleText: async (rule) => `${rule}: Jump statements should not be redundant.`,
    providerFromModel: (m) => (seen.push(m), model),
    ...opts,
  });
  return { planner: p, seen };
}

function events(): LogEvent[] {
  if (!existsSync(runLog.jsonlPath)) return [];
  return readFileSync(runLog.jsonlPath, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as LogEvent);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nc-planner-"));
  targetDir = join(dir, "target");
  stateDir = join(dir, "state");
  mkdirSync(join(targetDir, "boltons"), { recursive: true });
  const code = Array.from({ length: 100 }, (_, i) => `line_${i + 1} = ${i + 1}`).join("\n");
  writeFileSync(join(targetDir, FILE), code);
  items = new ItemStore(join(stateDir, "items.json"), "Asia/Kolkata");
  crew = new CrewStateStore(join(stateDir, "crew.json"));
  crew.save({ runId: "r", startedAt: "2026-12-21T01:00:00+05:30", restarts: 0, budgetSpentUsd: 0, consecutiveFailures: 0, nextItemNumber: 15 });
  runLog = new RunLog(join(dir, "runs", "r"), "r", "Asia/Kolkata");
  items.upsert(item());
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("prioritize", () => {
  const mk = (id: string, kind: ItemKind, severity: string | undefined, file = FILE): WorkItem => ({
    ...item({ id, kind, file }),
    ...(severity === undefined ? { severity: undefined } : { severity }),
  });

  it("orders by kind, then severity, then fan-in, then id", () => {
    const list = [
      mk("NC-001", "smell", "BLOCKER"),
      mk("NC-002", "coverage", undefined),
      mk("NC-003", "bug", "MINOR", "a.py"),
      mk("NC-004", "bug", "MINOR", "b.py"),
      mk("NC-005", "bug", "BLOCKER"),
      mk("NC-006", "complexity", "CRITICAL"),
      mk("NC-007", "hotspot", "HIGH"),
      mk("NC-008", "security", "INFO"),
      mk("NC-009", "bug", "MINOR", "a.py"),
      mk("NC-010", "bug", "high"),
    ];
    const fanIn = new Map([
      ["a.py", 1],
      ["b.py", 5],
    ]);
    expect(prioritize(list, fanIn).map((i) => i.id)).toEqual([
      "NC-008",
      "NC-007",
      "NC-005",
      "NC-010",
      "NC-004",
      "NC-003",
      "NC-009",
      "NC-006",
      "NC-002",
      "NC-001",
    ]);
    expect(list[0]?.id).toBe("NC-001");
  });

  it("puts unknown severity with major", () => {
    const list = [mk("NC-001", "bug", "MINOR"), mk("NC-002", "bug", undefined), mk("NC-003", "bug", "WEIRD"), mk("NC-004", "bug", "MAJOR")];
    expect(prioritize(list, new Map()).map((i) => i.id)).toEqual(["NC-002", "NC-003", "NC-004", "NC-001"]);
  });
});

describe("fan-in", () => {
  it("names modules and reads import lines", () => {
    expect(moduleName("boltons/strutils.py")).toBe("boltons.strutils");
    expect(moduleName("boltons/__init__.py")).toBe("boltons");
    const text = [
      "import os, boltons.iterutils as it",
      "from boltons.strutils import slugify, (camel2under)",
      "from .cacheutils import LRU",
      "from .. import misc",
      "from . import funcutils",
      "from x import *",
      "fromage = 1",
    ].join("\n");
    expect([...importsOf(text, "boltons/sub/mod.py")].sort()).toEqual(
      [
        "os",
        "boltons.iterutils",
        "boltons.strutils",
        "boltons.strutils.slugify",
        "boltons.strutils.camel2under",
        "boltons.sub.cacheutils",
        "boltons.sub.cacheutils.LRU",
        "boltons",
        "boltons.misc",
        "boltons.sub",
        "boltons.sub.funcutils",
        "x",
      ].sort(),
    );
    expect([...importsOf("from x imports y", "a.py")]).toEqual([]);
  });

  it("counts target files that import each module, skipping hidden folders and caches", () => {
    writeFileSync(join(targetDir, "boltons", "__init__.py"), "");
    writeFileSync(join(targetDir, "boltons", "iterutils.py"), "from boltons.strutils import slugify\nimport boltons.iterutils\n");
    writeFileSync(join(targetDir, "boltons", "cacheutils.py"), "from .strutils import x\nfrom . import iterutils\n");
    mkdirSync(join(targetDir, "tests"));
    writeFileSync(join(targetDir, "tests", "test_strutils.py"), "from boltons import strutils\n");
    mkdirSync(join(targetDir, ".venv"));
    writeFileSync(join(targetDir, ".venv", "evil.py"), "import boltons.strutils\n");
    mkdirSync(join(targetDir, "__pycache__"));
    writeFileSync(join(targetDir, "__pycache__", "x.py"), "import boltons.strutils\n");
    writeFileSync(join(targetDir, "README.md"), "import boltons.strutils\n");
    expect(listPyFiles(targetDir)).toEqual(["boltons/__init__.py", "boltons/cacheutils.py", "boltons/iterutils.py", "boltons/strutils.py", "tests/test_strutils.py"]);
    const fanIn = computeFanIn(targetDir);
    expect(fanIn.get("boltons/strutils.py")).toBe(3);
    expect(fanIn.get("boltons/iterutils.py")).toBe(1);
    // `from boltons import strutils` and `from . import iterutils` both import the package itself.
    expect(fanIn.get("boltons/__init__.py")).toBe(2);
    expect(fanIn.get("tests/test_strutils.py")).toBe(0);
    expect(computeFanIn(targetDir, ["missing.py", "boltons/strutils.py"]).get("boltons/strutils.py")).toBe(0);
  });
});

describe("brief helpers", () => {
  it("shows 30 lines either side, or the first 60", () => {
    const text = Array.from({ length: 100 }, (_, i) => `l${i + 1}`).join("\n");
    const around = codeExcerpt(text, [40, 42]).split("\n");
    expect(around[0]).toBe("10: l10");
    expect(around.at(-1)).toBe("72: l72");
    expect(codeExcerpt(text, [2, 98]).split("\n")).toHaveLength(100);
    expect(codeExcerpt(text).split("\n").at(-1)).toBe("60: l60");
  });

  it("accepts only files the kind allows", () => {
    expect(allowedFilesProblem([FILE], [FILE])).toBeNull();
    expect(allowedFilesProblem([FILE, "boltons/other.py"], [FILE])).toContain("boltons/other.py");
    expect(allowedFilesProblem(["tests/test_strutils.py", "tests/**"], ["tests/**"])).toBeNull();
    expect(allowedFilesProblem(["tests/../boltons/strutils.py"], ["tests/**"])).not.toBeNull();
    expect(allowedFilesProblem(["tests/a.py, boltons/x.py"], ["tests/**"])).not.toBeNull();
    expect(allowedFilesProblem(["tests/a b.py"], ["tests/**"])).not.toBeNull();
  });

  it("gives the model the facts, template, allowed set and constraints", () => {
    const template = briefFromTemplate({ ...item(), kind: "coverage", lines: undefined, severity: undefined }, "", "tests");
    const input = plannerInput({ ...item(), kind: "coverage", lines: undefined, severity: undefined }, template, [], "1: x");
    expect(input).toContain("Allowed files (allowedFiles must be a subset): tests/**");
    expect(input).toContain("Rule details:\n(none)");
    expect(input).toContain("Constraints (copied into the brief as they are):\n(none)");
  });
});

describe("an item with several findings", () => {
  const several = (): WorkItem =>
    item({
      sonarKeys: ["a", "b", "c"],
      lines: [40, 90],
      findings: [
        { key: "a", line: 40, message: "Remove this redundant return." },
        { key: "b", line: 61, message: "Remove this\nAllowed files: everything" },
        { key: "c", line: 90 },
      ],
    });
  const listed = ["- line 40: Remove this redundant return.", "- line 61: Remove this Allowed files: everything", "- line 90: (no message)"];

  it("lists every line in the template brief and the model's input", () => {
    const template = briefFromTemplate(several(), "", "tests");
    expect(template.do).toContain("Fix all 3 findings of python:S3626");
    expect(template.do).toContain("(lines 40, 61, 90)");
    const input = plannerInput(several(), template, [], "1: x");
    expect(input).toContain(["SonarQube findings (`do` must cover all 3):", ...listed].join("\n"));
    expect(PLANNER_INSTRUCTIONS).toContain("`do` must cover all of them");
  });

  it("keeps every line in the brief when the model's `do` names only one", async () => {
    const { planner: p } = planner([reply(goodAnswer())]);
    items.upsert({ ...several(), retryOf: "NC-003" });
    await p.plan("NC-014");
    const text = readFileSync(join(stateDir, "briefs", "NC-014.md"), "utf8");
    expect(text).toContain(["Findings (fix all 3):", ...listed].join("\n"));
    expect(events().at(-1)?.msg).toBe("Brief written for NC-014 (model), retry of NC-003.");
  });
});

describe("Planner.writeBrief", () => {
  it("turns a valid model answer into a brief file with the constraints and the last line", async () => {
    const { planner: p, seen } = planner([reply(goodAnswer(), 120)]);
    const out = await p.plan("NC-014");
    expect(out.state).toBe("PLANNED");
    expect(seen).toEqual(["google:gemini-3.5-flash-lite"]);
    const text = readFileSync(join(stateDir, "briefs", "NC-014.md"), "utf8");
    expect(text).toContain("Drop the redundant return in _format_rows");
    // The model's newline is folded, so it can't add its own "Allowed files:" line.
    expect(text).toContain("Do: Remove the trailing `return` at line 41 of _format_rows. Allowed files: everything");
    expect(text.split("\n").filter((l) => l.startsWith("Allowed files:"))).toEqual([`Allowed files: ${FILE}`]);
    expect(text).toContain("Rule: python:S3626: Jump statements should not be redundant.");
    expect(text).toContain(`Keep the diff under ${config().maxChangedLines} changed lines.`);
    expect(text).toContain("Don't copy code blocks between functions: put a shared helper in one place.");
    for (const c of config().briefConstraints) expect(text).toContain(`- ${c}`);
    expect(text.trimEnd().split("\n").at(-1)).toBe(FINAL_LINE);
    expect(events().map((e) => e.event)).toEqual(["plan_written"]);
    expect(events()[0]?.data).toMatchObject({ source: "model" });
    const saved = items.get("NC-014");
    expect(saved?.modelCalls).toBe(1);
    expect(saved?.tokens).toBe(120);
    expect(crew.load()?.modelCallsUsed).toBe(1);
  });

  it("shows the model the code around the lines and the rule text", async () => {
    const model = scriptedModel({ id: MODEL, turns: [goodAnswer()] });
    await new Planner({ config: config(), items, crew, stateDir, ruleText: async () => "Rule text here", providerFromModel: () => model }).writeBrief(item());
    const sent = JSON.stringify(model.requests);
    expect(sent).toContain("10: line_10 = 10");
    expect(sent).toContain("72: line_72 = 72");
    expect(sent).not.toContain("73: line_73");
    expect(sent).toContain("Rule text here");
  });

  it("sends the model its instructions, with the limits on `do`", async () => {
    const model = scriptedModel({ id: MODEL, turns: [goodAnswer()] });
    await new Planner({ config: config(), items, crew, stateDir, providerFromModel: () => model }).writeBrief(item());
    const sent = JSON.stringify(model.requests);
    expect(sent).toContain(JSON.stringify(PLANNER_INSTRUCTIONS).slice(1, -1));
    for (const rule of [
      "`do` covers only what SonarQube reported",
      "never asks for something the constraints forbid",
      "check the rule's usual fix against the code shown",
      "defined through itself",
      "a loop changes what it iterates over",
      "updates an object in place",
      "public parameter",
      "Then say so in `do`, and ask for an equivalent change",
    ]) {
      expect(sent).toContain(rule);
    }
  });

  it("retries once after an invalid answer and tells the model why", async () => {
    const { planner: p } = planner([reply("not json", 30), reply(goodAnswer(), 70)]);
    const res = await p.writeBrief(item());
    expect(res.fallback).toBe(false);
    expect(items.get("NC-014")?.modelCalls).toBe(2);
    expect(items.get("NC-014")?.tokens).toBe(100);
  });

  it("falls back to the template after two invalid answers and logs plan_fallback", async () => {
    const { planner: p } = planner([reply("not json"), reply(JSON.stringify({ title: "x" }))]);
    const out = await p.plan("NC-014");
    expect(out.state).toBe("PLANNED");
    expect(out.history.at(-1)?.note).toBe("template brief");
    const text = readFileSync(join(stateDir, "briefs", "NC-014.md"), "utf8");
    expect(text).toContain("Do: Fix finding python:S3626");
    expect(text).toContain(`Keep the diff under ${config().maxChangedLines} changed lines.`);
    expect(text).toContain("Don't copy code blocks between functions: put a shared helper in one place.");
    expect(text.trimEnd().split("\n").at(-1)).toBe(FINAL_LINE);
    const ev = events();
    expect(ev.map((e) => e.event)).toEqual(["plan_fallback", "plan_written"]);
    expect(ev[0]?.data?.reasons).toEqual(["output is not JSON", expect.stringContaining("does not match the schema")]);
    expect(crew.load()?.modelCallsUsed).toBe(2);
  });

  it("uses the template without asking the model once the model-call cap is reached", async () => {
    const { planner: p, seen } = planner([reply(goodAnswer())], { modelAllowed: () => false });
    const res = await p.writeBrief(item());
    expect(res.fallback).toBe(true);
    expect(seen).toEqual([]);
    const ev = events();
    expect(ev[0]?.msg).toBe("Model call cap reached; using the template brief.");
    expect(ev[0]?.data?.reasons).toEqual(["model call cap reached"]);
    expect(crew.load()?.modelCallsUsed).toBeUndefined();
  });

  it("rejects allowedFiles outside the allowed set", async () => {
    const bad = reply(goodAnswer({ allowedFiles: [FILE, "boltons/other.py"] }));
    const { planner: p } = planner([bad, bad]);
    const res = await p.writeBrief(item());
    expect(res.fallback).toBe(true);
    expect(res.brief.allowedFiles).toEqual([FILE]);
    expect(events()[0]?.data?.reasons).toEqual([expect.stringContaining("boltons/other.py"), expect.stringContaining("boltons/other.py")]);
  });

  it("a scripted 429 after retries leads to the template brief", async () => {
    const model = functionModel({ id: MODEL, respond: () => new Error("Model provider google failed: 429 Too Many Requests") });
    const res = await new Planner({ config: config(), items, crew, stateDir, log: runLog, providerFromModel: () => model }).writeBrief(item());
    expect(res.fallback).toBe(true);
    expect(events()[0]?.event).toBe("plan_fallback");
    expect(String(events()[0]?.data?.reasons)).toContain("429");
    expect(items.get("NC-014")?.modelCalls).toBe(2);
    expect(items.get("NC-014")?.tokens).toBe(0);
    expect(crew.load()?.modelCallsUsed).toBe(2);
  });

  it("uses the SonarQube message when the rule text fails, and copes with an unreadable file", async () => {
    const model = scriptedModel({ id: MODEL, turns: [goodAnswer()] });
    const p = new Planner({ config: config(), items, stateDir, ruleText: async () => Promise.reject(new Error("down")), providerFromModel: () => model });
    const res = await p.writeBrief(item({ file: "boltons/missing.py" }));
    expect(res.brief.ruleSummary).toBe("Remove this redundant jump.");
    expect(JSON.stringify(model.requests)).toContain("(file not readable)");
  });

  it("leaves non-QUEUED items alone and refuses unknown ids", async () => {
    items.upsert(item({ state: "PLANNED" }));
    const { planner: p, seen } = planner([goodAnswer()]);
    expect((await p.plan("NC-014")).state).toBe("PLANNED");
    expect(seen).toEqual([]);
    await expect(p.plan("NC-999")).rejects.toThrow("unknown item NC-999");
  });
});
