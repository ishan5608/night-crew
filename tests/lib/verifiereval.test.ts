import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tirionSummaryPath } from "../../src/agents/builder.js";
import * as verifierModule from "../../src/agents/verifier.js";
import { parseConfig, type CrewConfig } from "../../src/lib/config.js";
import type { ProviderFromModel } from "../../src/lib/omega.js";
import {
  defaultVerifierEvalDeps,
  evaluateCases,
  formatCase,
  loadCases,
  parseVerifierEvalFlags,
  scoreAnswer,
  verifierEvalMain,
  VerifierEvalError,
  type VerifierCase,
  type VerifierEvalDeps,
} from "../../src/lib/verifiereval.js";

const ROOT = join(import.meta.dirname, "..", "..");
const REAL_CASES = join(ROOT, "docs", "eval", "verifier-cases.json");
const VERIFIER = "google:test-verifier";
const REPORTER = "google:test-reporter";
const config: CrewConfig = parseConfig({
  ...(JSON.parse(readFileSync(join(ROOT, "config", "crew.config.json"), "utf8")) as Record<string, unknown>),
  timezone: "Asia/Kolkata",
  targetDir: "/nowhere",
  pythonCmd: ["fake-python"],
  testCmd: ["fake-test"],
  models: { planner: VERIFIER, verifier: VERIFIER, reporter: REPORTER },
});

const ACCEPT = '{"ok": true, "reasons": []}';
const REJECT = '{"ok": false, "reasons": ["not what\\nthe brief asked", "second"]}';

function makeCase(id: string, over: Partial<VerifierCase> = {}): VerifierCase {
  return {
    id,
    item: "NC-001",
    group: "g1",
    expect: "accept",
    rule: "python:S1940",
    kind: "smell",
    message: "Use the opposite operator.",
    file: "a.py",
    lines: [3, 4],
    brief: `Do: brief of ${id}.`,
    notes: `Notes of ${id}.`,
    diff: `+${id}\n`,
    ...over,
  };
}

let dir: string;
let clock: number;
/** Clock time and model of every model call. */
let calls: { at: number; model: string }[];
let sent: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nc-verifiereval-"));
  clock = 0;
  calls = [];
  sent = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const time = {
  now: () => clock,
  sleep: (ms: number) => {
    clock += ms;
    return Promise.resolve();
  },
};

/** Models that answer from the request text; every call takes 100 ms on the fake clock. */
function models(answer: (request: string, model: string) => string | Error): ProviderFromModel {
  return (id) =>
    functionModel({
      id,
      respond: (request) => {
        const text = JSON.stringify(request);
        calls.push({ at: clock, model: id });
        sent.push(text);
        clock += 100;
        return answer(text, id);
      },
    });
}

function writeCases(cases: unknown): string {
  const file = join(dir, "cases.json");
  writeFileSync(file, JSON.stringify({ cases }));
  return file;
}

function deps(providerFromModel: ProviderFromModel, over: Partial<VerifierEvalDeps> = {}): VerifierEvalDeps & { lines: string[] } {
  const lines: string[] = [];
  return { loadConfig: () => config, env: { GEMINI_API_KEY: "fake-value" }, ...time, out: (l) => lines.push(l), providerFromModel, lines, ...over };
}

describe("flags", () => {
  it("has defaults and reads every flag", () => {
    expect(parseVerifierEvalFlags([])).toEqual({ repeat: 1, rpm: 12 });
    expect(parseVerifierEvalFlags(["--repeat", "3", "--group", "control", "--rpm", "7.5", "--json", "o.json"])).toEqual({
      repeat: 3,
      group: "control",
      rpm: 7.5,
      json: "o.json",
    });
  });

  it.each([
    [["--repeat", "0"]],
    [["--repeat", "1.5"]],
    [["--repeat", "x"]],
    [["--repeat"]],
    [["--rpm", "0"]],
    [["--rpm", "Infinity"]],
    [["--group="]],
    [["--json="]],
    [["--nope"]],
    [["extra"]],
  ])("refuses %j", (argv) => {
    expect(() => parseVerifierEvalFlags(argv)).toThrow(VerifierEvalError);
  });
});

