import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildFacts,
  discordSummary,
  duration,
  escapeHtml,
  heartbeat,
  hourBarsLine,
  hourlyMetrics,
  inFlightLine,
  inventsNumber,
  latestRunId,
  mergeWords,
  modelInput,
  nightLabel,
  offsetMinutes,
  postDiscord,
  renderHtml,
  renderMarkdown,
  reportMain,
  REPORTER_INSTRUCTIONS,
  reporterCaps,
  templateTodo,
  templateWords,
  writeReport,
  writeReportSafely,
  type FetchLike,
  type ItemFact,
  type ModelWords,
  type ReportOptions,
} from "../../src/agents/reporter.js";
import type { SonarReader } from "../../src/agents/scout.js";
import { parseConfig, type CrewConfig } from "../../src/lib/config.js";
import type { RunResult } from "../../src/lib/exec.js";
import { RunLog } from "../../src/lib/log.js";
import type { ProviderFromModel } from "../../src/lib/omega.js";
import { CrewStateStore, ItemStore } from "../../src/lib/state.js";
import type { CrewState, LogEvent, WorkItem } from "../../src/lib/types.js";

/** The real provider factory, replaced by a scripted model that records the options it was built with. */
const real = vi.hoisted(() => ({ options: [] as unknown[], answer: "" }));
vi.mock("@future-agi/omega-core", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@future-agi/omega-core")>();
  const { functionModel: fm } = await import("@future-agi/omega-core/testing");
  return {
    ...mod,
    createProviderFromModel: (id: string, options: unknown) => {
      real.options.push(options);
      return fm({ id, respond: () => real.answer });
    },
  };
});

const RUN_ID = "2026-12-20-2158";
const FIXTURE = join(import.meta.dirname, "..", "fixtures", "runs", RUN_ID);
const baseConfig = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "config", "crew.config.json"), "utf8")) as Record<string, unknown>;
const HOOK = "https://discord.com/api/webhooks/123/secret-hook-value";

let root: string;
let runDir: string;
let items: WorkItem[];

function config(patch: Record<string, unknown> = {}): CrewConfig {
  return parseConfig({ ...baseConfig, targetDir: "/nowhere", pythonCmd: ["python"], testCmd: ["pytest", "-q"], budgetUsd: 5, minMinutesPerItem: 0, ...patch });
}