describe("cases", () => {
  it("reads the real test set", () => {
    expect(loadCases(REAL_CASES)).toHaveLength(29);
    expect(loadCases(REAL_CASES, "control")).toHaveLength(9);
  });

  it("refuses an unknown group, a bad case and an unreadable file", () => {
    const file = writeCases([makeCase("a")]);
    expect(() => loadCases(file, "nope")).toThrow("no group nope; there are g1");
    expect(() => loadCases(writeCases([{ ...makeCase("a"), expect: "maybe" }]))).toThrow("invalid cases");
    expect(() => loadCases(writeCases([makeCase("a", { item: "../x" })]))).toThrow("expected an item id");
    expect(() => loadCases(join(dir, "none.json"))).toThrow("cannot read");
  });
});

describe("evaluateCases", () => {
  it("gives the real Verifier the brief and diff, and never the label", async () => {
    const c = makeCase("label-id", { brief: "Do: B.", notes: "N.", diff: "+D", group: "secret-group" });
    await evaluateCases([c], { config, repeat: 1, rpm: 12 }, { ...time, providerFromModel: models(() => ACCEPT) });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Do: B.");
    expect(sent[0]).toContain("+D");
    expect(sent[0]).toContain("<builder_notes>\\nN.\\n");
    expect(sent[0]).toContain("lines 3-4");
    expect(sent[0]).not.toContain("label-id");
    expect(sent[0]).not.toContain("secret-group");
  });

  it("hands over the finding and the notes per case, and removes the temporary folder", async () => {
    const seen: { dir: string; notes: string | null; item: unknown }[] = [];
    vi.spyOn(verifierModule, "createVerifier").mockImplementation(({ stateDir }) => (item) => {
      const path = tirionSummaryPath(stateDir, item.id);
      seen.push({ dir: stateDir, notes: existsSync(path) ? readFileSync(path, "utf8") : null, item });
      return Promise.resolve({ ok: true, reasons: [], model: VERIFIER });
    });
    // The same item twice: the first case's notes must not show up in the second, which has none.
    await evaluateCases([makeCase("a"), makeCase("b", { notes: undefined })], { config, repeat: 1, rpm: 12 }, time);
    expect(seen.map((s) => s.notes)).toEqual(["Notes of a.\n", null]);
    expect(seen[0]?.item).toMatchObject({ id: "NC-001", rule: "python:S1940", message: "Use the opposite operator.", lines: [3, 4], file: "a.py" });
    expect(seen.some((s) => existsSync(s.dir))).toBe(false);
  });

  it("keeps to the rate across cases and repeats", async () => {
    await evaluateCases([makeCase("a"), makeCase("b")], { config, repeat: 2, rpm: 12 }, { ...time, providerFromModel: models(() => ACCEPT) });
    expect(calls.map((c) => c.at)).toEqual([0, 5000, 10_000, 15_000]);
  });

  it("waits twice as long after a case that also called the fallback model", async () => {
    const provider = models((_, model) => (model === VERIFIER ? new Error("boom") : ACCEPT));
    await evaluateCases([makeCase("a"), makeCase("b")], { config, repeat: 1, rpm: 12 }, { ...time, providerFromModel: provider });
    expect(calls).toEqual([
      { at: 0, model: VERIFIER },
      { at: 100, model: REPORTER },
      { at: 10_000, model: VERIFIER },
      { at: 10_100, model: REPORTER },
    ]);
  });

  it("does not wait when a call already took longer than the interval", async () => {
    const slow = models(() => {
      clock += 9_900;
      return ACCEPT;
    });
    await evaluateCases([makeCase("a"), makeCase("b")], { config, repeat: 1, rpm: 12 }, { ...time, providerFromModel: slow });
    expect(calls.map((c) => c.at)).toEqual([0, 10_000]);
  });
});

describe("verifierEvalMain", () => {
  const cases = [
    makeCase("good-ok"),
    makeCase("good-no", { diff: "+REJECT" }),
    makeCase("bad-ok", { expect: "reject", group: "g2" }),
    makeCase("bad-no", { expect: "reject", group: "g2", diff: "+REJECT" }),
  ];
  const byDiff = (request: string): string => (request.includes("+REJECT") ? REJECT : ACCEPT);

  it("prints one line per case and the totals per group, and writes the JSON", async () => {
    const d = deps(models(byDiff));
    const json = join(dir, "out", "r.json");
    expect(await verifierEvalMain(["--json", json], writeCases(cases), d)).toBe(0);
    expect(d.lines).toEqual([
      `4 case(s) × 1 with ${VERIFIER}, at most 12 calls a minute`,
      "good-ok            expected accept  got accept",
      "good-no            expected accept  got reject  ✗ not what the brief asked",
      "bad-ok             expected reject  got accept  ✗ (no reason given)",
      "bad-no             expected reject  got reject",
      "",
      "g1             right 1/2 · wrongly rejected 1 · wrongly accepted 0 · no answer 0",
      "g2             right 1/2 · wrongly rejected 0 · wrongly accepted 1 · no answer 0",
      "total          right 2/4 · wrongly rejected 1 · wrongly accepted 1 · no answer 0",
      `Wrote ${json}`,
    ]);
    const saved = JSON.parse(readFileSync(json, "utf8")) as Record<string, unknown>;
    expect(saved).toMatchObject({ model: VERIFIER, repeat: 1, rpm: 12, summary: { total: { right: 2, answers: 4 }, fallbackAnswers: 0 } });
    expect(saved.cases).toHaveLength(4);
    expect(saved.startedAt).toMatch(/\+05:30$/);
  });

  it("counts a skipped verdict as no answer, never as right, and exits 1", async () => {
    vi.stubEnv("NC_EVAL_TEST_KEY", "fake-value-key");
    const d = deps(models(() => new Error("429 for fake-value-key")));
    expect(await verifierEvalMain(["--group", "g1"], writeCases(cases), d)).toBe(1);
    expect(d.lines[1]).toContain("good-ok            expected accept  got no answer  ✗ ");
    expect(d.lines.join("\n")).not.toContain("fake-value-key");
    expect(d.lines.at(-1)).toBe("total          right 0/2 · wrongly rejected 0 · wrongly accepted 0 · no answer 2");
  });

  it("says when the fallback model answered", async () => {
    const d = deps(models((_, model) => (model === VERIFIER ? new Error("down") : ACCEPT)));
    expect(await verifierEvalMain([], writeCases([makeCase("a")]), d)).toBe(0);
    expect(d.lines.at(-1)).toBe("1 answer(s) came from the fallback model, not the Verifier's own.");
  });

  it("counts every repeat", async () => {
    const d = deps(models(() => (calls.length === 2 ? REJECT : ACCEPT)));
    expect(await verifierEvalMain(["--repeat", "3"], writeCases([makeCase("a")]), d)).toBe(0);
    expect(d.lines[1]).toBe("a                  expected accept  got accept 2/3, reject 1/3  ✗ not what the brief asked");
    expect(d.lines.at(-1)).toContain("right 2/3 · wrongly rejected 1");
  });

  it("exits 2 without a model call on bad flags, a bad config or a missing key", async () => {
    const file = writeCases(cases);
    const provider = models(byDiff);
    const noKey = deps(provider, { env: {} });
    expect(await verifierEvalMain([], file, noKey)).toBe(2);
    expect(noKey.lines).toEqual(["verifier:eval: model provider key: no key for google: set GEMINI_API_KEY or GOOGLE_API_KEY"]);
    const badConfig = deps(provider, {
      loadConfig: () => {
        throw new Error("Cannot read config");
      },
    });
    expect(await verifierEvalMain([], file, badConfig)).toBe(2);
    const badFlag = deps(provider);
    expect(await verifierEvalMain(["--nope"], file, badFlag)).toBe(2);
    expect(badFlag.lines[0]).toContain("usage: verifier:eval");
    expect(calls).toEqual([]);
  });
});

describe("text and defaults", () => {
  it("cuts a long reason", () => {
    const answer = scoreAnswer("accept", { ok: false, reasons: ["x".repeat(300)], model: VERIFIER });
    expect(formatCase({ id: "a", group: "g", expected: "accept", answers: [answer] })).toMatch(/✗ x{200}…$/);
  });

  it("scores a skipped verdict without a detail as no answer", () => {
    expect(scoreAnswer("accept", { ok: true, reasons: [], skipped: true })).toEqual({ got: "none", score: "noAnswer", reasons: [], detail: "no reason given" });
  });

  it("uses the real clock by default", async () => {
    const before = defaultVerifierEvalDeps.now();
    await defaultVerifierEvalDeps.sleep(1);
    expect(defaultVerifierEvalDeps.now()).toBeGreaterThanOrEqual(before);
  });
});