function events(): LogEvent[] {
  return readFileSync(join(runDir, "run.log.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as LogEvent);
}

/** A scripted reporter model that counts its calls. */
function model(answer: string | Error) {
  const seen = { calls: 0 };
  const providerFromModel: ProviderFromModel = (id) =>
    functionModel({
      id,
      respond: () => {
        seen.calls++;
        return answer;
      },
    });
  return { seen, providerFromModel };
}

const goodAnswer = (patch: Partial<ModelWords> = {}): string =>
  JSON.stringify({
    changed: [
      { id: "NC-001", text: "Split _format_rows into two small helpers" },
      { id: "NC-002", text: "Dropped an unused variable" },
      { id: "NC-003", text: "One constant for the encoding name" },
      { id: "NC-004", text: "Removed a redundant jump" },
    ],
    todo: [{ id: "NC-005", text: "Decide whether the old rounding was a bug" }],
    notes: { scout: "Found 2 new findings after midnight snacks.", gatekeeper: "Turned away 2 changes, politely.", builder: "Longest fix 68 min (NC-004)." },
    ...patch,
  });

function opts(patch: Partial<ReportOptions> = {}): ReportOptions {
  return { config: config(), items, log: new RunLog(runDir, RUN_ID, "Asia/Kolkata"), env: {}, ...patch };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nc-reporter-"));
  runDir = join(root, "runs", RUN_ID);
  cpSync(FIXTURE, runDir, { recursive: true });
  items = (JSON.parse(readFileSync(join(FIXTURE, "items.json"), "utf8")) as { items: WorkItem[] }).items;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const ids = (list: readonly ItemFact[]): string[] => list.map((f) => f.id);

describe("buildFacts", () => {
  it("computes every number from the fixture run", () => {
    const f = buildFacts(runDir, items, { budgetUsd: 5 });
    expect(f).toMatchObject({
      runId: RUN_ID,
      dryRun: false,
      ended: true,
      start: "2026-12-20T21:58:00+05:30",
      end: "2026-12-21T01:30:00+05:30",
      durationMinutes: 212,
      spentUsd: 1.32,
      budgetUsd: 5,
      quotaWaits: 1,
      quotaWaitMinutes: 32,
      attempted: 7,
      consistent: true,
      openIssues: { first: 214, last: 209 },
      coverage: { first: 58.2, last: 58.9 },
      gate: "OK",
      longestFix: { id: "NC-004", minutes: 68 },
      cheapestFix: { id: "NC-002", usd: 0.05 },
      rejections: 2,
      newFindings: 2,
      omegaNewRuns: 1,
      gateWarnings: 4,
      warnedChecks: ["3.8", "3.9", "Mac"],
      missing: [],
    });
    expect(f.restarts).toEqual([{ stoppedAt: "2026-12-20T23:59:18+05:30", resumedAt: "2026-12-21T00:00:12+05:30", seconds: 54 }]);
    expect(ids(f.merged)).toEqual(["NC-001", "NC-002", "NC-003", "NC-004"]);
    expect(f.merged.map((m) => m.tries)).toEqual([1, 1, 2, 2]);
    expect(f.merged.map((m) => m.fixMinutes)).toEqual([10, 28, 38, 68]);
    expect(ids(f.skipped)).toEqual(["NC-005"]);
    expect(ids(f.needsPerson)).toEqual(["NC-006"]);
    expect(ids(f.open)).toEqual(["NC-007"]);
    expect(f.open[0]?.reason).toBe("Still at REWORK when the run ended (last problem: required check 3.7 failed)");
    expect(ids(f.setAside)).toEqual(["NC-008"]);
    expect(ids(f.upNext)).toEqual(["NC-010", "NC-009", "NC-011"]);
    expect(f.hours).toEqual([
      { hour: "21", merged: 0 },
      { hour: "22", merged: 2 },
      { hour: "23", merged: 1 },
      { hour: "00", merged: 1 },
      { hour: "01", merged: 0 },
    ]);
  });

  it("ignores the Reporter's own events and broken lines, and handles an empty or unfinished run", () => {
    const log = join(runDir, "run.log.jsonl");
    const lines = readFileSync(log, "utf8").trim().split("\n").slice(0, -1);
    writeFileSync(log, [...lines, '{"ts":"2026-12-21T09:00:00+05:30","run":"x","agent":"reporter","event":"report_written","msg":"m"}', '{"cut sh'].join("\n"));
    const f = buildFacts(runDir, items);
    expect(f.ended).toBe(false);
    expect(f.end).toBe("2026-12-21T01:29:00+05:30");
    expect(f.budgetUsd).toBeNull();

    const empty = buildFacts(join(root, "nothing"), [], { timezone: "Asia/Kolkata", now: () => new Date("2026-12-20T16:30:00Z") });
    expect(empty).toMatchObject({ start: "2026-12-20T22:00:00+05:30", attempted: 0, consistent: true, openIssues: null, gate: null, longestFix: null });
    expect(empty.hours).toEqual([{ hour: "22", merged: 0 }]);
  });

  it("names the older item a retry or a leftover continues, and doesn't count a leftover as new", () => {
    const log = join(runDir, "run.log.jsonl");
    const added = '{"ts":"2026-12-21T01:20:00+05:30","run":"x","agent":"scout","event":"item_added","item":"NC-009","msg":"m","data":{"leftoverFrom":"NC-002"}}\n';
    writeFileSync(log, readFileSync(log, "utf8") + added);
    const origins: Record<string, Partial<WorkItem>> = { "NC-001": { retryOf: "NC-000" }, "NC-005": { retryOf: "NC-000" }, "NC-009": { leftoverFrom: "NC-002" } };
    const f = buildFacts(runDir, items.map((i) => ({ ...i, ...origins[i.id] })));
    expect(f.newFindings).toBe(2);
    const md = renderMarkdown(f, templateWords(f));
    expect(md).toContain("| NC-001 (retry of NC-000) |");
    expect(md).toContain("| NC-005 (retry of NC-000) |");
    expect(md).toContain("- NC-009 (left over from NC-002) ·");
  });

  it("marks a dry run and counts the quota wait only up to the run's end", () => {
    const log = join(runDir, "run.log.jsonl");
    const text = readFileSync(log, "utf8").replace('"dryRun":false', '"dryRun":true').replace("2026-12-21T01:12:00+05:30", "2026-12-21T05:00:00+05:30");
    writeFileSync(log, text);
    const f = buildFacts(runDir, items);
    expect(f.dryRun).toBe(true);
    expect(f.quotaWaitMinutes).toBe(50);
    expect(renderMarkdown(f, templateWords(f)).split("\n")[0]).toBe("# Night Crew morning report · night of Dec 20 to 21 (dry run)");
  });
});

describe("the Markdown report", () => {
  it("follows the SPEC 8.3 layout with numbers and hour bars from the fixture", () => {
    const f = buildFacts(runDir, items, { budgetUsd: 5 });
    const md = renderMarkdown(f, templateWords(f));
    const lines = md.split("\n");
    expect(lines[0]).toBe("# Night Crew morning report · night of Dec 20 to 21");
    expect(lines[1]).toBe(
      "Ran 21:58 to 01:30 (3 h 32 min) · 1 restart at 23:59, resumed in 54 s · spent $1.32 of $5.00 (Tirion's estimate, covered by the Claude plan) · waited 32 min for the Claude plan quota",
    );
    expect(md).toContain(
      "## Headline\n4 fixes merged. Open issues 214 → 209. Coverage 58.2% → 58.9%. Gate on main: passed. Of 7 items tried: 2 didn't make it, 1 need a person, 1 still open.",
    );
    expect(md).toContain("## Hour by hour\n21h · 0   22h ██ 2   23h █ 1   00h █ 1   01h · 0");
    expect(md).toContain("| NC-001 | Split _format_rows | [#31](https://github.com/ishan5608/boltons-nightcrew/pull/31) | 1 |");
    expect(md).toContain("Builder: Longest fix 68 min (NC-004). Cheapest fix $0.05.");
    expect(md).toContain("Gatekeeper: Turned away 2 changes. Nothing got past SonarQube.");
    expect(md).toContain("Scout: Found 2 new findings tonight. Open issues 214 → 209.");
    expect(md).toContain("The Scout also set aside 1 new finding for a person: NC-008 (weak hash needs Python 3.9).");
    expect(md).toContain("- NC-010 · python:S2589 · Fix this always-true condition");
    expect(md).not.toContain("Counts don't add up");
    const known = md.split("\n").filter((l) => l.includes("3.8 and 3.9"));
    expect(known).toHaveLength(1);
    expect(md).toContain("Other non-blocking checks that warned: Mac (4 gate warnings in all).");
    expect(md).toContain("Omega started 1 fresh item run after an indeterminate step.");
  });

  it("lists every attempted item exactly once across Merged, Didn't make it and Needs a person", () => {
    const f = buildFacts(runDir, items);
    const md = renderMarkdown(f, templateWords(f));
    const section = (title: string): string => md.split("\n## ").find((s) => s.startsWith(title)) ?? "";
    const rows = (s: string): string[] => s.split("\n").filter((l) => l.startsWith("| NC-")).map((l) => l.split(" | ")[0]?.slice(2) ?? "");
    const all = [...rows(section("Merged")), ...rows(section("Didn't make it")), ...rows(section("Needs a person"))];
    expect(all.sort()).toEqual(["NC-001", "NC-002", "NC-003", "NC-004", "NC-005", "NC-006", "NC-007"]);
    expect(section("Didn't make it")).toMatch(/^Didn't make it \(2\), and why/);
    expect(section("Didn't make it")).toContain("| NC-005 | Tests failed twice: the fix changed rounding output | Run the tests on the branch");
    expect(section("Didn't make it")).toContain(
      "Still in flight when the run ended: NC-007 at REWORK, PR [#35](https://github.com/ishan5608/boltons-nightcrew/pull/35).",
    );
    const html = renderHtml(f, templateWords(f));
    expect(html).toContain('<p>Still in flight when the run ended: NC-007 at REWORK, PR <a href="https://github.com/ishan5608/boltons-nightcrew/pull/35">#35</a>.</p>');
  });

  it("lists in-flight items without a PR, and nothing when no item is in flight", () => {
    const fact: ItemFact = { id: "NC-015", title: "t", kind: "smell", state: "FIXED", tries: 1, costUsd: 0 };
    expect(inFlightLine([fact], () => "never")).toBe("Still in flight when the run ended: NC-015 at FIXED, no PR yet.");
    expect(inFlightLine([], () => "never")).toBeNull();
  });

  it("puts a warning line at the top when the counts don't add up, and still saves", async () => {
    const res = await writeReport(runDir, opts({ items: items.filter((i) => i.id !== "NC-007"), modelAllowed: () => false }));
    const md = readFileSync(res.markdownPath, "utf8");
    expect(md.split("\n")[0]).toBe(
      "> ⚠️ Counts don't add up: merged + skipped + needs a person + still open = 6, but 7 items were attempted. Not in items.json: NC-007.",
    );
    expect(res.facts.consistent).toBe(false);
    expect(readFileSync(res.htmlPath, "utf8")).toContain("Counts don&#39;t add up");
  });

  it("formats durations, nights, offsets, empty sections and bars", () => {
    expect(duration(49)).toBe("49 min");
    expect(duration(469)).toBe("7 h 49 min");
    expect(nightLabel("2026-12-31T22:00:00+05:30", "2027-01-01T05:00:00+05:30")).toBe("night of Dec 31 to Jan 1");
    expect(nightLabel("2026-12-20T01:00:00+05:30", "2026-12-20T05:00:00+05:30")).toBe("night of Dec 20");
    expect(offsetMinutes("2026-12-20T01:00:00Z")).toBe(0);
    expect(offsetMinutes("2026-12-20T01:00:00-04:30")).toBe(-270);
    expect(hourBarsLine([])).toBe("No hours recorded.");
    expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
    const empty = buildFacts(join(root, "none"), []);
    const md = renderMarkdown(empty, templateWords(empty));
    expect(md).toContain("Nothing merged tonight.");
    expect(md).toContain("Everything the crew tried made it.");
    expect(md).toContain("The queue is empty");
    expect(md).toContain("Builder: No fix made it to main tonight.");
    expect(md).toContain("no restarts");
  });

  it("describes several restarts and picks a template action per failure", () => {
    const log = join(runDir, "run.log.jsonl");
    const extra = [
      '{"ts":"2026-12-21T01:29:40+05:30","run":"r","agent":"crew","event":"restart_detected","msg":"m"}',
      '{"ts":"2026-12-21T01:32:00+05:30","run":"r","agent":"crew","event":"resume","msg":"m"}',
    ];
    const lines = readFileSync(log, "utf8").trim().split("\n");
    writeFileSync(log, [...lines.slice(0, -1), ...extra, lines.at(-1)].join("\n"));
    const f = buildFacts(runDir, items);
    expect(f.restarts.map((r) => r.seconds)).toEqual([54, 180]);
    expect(renderMarkdown(f, templateWords(f))).toContain("2 restarts (at 23:59, resumed in 54 s; at 01:29, resumed in 3 min)");
    const fact = (state: ItemFact["state"], reason?: string): ItemFact => ({ id: "X", title: "t", kind: "smell", state, tries: 1, costUsd: 0, ...(reason ? { reason } : {}) });
    expect(templateTodo(fact("SKIPPED", "Verifier rejected the change"))).toMatch(/Verifier's reasons/);
    expect(templateTodo(fact("SKIPPED", "PR #3 was closed without merging"))).toMatch(/closed by mistake/);
    expect(templateTodo(fact("SKIPPED", "SonarQube issues: x"))).toMatch(/SonarQube findings/);
    expect(templateTodo(fact("SKIPPED", "required check 3.7 failed"))).toMatch(/failing check/);
    expect(templateTodo(fact("SKIPPED"))).toMatch(/fix it by hand/);
  });
});

describe("words from the model", () => {
  it("makes exactly one model call per report and uses its text", async () => {
    const { seen, providerFromModel } = model(goodAnswer());
    const tokens: number[] = [];
    const res = await writeReport(runDir, opts({ providerFromModel, onModelCall: (t) => tokens.push(t) }));
    expect(seen.calls).toBe(1);
    expect(tokens).toHaveLength(1);
    expect(res.words.source).toBe("model");
    const md = readFileSync(res.markdownPath, "utf8");
    expect(md).toContain("| NC-001 | Split _format_rows into two small helpers |");
    expect(md).toContain("| NC-005 | Tests failed twice: the fix changed rounding output | Decide whether the old rounding was a bug |");
    expect(md).toContain("Gatekeeper: Turned away 2 changes, politely.");
    // Items the model skipped keep their template text.
    expect(md).toContain("| NC-007 | Still at REWORK");
    const html = readFileSync(res.htmlPath, "utf8");
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain("<style>");
    expect(html).not.toMatch(/<link|<script|src="http/);
    expect(html).toContain('class="tile good"><b>4</b><span>fixes merged</span>');
    expect(html).toContain("Split _format_rows into two small helpers");
    const written = events().at(-1);
    expect(written).toMatchObject({ agent: "reporter", event: "report_written", data: { trigger: "run_end", words: "model", consistent: true } });
  });

  it("uses the Reporter's own provider by default: 240 s idle limit, 2 retries, low reasoning effort", async () => {
    real.options.length = 0;
    real.answer = goodAnswer();
    const res = await writeReport(runDir, opts());
    expect(res.words.source).toBe("model");
    expect(real.options).toEqual([expect.objectContaining({ timeoutMs: 240_000, reasoningEffort: "low", retry: expect.objectContaining({ maxRetries: 2 }) })]);
  });

  it("accepts an id → text object for changed and todo", async () => {
    const answer = JSON.stringify({
      changed: { "NC-002": "Dropped an unused variable" },
      todo: { "NC-005": "Decide whether the old rounding was a bug" },
      notes: { scout: "Hi.", gatekeeper: "Hi.", builder: "Hi." },
    });
    const { providerFromModel } = model(answer);
    const res = await writeReport(runDir, opts({ providerFromModel }));
    expect(res.words.changed.get("NC-002")).toBe("Dropped an unused variable");
    expect(res.words.changed.get("NC-001")).toBe("Split _format_rows");
    expect(res.words.todo.get("NC-005")).toBe("Decide whether the old rounding was a bug");
  });

  it("keeps template text for every merged item when the model sends changed: {}", async () => {
    const answer = JSON.stringify({ changed: {}, todo: [], notes: { scout: "All quiet.", gatekeeper: "Gate held.", builder: "Tools down." } });
    const { providerFromModel } = model(answer);
    const res = await writeReport(runDir, opts({ providerFromModel }));
    expect(res.words.source).toBe("model");
    expect(res.words.notes.scout).toBe("All quiet.");
    expect([...res.words.changed.values()]).toEqual(["Split _format_rows", 'Remove unused local variable "tmp"', 'Define a constant instead of duplicating "utf-8"', "Remove redundant jump in iter_find"]);
  });

  it("asks for one entry per merged and per failed item id", () => {
    expect(REPORTER_INSTRUCTIONS).toMatch(/exactly one \{id, text\} entry for EVERY id listed in answerFor\.changed/);
    expect(REPORTER_INSTRUCTIONS).toMatch(/EVERY id listed in answerFor\.todo/);
    const f = buildFacts(runDir, items);
    const input = JSON.parse(modelInput(f)) as { answerFor: unknown };
    expect(input.answerFor).toEqual({ changed: ["NC-001", "NC-002", "NC-003", "NC-004"], todo: ["NC-005", "NC-007", "NC-006"] });
  });

  it("gives the model only the facts", () => {
    const f = buildFacts(runDir, items);
    const input = JSON.parse(modelInput(f)) as { merged: unknown[]; needsAction: { id: string }[]; crew: Record<string, unknown> };
    expect(input.merged).toHaveLength(4);
    expect(input.needsAction.map((n) => n.id)).toEqual(["NC-005", "NC-007", "NC-006"]);
    expect(input.crew).toMatchObject({ newFindings: 2, rejections: 2, cheapestFixUsd: "$0.05" });
  });

  it("falls back to template text for any text with an invented number", async () => {
    const answer = goodAnswer({
      changed: [{ id: "NC-001", text: "Cut complexity from 23 to 11" }],
      notes: { scout: "Found 99 new issues!", gatekeeper: "All calm at the gate.", builder: "Fixed one in 45 min." },
    });
    const { providerFromModel } = model(answer);
    const res = await writeReport(runDir, opts({ providerFromModel }));
    const md = readFileSync(res.markdownPath, "utf8");
    expect(md).toContain("| NC-001 | Split _format_rows | [#31]");
    expect(md).toContain("Scout: Found 2 new findings tonight.");
    expect(md).toContain("Builder: Longest fix 68 min (NC-004).");
    expect(md).toContain("Gatekeeper: All calm at the gate.");
    expect(res.words.rejected).toBe(3);
    expect(events().at(-1)?.data).toMatchObject({ note: "3 model text(s) replaced by template text" });
  });

  it("checks numbers digit run by digit run, and ignores unknown ids", () => {
    const allowed = new Set(["2", "68"]);
    expect(inventsNumber("2 changes in 68 min", allowed)).toBe(false);
    expect(inventsNumber("2 changes in 6 min", allowed)).toBe(true);
    const f = buildFacts(runDir, items);
    const words = mergeWords(f, { changed: [{ id: "NC-999", text: "ghost" }], todo: [], notes: { scout: " ", gatekeeper: "ok", builder: "ok" } }, allowed);
    expect(words.rejected).toBe(2);
    expect(words.changed.has("NC-999")).toBe(false);
  });

  it("uses template text when the model fails or the call cap is reached", async () => {
    const failing = model(new Error("429 rate limited"));
    const res = await writeReport(runDir, opts({ providerFromModel: failing.providerFromModel }));
    expect(failing.seen.calls).toBe(1);
    expect(res.words.source).toBe("template");
    expect(events().at(-1)?.data?.note).toMatch(/model error/);

    const capped = model(goodAnswer());
    const again = await writeReport(runDir, opts({ providerFromModel: capped.providerFromModel, modelAllowed: () => false }));
    expect(capped.seen.calls).toBe(0);
    expect(again.words.source).toBe("template");
    expect(events().at(-1)?.data?.note).toBe("model call cap reached");
  });

  it("counts reporter calls in crew.json for the same run, else per process", () => {
    const store = new CrewStateStore(join(root, "state", "crew.json"));
    const state: CrewState = { runId: RUN_ID, startedAt: "x", restarts: 0, budgetSpentUsd: 0, consecutiveFailures: 0, nextItemNumber: 1, modelCallsUsed: 3 };
    store.save(state);
    const caps = reporterCaps({ maxReporterCalls: 1, maxModelCallsPerRun: 300 }, store, RUN_ID);
    expect(caps.modelAllowed()).toBe(true);
    caps.onModelCall();
    expect(store.load()).toMatchObject({ reporterCallsUsed: 1, modelCallsUsed: 4 });
    expect(caps.modelAllowed()).toBe(false);
    const other = reporterCaps({ maxReporterCalls: 1, maxModelCallsPerRun: 300 }, store, "2026-12-01-2200");
    expect(other.modelAllowed()).toBe(true);
    other.onModelCall();
    expect(other.modelAllowed()).toBe(false);
    expect(store.load()?.reporterCallsUsed).toBe(1);
  });
});

describe("sharing", () => {
  function recorder(status = 204) {
    const posts: { url: string; body: string }[] = [];
    const fetch: FetchLike = async (url, init) => {
      posts.push({ url, body: init.body });
      return { ok: status < 300, status };
    };
    return { posts, fetch };
  }

  it("posts a short summary to Discord only when the webhook is set, and never logs its URL", async () => {
    const { posts, fetch } = recorder();
    await writeReport(runDir, opts({ fetch, env: { DISCORD_WEBHOOK_URL: HOOK }, modelAllowed: () => false }));
    expect(posts).toHaveLength(1);
    expect(posts[0]?.url).toBe(HOOK);
    const content = (JSON.parse(posts[0]?.body ?? "{}") as { content: string }).content;
    expect(content).toContain("4 fixes merged.");
    expect(content.split("\n").filter((l) => l.startsWith("•"))).toHaveLength(3);
    expect(events().at(-1)?.event).toBe("discord_posted");

    const quiet = recorder();
    await writeReport(runDir, opts({ fetch: quiet.fetch, env: {}, modelAllowed: () => false }));
    expect(quiet.posts).toHaveLength(0);
    expect(readFileSync(join(runDir, "run.log.jsonl"), "utf8")).not.toContain("secret-hook-value");
  });

  it("logs a failed Discord post without the URL", async () => {
    const log = new RunLog(runDir, RUN_ID, "Asia/Kolkata");
    const env = { DISCORD_WEBHOOK_URL: HOOK };
    expect(await postDiscord("hi", env, recorder(500).fetch, log)).toBe(false);
    const throwing: FetchLike = async () => Promise.reject(new Error(`connect failed for ${HOOK}`));
    expect(await postDiscord("hi", env, throwing, log)).toBe(false);
    const text = readFileSync(join(runDir, "run.log.jsonl"), "utf8");
    expect(text).not.toContain("secret-hook-value");
    expect(events().slice(-2).map((e) => e.msg)).toEqual(["Discord webhook answered HTTP 500.", "Discord post failed: connect failed for ***"]);
  });

  it("keeps the Discord summary short", () => {
    const f = buildFacts(runDir, items);
    const words = templateWords(f);
    for (const m of f.merged) words.changed.set(m.id, "x".repeat(900));
    expect(discordSummary(f, words).length).toBeLessThanOrEqual(1900);
  });

  it("posts the report as an issue in the target repo when report.postIssue is set", async () => {
    const calls: string[][] = [];
    const runner = async (cmd: string[]): Promise<RunResult> => {
      calls.push(cmd);
      return { code: 0, stdout: "https://github.com/ishan5608/boltons-nightcrew/issues/9\n", stderr: "", timedOut: false, durationMs: 1 };
    };
    const cfg = config({ report: { postIssue: true } });
    const res = await writeReport(runDir, opts({ config: cfg, runner, modelAllowed: () => false }));
    expect(calls).toEqual([
      ["gh", "issue", "create", "--title", "Night Crew morning report · night of Dec 20 to 21", "--body-file", res.markdownPath, "--repo", "ishan5608/boltons-nightcrew"],
    ]);
    expect(events().at(-1)).toMatchObject({ event: "report_posted", data: { url: "https://github.com/ishan5608/boltons-nightcrew/issues/9" } });

    const failing = async (): Promise<RunResult> => ({ code: 1, stdout: "", stderr: "no auth", timedOut: false, durationMs: 1 });
    await writeReport(runDir, opts({ config: cfg, runner: failing, modelAllowed: () => false }));
    expect(events().at(-1)?.event).toBe("report_post_failed");
  });
});

describe("the crash handler path", () => {
  it("never throws, even when the report can't be written or logged", async () => {
    const blocked = join(root, "a-file");
    writeFileSync(blocked, "not a folder");
    const log = { event: (): never => {
      throw new Error("log is gone");
    } };
    await expect(writeReportSafely(join(blocked, "run"), opts({ log, modelAllowed: () => false }))).resolves.toBeNull();
    const ok = await writeReportSafely(runDir, opts({ trigger: "crash", modelAllowed: () => false }));
    expect(ok?.markdownPath).toBe(join(runDir, "MORNING_REPORT.md"));
    expect(events().at(-1)?.data?.trigger).toBe("crash");
  });
});

describe("heartbeat and hourly metrics", () => {
  const NOW = new Date("2026-12-20T20:00:00Z"); // 01:30 in Asia/Kolkata

  it("writes a heartbeat as the reporter role", () => {
    const crew = new CrewStateStore(join(root, "state", "crew.json"));
    crew.save({ runId: RUN_ID, startedAt: "x", restarts: 0, budgetSpentUsd: 0, consecutiveFailures: 0, nextItemNumber: 1, currentItemId: "NC-007" });
    const store = new ItemStore(join(root, "state", "items.json"));
    for (const i of items) store.upsert(i);
    const log = new RunLog(runDir, RUN_ID, "Asia/Kolkata", { now: () => NOW });
    heartbeat({ config: config(), now: () => NOW, crew, items: store, log });
    expect(events().at(-1)).toMatchObject({ agent: "reporter", event: "heartbeat", item: "NC-007", data: { state: "REWORK" }, msg: "Working on NC-007 at REWORK." });
    expect(crew.load()?.lastHeartbeat).toBe("2026-12-21T01:30:00+05:30");
  });

  function sonar(fail = false): SonarReader & { calls: number } {
    const s = {
      calls: 0,
      searchIssues: async () => {
        s.calls++;
        if (fail) throw new Error("sonar down");
        return [];
      },
      searchHotspots: async () => [],
      fileCoverage: async () => [],
      projectMeasures: async () => ({ bugs: 0, vulnerabilities: 0, codeSmells: 0, hotspots: 0, coverage: 60 }),
      qualityGate: async () => "OK" as const,
    };
    return s;
  }

  function scanOpts(s: SonarReader, now: Date) {
    const store = new ItemStore(join(root, "state", "items.json"));
    const crew = new CrewStateStore(join(root, "state", "crew.json"));
    const log = new RunLog(runDir, RUN_ID, "Asia/Kolkata", { now: () => now });
    return { config: config(), sonar: s, items: store, crew, log, runDir, now: () => now };
  }

  it("takes a snapshot through the Scout only when the last one is an hour old", async () => {
    const fresh = sonar();
    expect(await hourlyMetrics(scanOpts(fresh, NOW))).toBeNull();
    expect(fresh.calls).toBe(0);
    const later = new Date("2026-12-20T21:00:00Z"); // 02:30, an hour after the 01:29 snapshot
    const snap = await hourlyMetrics(scanOpts(fresh, later));
    expect(snap).toMatchObject({ ts: "2026-12-21T02:30:00+05:30", openIssues: 0, coverage: 60, qualityGate: "OK" });
    expect(fresh.calls).toBe(1);
    expect(readFileSync(join(runDir, "metrics.jsonl"), "utf8").trim().split("\n")).toHaveLength(4);
  });

  it("logs a failed snapshot and goes on", async () => {
    rmSync(join(runDir, "metrics.jsonl"));
    expect(await hourlyMetrics(scanOpts(sonar(true), NOW))).toBeNull();
    expect(events().at(-1)).toMatchObject({ agent: "reporter", event: "error", msg: "Hourly metrics failed: sonar down" });
  });
});

describe("npm run report", () => {
  function setUp(): void {
    mkdirSync(join(root, "state"), { recursive: true });
    cpSync(join(FIXTURE, "items.json"), join(root, "state", "items.json"));
    cpSync(FIXTURE, join(root, "runs", "2026-12-19-2200"), { recursive: true });
  }

  it("rewrites the latest run's report when no id is given", async () => {
    setUp();
    const lines: string[] = [];
    const { seen, providerFromModel } = model(goodAnswer());
    const code = await reportMain([], { root, loadConfig: () => config(), out: (l) => lines.push(l), providerFromModel, env: {} });
    expect(code).toBe(0);
    expect(seen.calls).toBe(1);
    expect(lines).toEqual([`Wrote ${join(runDir, "MORNING_REPORT.md")} and ${join(runDir, "MORNING_REPORT.html")} (model text).`]);
    expect(existsSync(join(root, "runs", "2026-12-19-2200", "MORNING_REPORT.md"))).toBe(false);
    expect(events().at(-1)?.data?.trigger).toBe("npm run report");
  });

  it("reports a given run, warns about counts, and refuses an unknown one", async () => {
    setUp();
    const lines: string[] = [];
    const base = { root, loadConfig: () => config({ maxReporterCalls: 0 }), out: (l: string) => lines.push(l), env: {} };
    writeFileSync(join(root, "state", "items.json"), JSON.stringify({ items: items.slice(0, 3) }));
    expect(await reportMain(["2026-12-19-2200"], base)).toBe(0);
    expect(lines.at(-1)).toMatch(/counts don't add up/);
    expect(await reportMain(["2026-01-01-0000"], base)).toBe(1);
    expect(lines.at(-1)).toBe("No run log for 2026-01-01-0000 in runs/.");
  });

  it("says so when there are no runs", async () => {
    const lines: string[] = [];
    const empty = mkdtempSync(join(tmpdir(), "nc-empty-"));
    try {
      expect(await reportMain([], { root: empty, loadConfig: () => config(), out: (l) => lines.push(l) })).toBe(1);
      expect(lines).toEqual(["No runs in runs/ yet."]);
      expect(latestRunId(join(empty, "runs"))).toBeUndefined();
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

