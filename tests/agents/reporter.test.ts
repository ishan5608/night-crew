import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelProviderHttpError } from "@future-agi/omega-core";
import { functionModel } from "@future-agi/omega-core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NO_CHANGE, tirionSummaryPath } from "../../src/agents/builder.js";
import { disagreement, GATE_FAILED, TIMEOUT_REASON } from "../../src/agents/gatekeeper.js";
import {
  adviceFor,
  API_INTRO,
  buildFacts,
  checkPublicApi,
  crewNotes,
  DISAGREE_INTRO,
  discordSummary,
  duration,
  escapeHtml,
  gateFailureText,
  greeting,
  headline,
  heartbeat,
  hourBarsLine,
  hourlyMetrics,
  inventsNumber,
  latestRunId,
  mergeWords,
  modelInput,
  modelsLine,
  money,
  nightLabel,
  noteFacts,
  offsetMinutes,
  postDiscord,
  quote,
  renderHtml,
  renderMarkdown,
  reportMain,
  REPORTER_INSTRUCTIONS,
  reporterCaps,
  ruleCounts,
  runLine,
  SAID_NO_INTRO,
  templateSentence,
  templateWords,
  writeReport,
  writeReportSafely,
  type Facts,
  type FetchLike,
  type GateHistory,
  type ItemFact,
  type ModelWords,
  type ReportOptions,
} from "../../src/agents/reporter.js";
import { ALREADY_FIXED, STALE_CLOSED, type SonarReader } from "../../src/agents/scout.js";
import { parseConfig, type CrewConfig } from "../../src/lib/config.js";
import type { RunOptions, RunResult } from "../../src/lib/exec.js";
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
  return parseConfig({ ...baseConfig, targetDir: "/nowhere", pythonCmd: ["python"], testCmd: ["pytest", "-q"], budgetUsd: 5, minMinutesPerItem: 0, reportBaseUrl: "", ...patch });
}

function events(): LogEvent[] {
  return readFileSync(join(runDir, "run.log.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as LogEvent);
}

/** Add events to the fixture's log, before its `run_end`. */
function addEvents(...added: Partial<LogEvent>[]): void {
  const log = join(runDir, "run.log.jsonl");
  const all = readFileSync(log, "utf8").trim().split("\n");
  const lines = added.map((e) => JSON.stringify({ ts: "2026-12-21T01:29:30+05:30", run: RUN_ID, agent: "scout", msg: "m", ...e }));
  writeFileSync(log, `${[...all.slice(0, -1), ...lines, all.at(-1)].join("\n")}\n`);
}

const patched = (id: string, patch: Partial<WorkItem>): WorkItem[] => items.map((i) => (i.id === id ? { ...i, ...patch } : i));

/** The report's `## <title>` section. */
const sectionOf = (md: string, title: string): string => md.split("\n## ").find((s) => s.startsWith(title)) ?? "";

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

  it.each([
    ["00:40:29", 0, null],
    ["00:41:00", 1, "waited 1 min for the Claude plan quota"],
    ["01:05:00", 25, "waited 25 min for the Claude plan quota"],
  ])("names a quota wait until %s (%i min) only when it doesn't round to 0", (resumeAt, minutes, text) => {
    const log = join(runDir, "run.log.jsonl");
    writeFileSync(log, readFileSync(log, "utf8").replace("2026-12-21T01:12:00+05:30", `2026-12-21T${resumeAt}+05:30`));
    const f = buildFacts(runDir, items);
    expect(f).toMatchObject({ quotaWaits: 1, quotaWaitMinutes: minutes });
    expect(runLine(f).split(" · ").find((p) => p.includes("quota")) ?? null).toBe(text);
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
      [
        "## Headline",
        "Good morning. While you slept, the crew merged 4 fixes and took SonarQube from 214 open issues to 209. The gate on main is green.",
        "",
        "**Your turn:** 1 item needs a person, 1 item didn't make it, and 1 item is still in flight. Start with the first table.",
        "",
        "Of the merged fixes: 1 confirmed closed by SonarQube, 3 not verified yet. Coverage 58.2% → 58.9%. 7 items tried.",
        "",
        "## Crew notes",
      ].join("\n"),
    );
    expect(md).toContain("## Hour by hour\n21h · 0   22h ██ 2   23h █ 1   00h █ 1   01h · 0");
    expect(md).toContain("| NC-001 | Split _format_rows | [#31](https://github.com/ishan5608/boltons-nightcrew/pull/31) | 1 |");
    expect(sectionOf(md, "Crew notes").trim().split("\n\n")).toEqual([
      "Crew notes\nScout: 214 open issues at bedtime, 209 at breakfast. 2 new ones crept in, so I wrote them down.",
      "Gatekeeper: 2 changes came without the right papers: 2 stopped by SonarQube or a failed check.",
      "Builder: 2 merges between 22:00 and 23:00. That was my best hour. The cheapest fix cost $0.05, the slowest took 1 h 8 min (NC-004). 2 needed a second try.",
    ]);
    expect(md).toContain("The Scout also set aside 1 new finding for a person: NC-008 (weak hash needs Python 3.9).");
    expect(md).toContain("- NC-010 · python:S2589 · Fix this always-true condition");
    expect(md).not.toContain("Counts don't add up");
    const known = md.split("\n").filter((l) => l.includes("3.8 and 3.9"));
    expect(known).toHaveLength(1);
    expect(md).toContain("Other non-blocking checks that warned: Mac (4 gate warnings in all).");
    expect(md).toContain("Omega started 1 fresh item run after an indeterminate step.");
  });

  it("lists every attempted item exactly once across Merged, Didn't make it, Still in flight and Needs a person", () => {
    const f = buildFacts(runDir, items);
    const md = renderMarkdown(f, templateWords(f));
    const section = (title: string): string => sectionOf(md, title);
    const rows = (s: string): string[] => s.split("\n").filter((l) => l.startsWith("| NC-")).map((l) => l.split(" | ")[0]?.slice(2) ?? "");
    const all = [...rows(section("Merged")), ...rows(section("Didn't make it")), ...rows(section("Still in flight")), ...rows(section("Needs a person"))];
    expect(all.sort()).toEqual(["NC-001", "NC-002", "NC-003", "NC-004", "NC-005", "NC-006", "NC-007"]);
    expect(section("Didn't make it")).toMatch(/^Didn't make it \(1\), and why/);
    expect(section("Didn't make it")).toContain("| NC-005 | Tests failed twice: the fix changed rounding output | Decide whether the old behaviour");
    expect(section("Still in flight")).toMatch(/^Still in flight \(1\)/);
    expect(section("Still in flight")).toContain(
      "| [#35](https://github.com/ishan5608/boltons-nightcrew/pull/35) | Nothing yet: the next run picks it up where it stopped. |",
    );
    const html = renderHtml(f, templateWords(f));
    expect(html).toContain('<td><a href="https://github.com/ishan5608/boltons-nightcrew/pull/35">#35</a></td>');
    expect(html).toContain("<b>1</b><span>still in flight</span>");
  });

  it("counts an item that only waits to merge as in flight, and leaves the section out when nothing is", () => {
    const waiting = buildFacts(runDir, patched("NC-007", { state: "GATE_PASSED" }));
    const md = renderMarkdown(waiting, templateWords(waiting));
    expect(headline(waiting)).toContain("Your turn: 1 item needs a person, 1 item didn't make it, and 1 item is still in flight.");
    expect(sectionOf(md, "Still in flight")).toContain("PR [#35](https://github.com/ishan5608/boltons-nightcrew/pull/35) passed the gate; the next run resumes it.");
    const done = buildFacts(runDir, patched("NC-007", { state: "MERGED" }));
    expect(renderMarkdown(done, templateWords(done))).not.toContain("## Still in flight");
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
    expect(md).toContain("Builder: Nothing merged tonight. I don't want to talk about it.");
    expect(md).toContain("no restarts");
  });

  it("describes several restarts", () => {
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
  });
});

describe("what a person should do", () => {
  const fact = (patch: Partial<ItemFact>): ItemFact => ({ id: "NC-020", title: "t", kind: "smell", state: "SKIPPED", tries: 1, costUsd: 0, ...patch });
  const AGAIN = "`npm run requeue -- NC-020`";

  it.each([
    [ALREADY_FIXED, "Already fixed on main; nothing to do."],
    [STALE_CLOSED, "Already fixed on main; nothing to do."],
    [NO_CHANGE, `Tirion found nothing to change, so it may already be fixed on main. If SonarQube still reports it, try again: ${AGAIN}`],
    ["changed 184 lines, more than maxChangedLines 150", `Split into two PRs or raise \`maxChangedLines\`, then try again: ${AGAIN}`],
    [`failed checks: Sonar; ${GATE_FAILED}: new_coverage 73.3 < 80; SonarQube issues: x`, `See PR #9. Fix it by hand, or try again: ${AGAIN}`],
    ["failed checks: 3.7, Linux", `See PR #9. Fix it by hand, or try again: ${AGAIN}`],
    ["required check 3.7 failed", `See PR #9. Fix it by hand, or try again: ${AGAIN}`],
    [TIMEOUT_REASON, `The checks didn't finish in time. Try again: ${AGAIN}`],
    ["PR #9 was closed without merging", `Nothing, unless the PR was closed by mistake. Then try again: ${AGAIN}`],
    ["tests failed (exit 1): boom", `Decide whether the old behaviour or the test is right, then fix it by hand or try again: ${AGAIN}`],
    ["Tirion run cut by a restart (attempt 2)", `Tirion's run didn't finish. Try again: ${AGAIN}`],
    ["deleted test files: tests/a.py", `Look at the finding and fix it by hand, or add the rule to \`skipRules\`. For a new try: ${AGAIN}`],
  ])("maps the skip reason %j to its advice", (reason, advice) => {
    expect(adviceFor(fact({ reason, prNumber: 9 }))).toBe(advice);
  });

  it("has text for an item without a reason or a PR, and for the other states", () => {
    expect(adviceFor(fact({}))).toMatch(/^Look at the finding/);
    expect(adviceFor(fact({ state: "GATE_PASSED" }))).toBe("It passed the gate; the next run resumes it.");
    expect(adviceFor(fact({ state: "NEEDS_PERSON" }))).toMatch(/never marks it safe/);
    expect(adviceFor(fact({ prNumber: 9, dispute: { verifier: "v", tirion: "" } }))).toBe(
      "Tirion left no note. Compare its change with the Verifier's reason in PR #9 and decide.",
    );
    expect(adviceFor(fact({ dispute: { verifier: "v", tirion: "N." } }))).toBe("Tirion's note: \"N.\" Compare it with the Verifier's reason and decide.");
    expect(adviceFor(fact({ reason: "failed checks: 3.7" }))).toBe(`Fix it by hand, or try again: ${AGAIN}`);
  });

  describe("when the Verifier ended the item", () => {
    const VERDICT = "The diff uses <is False> instead of !=.";
    const PR = { prNumber: 102, prUrl: "https://github.com/o/r/pull/102" };
    const LINK = "[#102](https://github.com/o/r/pull/102)";
    const reject = (msg = VERDICT): void =>
      addEvents(
        { agent: "gatekeeper", event: "verifier_reject", item: "NC-005", msg: `Verifier rejected the change: ${msg}` },
        { agent: "gatekeeper", event: "gate_fail", item: "NC-005", msg: `Gate failed: ${msg}` },
      );

    it("quotes the start of Tirion's note and links the PR, whatever the model says", async () => {
      reject();
      const stateDir = join(root, "state");
      mkdirSync(join(stateDir, "briefs"), { recursive: true });
      writeFileSync(tirionSummaryPath(stateDir, "NC-005"), `Not self != other:\n\nit calls itself.${"x".repeat(300)}`);
      const { providerFromModel } = model(JSON.stringify({ ...(JSON.parse(goodAnswer()) as object), todo: [{ id: "NC-005", text: "Use the brief's line" }] }));
      const res = await writeReport(runDir, opts({ items: patched("NC-005", { ...PR, skipReason: VERDICT }), stateDir, providerFromModel }));
      expect(res.words.source).toBe("model");
      const md = readFileSync(res.markdownPath, "utf8");
      const quoted = "Not self != other: it calls…";
      expect(md).toContain(`| NC-005 | ${VERDICT} | ${quoted} | ${LINK} |`);
      expect(md).toContain("give the crew another try: `npm run requeue -- NC-005`");
      expect(md).not.toContain("Use the brief's line");
      const html = readFileSync(res.htmlPath, "utf8");
      expect(html).toContain("The diff uses &lt;is False&gt; instead");
      expect(html).toContain('<td><a href="https://github.com/o/r/pull/102">#102</a></td></tr>');
    });

    it("also when Tirion then stood by its change, with the note the log kept", () => {
      reject();
      addEvents({ agent: "builder", event: "skipped", item: "NC-005", data: { finalText: "The rejection was mistaken." } });
      const f = buildFacts(runDir, patched("NC-005", { ...PR, skipReason: NO_CHANGE }));
      const row = sectionOf(renderMarkdown(f, templateWords(f)), "Didn't make it");
      expect(row).toContain(`| NC-005 | ${VERDICT} | The rejection was mistaken. It then stood by its change. | ${LINK} |`);
    });

    it("but not when an earlier verdict was followed by another failure", () => {
      reject();
      const gate = `${GATE_FAILED}: new_coverage 73.3 < 80`;
      expect(buildFacts(runDir, patched("NC-005", { skipReason: gate })).skipped[0]?.dispute).toBeUndefined();
      addEvents({ agent: "gatekeeper", event: "gate_fail", item: "NC-005", msg: `Gate failed: ${gate}` });
      expect(buildFacts(runDir, patched("NC-005", { skipReason: NO_CHANGE })).skipped[0]?.dispute).toBeUndefined();
    });
  });

  it("shows both sides and the PR of an item a person decides, apart from the hotspots", () => {
    const verdict = `Adds a loop. V${"v".repeat(300)}`;
    const person = (notes: string): WorkItem[] =>
      patched("NC-005", {
        state: "NEEDS_PERSON",
        personDecides: true,
        lastFailure: verdict,
        needsPersonReason: disagreement(verdict, notes),
        prNumber: 40,
        prUrl: "https://github.com/o/r/pull/40",
      });
    const f = buildFacts(runDir, person(`The loop is needed. T${"t".repeat(270)}`));
    const needs = sectionOf(renderMarkdown(f, templateWords(f)), "Needs a person");
    expect(needs).toMatch(/^Needs a person \(2\)\nSecurity hotspots/);
    expect(needs).toContain("Tirion and the Verifier disagree here.");
    expect(needs).toContain(
      `| NC-005 | Adds a loop. | The loop is needed. | [#40](https://github.com/o/r/pull/40) | Compare both sides in PR [#40](https://github.com/o/r/pull/40).`,
    );
    const html = renderHtml(f, templateWords(f));
    expect(html).toContain("<th>The Verifier says</th><th>Tirion says</th><th>PR</th>");
    expect(html).toContain('<code class="cmd">npm run requeue -- <span class="id">NC-005</span></code>');

    const silent = buildFacts(runDir, person(""));
    expect(renderMarkdown(silent, templateWords(silent))).toContain("| (no note) |");
    // Without any hotspot, their wording isn't there either.
    const only = buildFacts(runDir, person("n").map((i) => (i.id === "NC-006" ? { ...i, state: "SKIPPED" as const } : i)));
    expect(renderMarkdown(only, templateWords(only))).not.toContain("Security hotspots");
  });
});

describe("quotes", () => {
  it("keeps whole sentences up to 200 characters, without Markdown markers", () => {
    const note =
      "I fixed the inverted check in `OrderedMultiDict.__ne__` in `boltons/dictutils.py`, but not with the exact line the brief asked for. That line would make the method call itself forever.\n\n**Why not `self != other`:** this class defines its own `__ne__`.";
    const text =
      "I fixed the inverted check in OrderedMultiDict.__ne__ in boltons/dictutils.py, but not with the exact line the brief asked for. That line would make the method call itself forever.";
    expect(quote(note)).toBe(text);
    // In Markdown the underscores are escaped, or `__ne__` would show as a bold "ne".
    const fact: ItemFact = { id: "NC-018", title: "t", kind: "smell", state: "SKIPPED", tries: 1, costUsd: 0, dispute: { verifier: "v", tirion: note } };
    expect(adviceFor(fact)).toContain(`"${text.replace("__ne__", "\\_\\_ne\\_\\_")}"`);
  });

  it.each([
    ["It calls `f(**kwargs)` now.", "It calls f(**kwargs) now."],
    ["It calls f(**kwargs) and g(**kw) now.", "It calls f(**kwargs) and g(**kw) now."],
    ["**Bold `f(**kw)` text** and 2**3.", "Bold f(**kw) text and 2**3."],
    ["Uses *** here, **not** there.", "Uses *** here, not there."],
    ["A **lone marker.", "A **lone marker."],
  ])("removes the stars around bold text only: %j", (text, plain) => {
    expect(quote(text)).toBe(plain);
    expect(noteFacts(text).tirionDid).toBe(plain);
  });

  it("returns a short text whole, and cuts a long first sentence at a word", () => {
    expect(quote("No full stop, **bold** and `code`")).toBe("No full stop, bold and code");
    const cut = quote(`${"word ".repeat(60)}end.`);
    expect(cut).toBe(`${"word ".repeat(40).trim()}…`);
    expect(quote("x".repeat(300))).toBe(`${"x".repeat(200)}…`);
  });

  it("doesn't end a sentence at an abbreviation or a file name, but does after a closing quote", () => {
    expect(quote(`He said "stop." ${"It goes on, e.g. here in a.py ".repeat(10)}`)).toBe('He said "stop."');
    expect(quote(`Ends (here). Then e.g. ${"more ".repeat(60)}`)).toBe("Ends (here).");
  });
});

describe("gate failures in plain words", () => {
  const F117 = 'python:S117 at boltons/urlutils.py:1229: Rename this; it is "F".';

  it.each([
    [`failed checks: SonarCloud Code Analysis; ${GATE_FAILED}: new_coverage 73.3 < 80`, "SonarQube said no: tests cover 73.3% of the new code, the gate needs 80%."],
    [
      `failed checks: SonarCloud Code Analysis; ${GATE_FAILED}: new_duplicated_lines_density 6.5 > 3; SonarQube issues: ${F117} | ${F117} | ${F117}`,
      "SonarQube said no: 6.5% of the new code is duplicated, the gate allows 3%, and it has 3 new issues.",
    ],
    [`${GATE_FAILED}: new_reliability_rating 3 > 1; SonarQube issues: ${F117}`, "SonarQube said no: new_reliability_rating 3 > 1, and it has 1 new issue."],
    [
      `${GATE_FAILED}: new_coverage 10 < 80, new_duplicated_lines_density 5 > 3, new_coverage ? < 80`,
      "SonarQube said no: tests cover 10% of the new code, the gate needs 80%; 5% of the new code is duplicated, the gate allows 3%; new_coverage ? < 80.",
    ],
    [`${GATE_FAILED}; SonarQube issues: ${F117} | python:S1…`, "SonarQube said no: it has at least 2 new issues."],
    [`failed checks: 3.7, SonarCloud Code Analysis, Linux; ${GATE_FAILED}`, "SonarQube said no. Other failed checks: 3.7, Linux."],
    ["failed checks: 3.7", null],
  ])("reads %j", (reason, text) => {
    expect(gateFailureText(reason)).toBe(text);
  });

  it("stands in the table, once", () => {
    const f = buildFacts(runDir, patched("NC-005", { skipReason: `${GATE_FAILED}: new_coverage 73.3 < 80`, prNumber: 104 }));
    expect(renderMarkdown(f, templateWords(f))).toContain(
      "| NC-005 | SonarQube said no: tests cover 73.3% of the new code, the gate needs 80%. | See PR #104. Fix it by hand, or try again: `npm run requeue -- NC-005` |",
    );
  });
});

describe("the order of the report", () => {
  const titles = (md: string): string[] => md.split("\n").filter((l) => l.startsWith("## ")).map((l) => l.slice(3));
  const htmlTitles = (html: string): string[] => [...html.matchAll(/<h2>([^<]*)<\/h2>/g)].map((m) => (m[1] ?? "").replace("&#39;", "'"));

  it("puts what a person needs before the merged items, in Markdown and HTML alike", () => {
    const f = buildFacts(runDir, items);
    const order = ["Crew notes", "Hour by hour", "Needs a person (1)", "Didn't make it (1), and why", "Still in flight (1)", "What it fixed, by rule", "Merged (4)", "Up next tonight", "Small print"];
    const md = renderMarkdown(f, templateWords(f));
    expect(titles(md)).toEqual(["Headline", ...order]);
    expect(sectionOf(md, "Crew notes")).not.toContain("Known:");
    expect(sectionOf(md, "Small print")).toMatch(/^Small print\nKnown: checks 3\.8 and 3\.9 .*\n\nOther non-blocking checks/);
    const html = renderHtml(f, templateWords(f));
    expect(htmlTitles(html)).toEqual(order);
    expect(html).toContain("The Scout also set aside 1 new finding for a person");
  });

  it("leaves out the sections nobody needs, but not what the Scout set aside", () => {
    const done = items.map((i) => (i.id === "NC-006" || i.id === "NC-007" ? { ...i, state: "MERGED" as const } : i));
    const aside = buildFacts(runDir, done);
    expect(sectionOf(renderMarkdown(aside, templateWords(aside)), "Needs a person")).toBe("Needs a person\nThe Scout set aside 1 new finding for a person: NC-008 (weak hash needs Python 3.9).\n");
    const f = { ...aside, setAside: [], warnedChecks: [], omegaNewRuns: 0 };
    const order = ["Crew notes", "Hour by hour", "Didn't make it (1), and why", "What it fixed, by rule", "Merged (6)", "Up next tonight"];
    expect(titles(renderMarkdown(f, templateWords(f)))).toEqual(["Headline", ...order]);
    expect(htmlTitles(renderHtml(f, templateWords(f)))).toEqual(order);
  });
});

describe("what it fixed, by rule", () => {
  const fact = (id: string, rule: string | undefined, state: ItemFact["state"]): ItemFact => ({
    id,
    title: "t",
    kind: rule === undefined ? "coverage" : "smell",
    ...(rule === undefined ? {} : { rule }),
    state,
    tries: 1,
    costUsd: 0,
  });
  const merged = (rule: string | undefined, n: number): ItemFact[] => Array.from({ length: n }, (_, i) => fact(`NC-${rule ?? "cov"}-${i}`, rule, "MERGED"));
  const skipped = (rule: string | undefined, n: number): ItemFact[] => Array.from({ length: n }, (_, i) => fact(`NC-${rule ?? "cov"}-s${i}`, rule, "SKIPPED"));
  /** Ten rules and coverage: S3626 merged most, S1481 and S1192 tie, S9 has only a failure. */
  const several = (): Facts => {
    const base = buildFacts(runDir, items);
    const many = ["python:S100", "python:S101", "python:S102", "python:S103", "python:S104", "python:S105"].flatMap((r) => merged(r, 1));
    return {
      ...base,
      attempted: 40,
      merged: [...merged("python:S3626", 20), ...merged("python:S1481", 3), ...merged("python:S1192", 3), ...merged(undefined, 5), ...many],
      skipped: [...skipped("python:S3626", 1), ...skipped(undefined, 2), ...skipped("python:S9", 1)],
      open: [],
      needsPerson: [],
    };
  };

  it("counts merged and failed items per rule, coverage included, most merged first, then by rule", () => {
    expect(ruleCounts(several())).toEqual([
      { rule: "python:S3626", merged: 20, skipped: 1 },
      { rule: "coverage", merged: 5, skipped: 2 },
      { rule: "python:S1192", merged: 3, skipped: 0 },
      { rule: "python:S1481", merged: 3, skipped: 0 },
      { rule: "python:S100", merged: 1, skipped: 0 },
      { rule: "python:S101", merged: 1, skipped: 0 },
      { rule: "python:S102", merged: 1, skipped: 0 },
      { rule: "python:S103", merged: 1, skipped: 0 },
      { rule: "python:S104", merged: 1, skipped: 0 },
      { rule: "python:S105", merged: 1, skipped: 0 },
      { rule: "python:S9", merged: 0, skipped: 1 },
    ]);
  });

  it("shows at most 8 rows right before Merged, then how many rules are left, in Markdown and HTML", () => {
    const f = several();
    const md = renderMarkdown(f, templateWords(f));
    expect(sectionOf(md, "What it fixed, by rule")).toBe(
      [
        "What it fixed, by rule",
        "| Rule | Merged | Didn't make it |",
        "| --- | --- | --- |",
        "| python:S3626 | 20 | 1 |",
        "| coverage | 5 | 2 |",
        "| python:S1192 | 3 | 0 |",
        "| python:S1481 | 3 | 0 |",
        "| python:S100 | 1 | 0 |",
        "| python:S101 | 1 | 0 |",
        "| python:S102 | 1 | 0 |",
        "| python:S103 | 1 | 0 |",
        "",
        "and 3 more rules",
        "",
      ].join("\n"),
    );
    expect(md.indexOf("## What it fixed, by rule")).toBeLessThan(md.indexOf("## Merged ("));
    expect(md.indexOf("## Didn't make it")).toBeLessThan(md.indexOf("## What it fixed, by rule"));
    const html = renderHtml(f, templateWords(f));
    expect(html).toContain(
      "<h2>What it fixed, by rule</h2><table><thead><tr><th>Rule</th><th>Merged</th><th>Didn&#39;t make it</th></tr></thead><tbody><tr><td>python:S3626</td><td>20</td><td>1</td></tr><tr><td>coverage</td><td>5</td><td>2</td></tr>",
    );
    expect(html).toContain('<p class="muted">and 3 more rules</p>\n<h2>Merged (');
  });

  it("has no extra line for 8 rules or fewer, and says 'rule' for one left", () => {
    const f = several();
    const eight = { ...f, merged: f.merged.filter((m) => !["python:S104", "python:S105"].includes(m.rule ?? "")), skipped: f.skipped.filter((s) => s.rule !== "python:S9") };
    expect(sectionOf(renderMarkdown(eight, templateWords(eight)), "What it fixed, by rule")).not.toContain("more rule");
    const nine = { ...eight, skipped: f.skipped };
    expect(sectionOf(renderMarkdown(nine, templateWords(nine)), "What it fixed, by rule")).toContain("\nand 1 more rule\n");
  });

  it("is left out when nothing was tried, or nothing merged or was given up", () => {
    const empty = buildFacts(join(root, "none"), []);
    expect(empty.attempted).toBe(0);
    expect(renderMarkdown(empty, templateWords(empty))).not.toContain("What it fixed");
    expect(renderHtml(empty, templateWords(empty))).not.toContain("What it fixed");
    const f = buildFacts(runDir, items);
    const pending = { ...f, merged: [], skipped: [] };
    expect(renderMarkdown(pending, templateWords(pending))).not.toContain("What it fixed");
  });
});

describe("a merge after the run's end", () => {
  const LATER = "2026-12-21T08:00:00+05:30";
  const laterMerge = (patch: Partial<WorkItem> = {}): WorkItem[] =>
    patched("NC-007", { state: "VERIFIED", mergedAt: LATER, lastFailure: "a later problem", history: [{ ts: LATER, from: "GATE_PASSED", to: "MERGED" }], ...patch });

  it("leaves the item in flight, at the state this run's log shows", () => {
    addEvents({ agent: "gatekeeper", event: "gate_pass", item: "NC-007" });
    const f = buildFacts(runDir, laterMerge());
    expect(ids(f.merged)).toEqual(["NC-001", "NC-002", "NC-003", "NC-004"]);
    expect(f.open).toEqual([expect.objectContaining({ id: "NC-007", state: "GATE_PASSED", reason: "Still at GATE_PASSED when the run ended" })]);
    expect(f.longestFix).toEqual({ id: "NC-004", minutes: 68 });
    expect(f.consistent).toBe(true);
  });

  it.each<[string, Partial<LogEvent>, string]>([
    ["a heartbeat", { agent: "reporter", event: "heartbeat", data: { state: "REWORK" } }, "REWORK"],
    ["a passed coverage check", { agent: "builder", event: "coverage_check", data: { passed: true } }, "TESTED"],
    ["an event that says nothing", { agent: "builder", event: "cleanup" }, "PLANNED"],
  ])("reads the state from %s", (_name, event, state) => {
    addEvents({ ...event, item: "NC-007" });
    expect(buildFacts(runDir, laterMerge()).open[0]?.state).toBe(state);
  });

  it("is still this run's merge when its log has it, or GitHub merged it before the end", () => {
    expect(ids(buildFacts(runDir, laterMerge({ mergedAt: "2026-12-21T01:29:59+05:30" })).merged)).toContain("NC-007");
    addEvents({ agent: "gatekeeper", event: "merged", item: "NC-007" });
    expect(ids(buildFacts(runDir, laterMerge()).merged)).toContain("NC-007");
  });
});

describe("a report written later", () => {
  const secondLine = async (now: string): Promise<string | undefined> => {
    const res = await writeReport(runDir, opts({ now: () => new Date(now), modelAllowed: () => false }));
    return readFileSync(res.markdownPath, "utf8").split("\n")[1];
  };

  it("says so only more than 30 minutes after the run's end", async () => {
    expect(await secondLine("2026-12-20T20:30:00Z")).toMatch(/for the Claude plan quota$/);
    expect(await secondLine("2026-12-22T02:40:00Z")).toMatch(/ · written again on Dec 22, 08:10 from the same log$/);
    expect(readFileSync(join(runDir, "MORNING_REPORT.html"), "utf8")).toContain("written again on Dec 22, 08:10 from the same log</p>");
  });
});

describe("a report after a kill", () => {
  const LOG = "run.log.jsonl";
  const logLines = (): string[] => readFileSync(join(runDir, LOG), "utf8").trim().split("\n");
  const saveLog = (lines: string[]): void => writeFileSync(join(runDir, LOG), `${lines.join("\n")}\n`);
  const line = (ts: string, event: string, rest: object = {}): string => JSON.stringify({ ts, run: RUN_ID, agent: "crew", event, msg: "m", ...rest });
  const markdown = (): string => readFileSync(join(runDir, "MORNING_REPORT.md"), "utf8");
  const html = (): string => readFileSync(join(runDir, "MORNING_REPORT.html"), "utf8");
  /** The fixture's restart, its `resume` with these data, as the real crew logs it. */
  const resumeWith = (restart: boolean): string[] =>
    logLines().map((l) => (l.includes('"event":"resume"') ? JSON.stringify({ ...(JSON.parse(l) as object), data: { restart } }) : l));

  it("is on disk, complete, before any model is asked", async () => {
    const onDisk: string[] = [];
    const providerFromModel: ProviderFromModel = (id) =>
      functionModel({
        id,
        respond: () => {
          onDisk.push(...["MORNING_REPORT.md", "MORNING_REPORT.html", "REPLAY.html"].filter((f) => existsSync(join(runDir, f))));
          expect(markdown()).toContain("| NC-001 | Split _format_rows | [#31]");
          return goodAnswer();
        },
      });
    await writeReport(runDir, opts({ providerFromModel }));
    expect(onDisk).toEqual(["MORNING_REPORT.md", "MORNING_REPORT.html", "REPLAY.html"]);
    expect(markdown()).toContain("| NC-001 | Split _format_rows into two small helpers |");
  });

  it("gives two silent models 180 s in all", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const asked: string[] = [];
      const providerFromModel: ProviderFromModel = (id) => functionModel({ id, respond: () => (asked.push(id), new Promise<string>(() => undefined)) });
      let done = false;
      const report = writeReport(runDir, opts({ providerFromModel })).finally(() => (done = true));
      await vi.advanceTimersByTimeAsync(119_000);
      expect(asked).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(asked).toHaveLength(2);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(done).toBe(true);
      expect((await report).words).toMatchObject({ source: "template", templateReason: "unusable" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats an unreadable note as no note", async () => {
    const stateDir = join(root, "state");
    mkdirSync(tirionSummaryPath(stateDir, "NC-001"), { recursive: true });
    await writeReport(runDir, opts({ stateDir, modelAllowed: () => false }));
    expect(markdown()).toContain("| NC-001 | Split _format_rows |");
  });

  const TEXT = "1 restart at 23:59, resumed in 54 s";

  it("counts a restart after a crash, which logs no restart_detected", async () => {
    saveLog(resumeWith(true).filter((l) => !l.includes("restart_detected")));
    await writeReport(runDir, opts({ modelAllowed: () => false }));
    expect(markdown().split("\n")[1]).toContain(TEXT);
    expect(html()).toContain(TEXT);
    expect(readFileSync(join(runDir, "REPLAY.html"), "utf8")).toContain('<i class="restart" data-t=');
  });

  it("counts a restart whose first event was glued to a cut line, from the last whole line on", () => {
    const glued = resumeWith(true).map((l) => (l.includes("restart_detected") ? `{"ts":"2026-12-20T23:5${l}` : l));
    saveLog(glued.flatMap((l) => (l.includes('"event":"resume"') ? [line("2026-12-21T00:00:11+05:30", "preflight_ok"), l] : [l])));
    const f = buildFacts(runDir, items);
    expect(f.restarts).toEqual([{ stoppedAt: "2026-12-20T23:59:18+05:30", resumedAt: "2026-12-21T00:00:12+05:30", seconds: 54 }]);
  });

  it("doesn't take a resume after an error for a restart, and names one that never went on", () => {
    saveLog(resumeWith(false).filter((l) => !l.includes("restart_detected")));
    expect(buildFacts(runDir, items).restarts).toEqual([]);
    saveLog([...logLines().slice(0, -1), line("2026-12-21T02:00:00+05:30", "restart_detected")]);
    const f = buildFacts(runDir, items);
    expect(renderMarkdown(f, templateWords(f))).toContain(" · 1 restart at 01:29 · ");
  });

  it("says 'written', not 'written again', when it is the run's first report", async () => {
    await writeReport(runDir, opts({ now: () => new Date("2026-12-22T02:40:00Z"), modelAllowed: () => false }));
    expect(markdown().split("\n")[1]).toMatch(/ · written on Dec 22, 08:10$/);
    expect(html()).toContain(" · written on Dec 22, 08:10</p>");
  });

  it("leaves the time the crew was down out of the Red minutes", () => {
    addEvents(
      { ts: "2026-12-20T23:55:12+05:30", event: "metrics", data: { qualityGate: "ERROR" } },
      { ts: "2026-12-21T00:05:12+05:30", event: "metrics", data: { qualityGate: "OK" } },
    );
    // 10 minutes, less the 54 s of the restart.
    expect(buildFacts(runDir, items).redGate?.minutes).toBe(9);
  });

  it("masks the skip reason, the stored verdict and titles, also where a page cuts or escapes them", async () => {
    const secret = "pa<ss&wo|rd-1234567890";
    const env = { MY_TOKEN: secret };
    const list = items.map((i): WorkItem => {
      if (i.id === "NC-005") return { ...i, skipReason: `${"x".repeat(125)} ${secret}` };
      if (i.id === "NC-006") return { ...i, personDecides: true, lastFailure: `No: ${secret}`, needsPersonReason: disagreement(`No: ${secret}`, "n") };
      return i.id === "NC-001" ? { ...i, title: `Drop ${secret}`, message: `Drop ${secret}` } : i;
    });
    await writeReport(runDir, opts({ items: list, env, modelAllowed: () => false }));
    for (const f of ["MORNING_REPORT.md", "MORNING_REPORT.html", "REPLAY.html"]) {
      const text = readFileSync(join(runDir, f), "utf8");
      expect(text, f).toContain("Drop ***");
      expect(text, f).not.toMatch(/pa(?:<|&amp;?lt;|\\u003c)ss/);
    }
  });
});

describe("what belongs to this run", () => {
  const LATER = "2026-12-21T08:00:00+05:30";

  it("counts a leftover that was skipped as already fixed as closed", () => {
    addEvents({ event: "item_verified", item: "NC-002" }, { event: "item_verified", item: "NC-003" }, { event: "item_verified", item: "NC-004" });
    const leftover = (skipReason: string): WorkItem[] => patched("NC-009", { leftoverFrom: "NC-001", state: "SKIPPED", skipReason });
    for (const reason of [ALREADY_FIXED, STALE_CLOSED]) expect(buildFacts(runDir, leftover(reason)).mergeCheck).toEqual({ confirmed: 4, left: 0, unverified: 0 });
    expect(buildFacts(runDir, leftover("tests failed")).mergeCheck.left).toBe(1);
  });

  it("doesn't call the first night's backlog new", () => {
    const log = join(runDir, "run.log.jsonl");
    const [first = "", ...rest] = readFileSync(log, "utf8").trim().split("\n");
    const backlog = JSON.stringify({ ts: "2026-12-20T21:58:02+05:30", run: RUN_ID, agent: "scout", event: "item_added", item: "NC-001", msg: "m" });
    writeFileSync(log, [first, backlog, ...rest].join("\n"));
    expect(buildFacts(runDir, items).newFindings).toBe(2);
  });

  it.each(["SKIPPED", "NEEDS_PERSON"] as const)("leaves an item that a later run moved to %s in flight", (state) => {
    const later = patched("NC-007", { state, skipReason: "later", needsPersonReason: "later", history: [{ ts: LATER, from: "PR_OPEN", to: state }] });
    addEvents({ agent: "gatekeeper", event: "rework", item: "NC-007" });
    const f = buildFacts(runDir, later);
    expect(f.open).toEqual([expect.objectContaining({ id: "NC-007", state: "REWORK", reason: "Still at REWORK when the run ended" })]);
    expect([ids(f.skipped), ids(f.needsPerson)]).toEqual([["NC-005"], ["NC-006"]]);
    addEvents({ agent: "gatekeeper", event: state.toLowerCase(), item: "NC-007" });
    expect(buildFacts(runDir, later).open).toEqual([]);
  });

  it("doesn't count a PR that a person merged before the run", async () => {
    addEvents({ agent: "crew", event: "reconciled", item: "NC-010", msg: "NC-010 moved from PR_OPEN to MERGED: PR #30 is merged." });
    const list = patched("NC-010", { state: "MERGED", mergedAt: "2026-12-20T20:00:00+05:30", history: [{ ts: "2026-12-20T21:59:00+05:30", from: "PR_OPEN", to: "MERGED" }] });
    const { facts } = await writeReport(runDir, opts({ items: list, modelAllowed: () => false }));
    expect(facts).toMatchObject({ attempted: 7, consistent: true });
    expect(ids(facts.merged)).not.toContain("NC-010");
    expect(readFileSync(join(runDir, "REPLAY.html"), "utf8")).not.toMatch(/title="NC-010/);
  });
});

describe("the HTML page", () => {
  it("shows an unchanged coverage once, and keeps tile values on one line", () => {
    const f = buildFacts(runDir, items);
    const html = renderHtml(f, templateWords(f));
    expect(html).toContain('<div class="tile pair"><b>58.2% → 58.9%</b><span>coverage</span></div>');
    expect(html).toMatch(/\.tile b\{[^}]*white-space:nowrap/);
    const same = { ...f, coverage: { first: 88.8, last: 88.8 } };
    expect(renderHtml(same, templateWords(same))).toContain("<b>88.8%</b><span>coverage, unchanged</span>");
    const none = { ...f, coverage: { first: null, last: null } };
    expect(renderHtml(none, templateWords(none))).toContain("<b>n/a → n/a</b><span>coverage</span>");
  });

  it("turns backticks into code after escaping, and leaves a lone one", () => {
    const titled = items.map((i) => (i.id === "NC-001" ? { ...i, title: "Use `a<b>` and `__x__` in __y__" } : i.id === "NC-010" ? { ...i, title: "Call `f()` not `g…" } : i));
    const f = buildFacts(runDir, titled);
    const html = renderHtml(f, templateWords(f));
    expect(html).toContain("<td>Use <code>a&lt;b&gt;</code> and <code>__x__</code> in __y__</td>");
    expect(html).toContain("Call <code>f()</code> not `g…</li>");
    expect(html).toContain("<code>actions/setup-python</code>");
    expect(renderMarkdown(f, templateWords(f))).toContain("| Use `a<b>` and `__x__` in \\_\\_y\\_\\_ |");
  });

  it("gives the bars a box of their own, so 9, 8 and 7 merges differ in height", () => {
    const f = { ...buildFacts(runDir, items), hours: [9, 8, 7, 0].map((merged, i) => ({ hour: `0${i}`, merged })) };
    const html = renderHtml(f, templateWords(f));
    expect(html).toContain('<div class="bar"><div class="col"><span>9</span><i style="height:100%"></i></div>00h</div>');
    expect([...html.matchAll(/<i style="height:([\d.]+)%">/g)].map((m) => Number(m[1]))).toEqual([100, 88.89, 77.78, 0]);
    expect(html).toMatch(/\.col\{height:120px;/);
    expect(html).toContain(".col>*{flex:none}");
  });

  it("keeps a command on one line", () => {
    const f = buildFacts(runDir, items);
    const html = renderHtml(f, templateWords(f));
    expect(html).toContain('<code class="cmd">npm run requeue -- <span class="id">NC-005</span></code>');
    expect(html).toContain(".cmd{white-space:nowrap}");
  });

  it("never lets an item id wrap", () => {
    const f = buildFacts(runDir, patched("NC-001", { retryOf: "NC-000" }));
    const html = renderHtml(f, templateWords(f));
    expect(html).toContain('<td><span class="id">NC-001</span> (retry of <span class="id">NC-000</span>)</td>');
    expect(html).toContain(".id{white-space:nowrap}");
    expect(html.replaceAll(/<span class="id">NC-\d+<\/span>/g, "")).not.toMatch(/NC-\d/);
  });
});

describe("merged, confirmed and already fixed", () => {
  const scan = (ts: string): Partial<LogEvent> => ({ ts, event: "scout_scan" });
  const verified = (item: string): Partial<LogEvent> => ({ event: "item_verified", item });

  it("counts an older run from the log: a merge that later scans never verified left findings open", () => {
    addEvents(verified("NC-002"), scan("2026-12-21T01:29:30+05:30"));
    const f = buildFacts(runDir, items);
    expect(f.mergeCheck).toEqual({ confirmed: 2, left: 2, unverified: 0 });
    expect(headline(f)).toContain(" Of the merged fixes: 2 confirmed closed by SonarQube, 2 with findings left. Coverage");
  });

  it("doesn't call a merge without a later analysis unfinished", () => {
    addEvents(scan("2026-12-21T00:45:00+05:30"));
    expect(buildFacts(runDir, items).mergeCheck).toEqual({ confirmed: 1, left: 2, unverified: 1 });
  });

  it("counts a verified merge with a leftover item as left, until that item is closed too", () => {
    addEvents(verified("NC-002"), verified("NC-003"), verified("NC-004"));
    const leftover = (state: WorkItem["state"]): WorkItem[] => patched("NC-009", { leftoverFrom: "NC-001", state });
    expect(buildFacts(runDir, leftover("QUEUED")).mergeCheck).toEqual({ confirmed: 3, left: 1, unverified: 0 });
    const closed = buildFacts(runDir, leftover("VERIFIED"));
    expect(closed.mergeCheck).toEqual({ confirmed: 4, left: 0, unverified: 0 });
    // Nothing to tell apart: only the count.
    expect(headline(closed)).toContain(" Of the merged fixes: 4 confirmed closed by SonarQube. Coverage");
  });

  it("counts items another merge fixed once each, and not the ones the crew worked on", () => {
    const skip = (item: string): Partial<LogEvent> => ({ event: "skipped", item, data: { reason: ALREADY_FIXED } });
    addEvents(skip("NC-010"));
    expect(headline(buildFacts(runDir, items))).toContain(" 1 more was already fixed by another merge.");
    addEvents(skip("NC-010"), skip("NC-011"), skip("NC-005"));
    const f = buildFacts(runDir, items);
    expect(f.alreadyFixed).toBe(2);
    expect(headline(f)).toContain(" 2 more were already fixed by another merge.");
    expect(f.attempted).toBe(7);
  });
});

describe("a Red gate during the run", () => {
  const gate = (ts: string, qualityGate: string): Partial<LogEvent> => ({ ts, event: "metrics", data: { qualityGate } });
  const analysis = (date: string, name: string, description: string) => ({ date, events: [{ category: "QUALITY_GATE", name, description }] });
  const DUPLICATED = "Duplicated Lines (%) on New Code > 3";

  /** SonarQube's answer, parsed with the schema the Reporter passes. */
  function history(...analyses: unknown[]): { sonar: GateHistory; asked: unknown[] } {
    const asked: unknown[] = [];
    const sonar: GateHistory = {
      get: async (path, params, schema) => {
        asked.push([path, params]);
        return schema.parse({ analyses });
      },
    };
    return { sonar, asked };
  }

  it("shows the Red minutes and SonarQube's reasons in the headline", async () => {
    addEvents(
      gate("2026-12-20T22:00:00+05:30", "OK"),
      gate("2026-12-20T22:30:00+05:30", "ERROR"),
      gate("2026-12-20T22:40:00+05:30", "ERROR"),
      gate("2026-12-20T22:46:30+05:30", "OK"),
      gate("2026-12-20T23:10:00+05:30", "ERROR"),
      gate("2026-12-20T23:15:30+05:30", "OK"),
    );
    const { sonar, asked } = history(
      analysis("2026-12-20T17:39:00+0000", "Red (was Green)", DUPLICATED),
      analysis("2026-12-20T17:16:00+0000", "Green (was Red)", ""),
      analysis("2026-12-20T16:59:00+0000", "Red (was Green)", DUPLICATED),
      analysis("2026-12-19T10:00:00+0000", "Red (was Green)", "Coverage on New Code < 80"),
      analysis("2026-12-22T10:00:00+0000", "Red (was Green)", "Later"),
    );
    const res = await writeReport(runDir, opts({ sonar, modelAllowed: () => false }));
    const md = readFileSync(res.markdownPath, "utf8");
    expect(md).toContain(`The gate on main is green. It was Red for 22 min during the run (${DUPLICATED}).\n\n**Your turn:**`);
    expect(md).toContain("Main still went Red for 22 min, and I'm not proud of it.");
    expect(readFileSync(res.htmlPath, "utf8")).toContain("gate on main (Red for 22 min)");
    expect(asked).toEqual([["/api/project_analyses/search", { project: config().sonar.targetProjectKey, category: "QUALITY_GATE", ps: 100 }]]);
  });

  it("takes the reason from before the run when main was Red from its start, and counts Red up to its end", async () => {
    addEvents(gate("2026-12-21T01:00:00+05:30", "ERROR"));
    const { sonar } = history(analysis("2026-12-19T10:00:00+0000", "Red (was Green)", "Coverage on New Code < 80"), analysis("2026-12-18T10:00:00+0000", "Red (was Green)", "Older"));
    const { facts } = await writeReport(runDir, opts({ sonar, modelAllowed: () => false }));
    expect(facts.redGate).toEqual({ minutes: 30, fromStart: true, reasons: ["Coverage on New Code < 80"] });
  });

  it("still writes the minutes when SonarQube doesn't answer, and never asks when main stayed Green", async () => {
    const down: GateHistory = { get: async () => Promise.reject(new Error("sonar down")) };
    await writeReport(runDir, opts({ sonar: down, modelAllowed: () => false }));
    expect(events().at(-1)?.data?.note).toBe("model call cap reached");
    addEvents(gate("2026-12-21T01:29:50+05:30", "ERROR"));
    const res = await writeReport(runDir, opts({ sonar: down, modelAllowed: () => false }));
    expect(headline(res.facts)).toContain("Red for 1 min during the run.");
    expect(events().at(-1)?.data?.note).toBe("could not read why the gate was Red: sonar down; model call cap reached");
  });
});

describe("the models Tirion used", () => {
  it("counts the runs per model, and has no line for a log that doesn't name them", () => {
    const old = buildFacts(runDir, items);
    expect(renderMarkdown(old, templateWords(old))).not.toContain("Tirion used");
    const run = (effectiveModel: string): Partial<LogEvent> => ({ agent: "builder", event: "tirion_end", item: "NC-001", data: { effectiveModel } });
    addEvents(run("claude-opus-5-5"), run("claude-opus-5-5"), run("claude-opus-5-6"));
    const f = buildFacts(runDir, items);
    const text = "Tirion used claude-opus-5-5 for 2 fixes and claude-opus-5-6 for 1 (retries included).";
    expect(renderMarkdown(f, templateWords(f))).toContain(text);
    expect(renderHtml(f, templateWords(f))).toContain(text);
  });

  it("names one model or three", () => {
    expect(modelsLine([{ model: "a", runs: 1 }])).toBe("Tirion used a for 1 fix (retries included).");
    expect(modelsLine([{ model: "a", runs: 3 }, { model: "b", runs: 2 }, { model: "c", runs: 1 }])).toBe("Tirion used a for 3 fixes, b for 2 and c for 1 (retries included).");
  });
});

describe("Tirion's note on a merged item", () => {
  const did = (note: string): string | undefined => noteFacts(note).tirionDid;

  it("tells what was really done, not what SonarQube asked for", async () => {
    const stateDir = join(root, "state");
    mkdirSync(join(stateDir, "briefs"), { recursive: true });
    writeFileSync(tirionSummaryPath(stateDir, "NC-001"), "I removed the `try`/`except` wrapper from `F.__call__`. The tests pass.\n");
    const res = await writeReport(runDir, opts({ stateDir, items: patched("NC-001", { title: "Add logic to this except clause" }), modelAllowed: () => false }));
    const md = readFileSync(res.markdownPath, "utf8");
    expect(md).toContain("| NC-001 | I removed the try/except wrapper from F.\\_\\_call\\_\\_. |");
    expect(md).toContain('| NC-002 | Remove unused local variable "tmp" |');
  });

  it.each([
    ["NC-081 is done. In `_cull`, the line reads `_`.", "In _cull, the line reads _."],
    ["NC-082 is fixed. It returns `x`.", "It returns x."],
    ["Done.\n\nI removed it.", "I removed it."],
    ["The finding is now fixed. I removed it.", "I removed it."],
    ["I fixed the S1940 finding in `a.py` at line 198. `D.__ne__` now uses `!=`.", "D.__ne__ now uses !=."],
    ["I fixed the S1940 finding in `a.py`. The test suite passes.", "I fixed the S1940 finding in a.py."],
    ["I fixed the finding in `a.py` with one line, and the tests pass. No scan.", "I fixed the finding in a.py with one line, and the tests pass."],
    ["NC-157 is done: the loop is one statement. More.", "NC-157 is done: the loop is one statement."],
    ["I dropped the loop, line 9. `compile()` now runs.", "I dropped the loop, line 9."],
    ["I renamed it (e.g. `E`) there. More.", "I renamed it (e.g. E) there."],
  ])("starts %j at its first useful sentence", (note, text) => {
    expect(did(note)).toBe(text);
  });

  it("drops code blocks and Markdown markers, but not the stars of **kwargs", () => {
    const note = "## Summary\n\nI changed **one** thing in `f(**kwargs)`:\n\n```python\nreturn 42\n```\n\n- **Tests:** 7 passed\n1. No scan";
    expect(noteFacts(note).tirionSaid).toBe("Summary. I changed one thing in f(**kwargs). Tests: 7 passed. No scan.");
  });

  it("keeps whole sentences up to 300 characters, and cuts a longer one at a word", () => {
    const sentence = `I ${"moved it ".repeat(14)}here.`;
    expect(noteFacts(`${sentence} ${sentence} ${sentence}`).tirionSaid).toBe(`${sentence} ${sentence}`);
    const long = noteFacts("word ".repeat(100));
    expect(long.tirionSaid?.length).toBeLessThanOrEqual(300);
    expect(long.tirionSaid).toMatch(/word…$/);
    expect(long.tirionDid).toBe(`${"word ".repeat(28).trim()}…`);
  });

  it("masks a secret in the note, in the report and for the model", async () => {
    const stateDir = join(root, "state");
    mkdirSync(join(stateDir, "briefs"), { recursive: true });
    const secret = `ghp_${"A1b2C3d4".repeat(4)}`;
    writeFileSync(tirionSummaryPath(stateDir, "NC-001"), `I used ${secret} there.`);
    const res = await writeReport(runDir, opts({ stateDir, modelAllowed: () => false }));
    for (const text of [readFileSync(res.markdownPath, "utf8"), readFileSync(res.htmlPath, "utf8"), modelInput(res.facts)]) {
      expect(text).toContain("I used ");
      expect(text).not.toContain(secret);
    }
  });

  it("gives nothing for a note that says nothing", () => {
    for (const note of ["", "\n \n", "NC-081 is done.", "```\ncode\n```"]) expect(noteFacts(note)).toEqual({});
  });
});

describe("the crew notes", () => {
  const facts = (patch: Partial<Facts>): Facts => ({ ...buildFacts(runDir, items), ...patch });
  /** A role's note in both variants: these two run ids pick different ones. */
  const both = (who: "scout" | "gatekeeper" | "builder", patch: Partial<Facts>): string[] =>
    ["a", "b"].map((runId) => crewNotes(facts({ ...patch, runId }))[who]).sort((x, y) => x.localeCompare(y));
  const issues = (first: number | null, last: number | null): Partial<Facts> => ({ openIssues: { first, last }, newFindings: 0 });

  it("always reads the same for one run", () => {
    for (const runId of ["a", "b"]) expect(crewNotes(facts({ runId }))).toEqual(crewNotes(facts({ runId })));
  });

  it("Scout: counts the issues that went away", () => {
    expect(both("scout", issues(260, 187))).toEqual([
      "260 open issues at bedtime, 187 at breakfast. Nothing new crept in.",
      "I counted 260 open issues when you left and 187 when you came back. Nothing new crept in.",
    ]);
    expect(both("scout", issues(1, 0))[0]).toBe("1 open issue at bedtime, 0 at breakfast. Nothing new crept in.");
  });

  it("Scout: the same or more issues, and what crept in", () => {
    const scout = (patch: Partial<Facts>): string => crewNotes(facts(patch)).scout;
    expect(scout({ ...issues(260, 262), newFindings: 2 })).toBe("260 open issues before, 262 after. I only count them. 2 new ones crept in, so I wrote them down.");
    expect(scout({ ...issues(5, 5), newFindings: 1 })).toBe("5 open issues before, 5 after. I only count them. 1 new one crept in, so I wrote it down.");
    // More issues than before, yet no new item: neither sentence would be true.
    expect(scout(issues(260, 262))).toBe("260 open issues before, 262 after. I only count them.");
  });

  it("Scout: leaves the count out without metrics", () => {
    for (const openIssues of [null, { first: null, last: 3 }, { first: 3, last: null }]) {
      expect(crewNotes(facts({ openIssues, newFindings: 0 })).scout).toBe("Nothing new crept in.");
    }
  });

  it("Scout: says when the queue ran empty for good, not when work followed", () => {
    const idle = "From 01:20 on I had nothing left to find, and I kept looking anyway.";
    const at = (ts: string, event: string): Partial<LogEvent> => ({ ts: `2026-12-21T01:${ts}:00+05:30`, agent: "crew", event, item: "NC-004" });
    addEvents(at("20", "queue_empty"));
    expect(crewNotes(buildFacts(runDir, items)).scout).toContain(idle);
    for (const event of ["merged", "tirion_start", "item_added"]) {
      addEvents(at("20", "queue_empty"), at("25", event));
      expect(buildFacts(runDir, items).queueEmptyAt).toBeNull();
    }
  });

  it("Gatekeeper: says no, by whom, and leaves out a part that is 0", () => {
    const no = (rejections: number, verifierRejections: number): string[] => both("gatekeeper", { rejections, verifierRejections });
    expect(no(14, 9)).toEqual([
      "14 changes came without the right papers: 5 stopped by SonarQube or a failed check, 9 by the Verifier.",
      "I said no 14 times: 5 for SonarQube or a failed check, 9 for the Verifier. It's nothing personal.",
    ]);
    expect(no(1, 1)).toEqual(["1 change came without the right papers: 1 stopped by the Verifier.", "I said no 1 time: 1 for the Verifier. It's nothing personal."]);
    expect(no(2, 0)).toEqual([
      "2 changes came without the right papers: 2 stopped by SonarQube or a failed check.",
      "I said no 2 times: 2 for SonarQube or a failed check. It's nothing personal.",
    ]);
  });

  it("Gatekeeper: nobody turned away, and a Red gate", () => {
    const nobody = "Nobody got turned away tonight. I'm almost disappointed.";
    expect(crewNotes(facts({ rejections: 0 })).gatekeeper).toBe(nobody);
    const redGate = { minutes: 22, fromStart: false, reasons: [] };
    expect(crewNotes(facts({ rejections: 0, redGate })).gatekeeper).toBe(`${nobody} Main still went Red for 22 min, and I'm not proud of it.`);
  });

  it("counts a failed gate as the Verifier's only right after its verdict", () => {
    const e = (event: string, item: string): Partial<LogEvent> => ({ agent: "gatekeeper", event, item });
    addEvents(e("verifier_reject", "NC-005"), e("gate_warning", "NC-004"), e("gate_fail", "NC-005"), e("pushed", "NC-005"), e("gate_fail", "NC-005"));
    // A verdict a crash cut off, then another: one failed gate.
    addEvents(e("verifier_reject", "NC-007"), e("verifier_reject", "NC-007"), e("gate_fail", "NC-007"));
    expect(buildFacts(runDir, items)).toMatchObject({ rejections: 5, verifierRejections: 2 });
  });

  describe("Builder", () => {
    const plain: Partial<Facts> = { cheapestFix: null, longestFix: null, secondTries: 0 };
    const hour = (h: string, merged: number): string[] => both("builder", { ...plain, hours: [{ hour: "12", merged: 0 }, { hour: h, merged }] });

    it("names the best hour, asleep only from 23h to 05h", () => {
      expect(hour("02", 9)).toEqual(["9 merges between 02:00 and 03:00. That was my best hour.", "My best hour was 02h, with 9 merges while you were asleep."]);
      expect(hour("23", 1)).toEqual(["1 merge between 23:00 and 00:00. That was my best hour.", "My best hour was 23h, with 1 merge while you were asleep."]);
      expect(hour("05", 2)[1]).toMatch(/while you were asleep\.$/);
      expect(hour("06", 2)[1]).toBe("My best hour was 06h, with 2 merges.");
      expect(hour("22", 2)[1]).toBe("My best hour was 22h, with 2 merges.");
    });

    it("names the cheapest and the slowest fix and the second tries, each only when known", () => {
      const cheapestFix = { id: "NC-001", usd: 0.08 };
      const longestFix = { id: "NC-013", minutes: 3 };
      const note = (patch: Partial<Facts>): string => crewNotes(facts({ ...plain, hours: [], ...patch })).builder;
      expect(note({ cheapestFix, longestFix, secondTries: 4 })).toBe("The cheapest fix cost $0.08, the slowest took 3 min (NC-013). 4 needed a second try.");
      expect(note({ cheapestFix, secondTries: 1 })).toBe("The cheapest fix cost $0.08. 1 needed a second try.");
      expect(note({ longestFix })).toBe("The slowest fix took 3 min (NC-013).");
      expect(buildFacts(runDir, items.map((i) => ({ ...i, costUsd: 0 }))).cheapestFix).toBeNull();
    });

    it("claims no merges when nothing merged or in a dry run", () => {
      expect(crewNotes(facts({ merged: [] })).builder).toBe("Nothing merged tonight. I don't want to talk about it.");
      expect(crewNotes(facts({ dryRun: true })).builder).toBe("This was a dry run, so nothing was meant to merge.");
    });
  });

  it("holds no number that isn't in the facts, for every fixture run and both variants", () => {
    const runs = join(FIXTURE, "..");
    for (const name of readdirSync(runs)) {
      const own = (JSON.parse(readFileSync(join(runs, name, "items.json"), "utf8")) as { items: WorkItem[] }).items;
      const real = buildFacts(join(runs, name), own);
      for (const f of [real, { ...real, runId: "a" }, { ...real, runId: "b" }]) {
        const shown = [money(f.cheapestFix?.usd ?? 0), duration(f.longestFix?.minutes ?? 0), duration(f.redGate?.minutes ?? 0)];
        const allowed = new Set(`${JSON.stringify(f)} ${shown.join(" ")}`.match(/\d+/g));
        for (const note of Object.values(crewNotes(f))) {
          expect(inventsNumber(note, allowed), note).toBe(false);
          expect(note).not.toMatch(/n\/a|null|undefined|NaN/);
        }
      }
    }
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
    expect(md).toContain("| NC-005 | Tests failed twice: the fix changed rounding output | Decide whether the old behaviour or the test is right");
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

  it("uses the Reporter's own providers by default: 120 s in all for the first model, 60 s for the second", async () => {
    real.options.length = 0;
    real.answer = goodAnswer();
    const res = await writeReport(runDir, opts());
    expect(res.words.source).toBe("model");
    const first = expect.objectContaining({ totalTimeoutMs: 120_000, reasoningEffort: "low", retry: expect.objectContaining({ maxRetries: 2 }) });
    expect(real.options).toEqual([first]);
    real.options.length = 0;
    real.answer = "no JSON";
    await writeReport(runDir, opts());
    expect(real.options).toEqual([first, expect.objectContaining({ totalTimeoutMs: 60_000 })]);
  });

  it("accepts an id → text object for changed", async () => {
    const answer = JSON.stringify({
      changed: { "NC-002": "Dropped an unused variable" },
    });
    const { providerFromModel } = model(answer);
    const res = await writeReport(runDir, opts({ providerFromModel }));
    expect(res.words.changed.get("NC-002")).toBe("Dropped an unused variable");
    expect(res.words.changed.get("NC-001")).toBe("Split _format_rows");
  });

  it("keeps template text for every merged item when the model sends changed: {}, and ignores notes it still sends", async () => {
    const { seen, providerFromModel } = model(JSON.stringify({ changed: {}, notes: { scout: "All quiet.", gatekeeper: "Gate held.", builder: "Tools down." } }));
    const res = await writeReport(runDir, opts({ providerFromModel }));
    expect(seen.calls).toBe(2);
    expect(res.words).toMatchObject({ source: "template", templateReason: "unusable", notes: crewNotes(res.facts) });
    expect([...res.words.changed.values()]).toEqual(["Split _format_rows", 'Remove unused local variable "tmp"', 'Define a constant instead of duplicating "utf-8"', "Remove redundant jump in iter_find"]);
  });

  it("asks no model when nothing merged, and gives no reason for template text", async () => {
    const { seen, providerFromModel } = model(goodAnswer());
    const none = items.map((i) => (i.state === "MERGED" || i.state === "VERIFIED" ? { ...i, state: "SKIPPED" as const } : i));
    const res = await writeReport(runDir, opts({ items: none, providerFromModel }));
    expect(res.facts.merged).toEqual([]);
    expect(seen.calls).toBe(0);
    expect(templateSentence(res.words)).toBeNull();
  });

  it("asks for one entry per merged item id, and for no advice", () => {
    expect(REPORTER_INSTRUCTIONS).toMatch(/exactly one \{id, text\} entry for EVERY id listed in answerFor\.changed/);
    expect(REPORTER_INSTRUCTIONS).not.toContain("todo");
    const f = buildFacts(runDir, items);
    const input = JSON.parse(modelInput(f)) as { answerFor: unknown };
    expect(input.answerFor).toEqual({ changed: ["NC-001", "NC-002", "NC-003", "NC-004"] });
  });

  it("gives the model only the merged items, each with what Tirion said about it", async () => {
    const stateDir = join(root, "state");
    mkdirSync(join(stateDir, "briefs"), { recursive: true });
    writeFileSync(tirionSummaryPath(stateDir, "NC-001"), "I removed the `try`/`except` wrapper, 3 lines in all.\n");
    const answer = goodAnswer({ changed: [{ id: "NC-001", text: "Removed 3 lines of try/except" }] });
    const res = await writeReport(runDir, opts({ stateDir, providerFromModel: model(answer).providerFromModel }));
    const input = JSON.parse(modelInput(res.facts)) as { merged: unknown[] };
    expect(Object.keys(input)).toEqual(["answerFor", "merged"]);
    expect(input.merged).toHaveLength(4);
    expect(input.merged[0]).toMatchObject({ id: "NC-001", tirionSaid: "I removed the try/except wrapper, 3 lines in all." });
    expect(input.merged[1]).not.toHaveProperty("tirionSaid");
    // The note's number is a fact.
    expect(res.words.changed.get("NC-001")).toBe("Removed 3 lines of try/except");
    expect(REPORTER_INSTRUCTIONS).toContain("Write what changed from tirionSaid only");
    expect(REPORTER_INSTRUCTIONS).not.toContain("notes");
  });

  it("falls back to template text for any text with an invented number", async () => {
    const answer = goodAnswer({
      changed: [
        { id: "NC-001", text: "Cut complexity from 23 to 11" },
        { id: "NC-002", text: "Dropped a variable" },
      ],
    });
    const { providerFromModel } = model(answer);
    const res = await writeReport(runDir, opts({ providerFromModel }));
    const md = readFileSync(res.markdownPath, "utf8");
    expect(md).toContain("| NC-001 | Split _format_rows | [#31]");
    expect(md).toContain("| NC-002 | Dropped a variable |");
    expect(res.words.rejected).toBe(1);
    expect(events().at(-1)?.data).toMatchObject({ note: "1 model text(s) replaced by template text" });
  });

  it("checks numbers digit run by digit run, and ignores unknown ids", () => {
    const allowed = new Set(["2", "68"]);
    expect(inventsNumber("2 changes in 68 min", allowed)).toBe(false);
    expect(inventsNumber("2 changes in 6 min", allowed)).toBe(true);
    const f = buildFacts(runDir, items);
    const words = mergeWords(f, { changed: [{ id: "NC-999", text: "ghost" }, { id: "NC-001", text: " " }] }, allowed);
    expect(words.rejected).toBe(2);
    expect(words.changed.has("NC-999")).toBe(false);
  });

  it("uses template text when the model fails or the call cap is reached", async () => {
    const failing = model(new Error("429 rate limited"));
    const res = await writeReport(runDir, opts({ providerFromModel: failing.providerFromModel }));
    expect(failing.seen.calls).toBe(2);
    expect(res.words.source).toBe("template");
    expect(events().at(-1)?.data?.note).toMatch(/model error/);

    const capped = model(goodAnswer());
    const again = await writeReport(runDir, opts({ providerFromModel: capped.providerFromModel, modelAllowed: () => false }));
    expect(capped.seen.calls).toBe(0);
    expect(again.words.source).toBe("template");
    expect(events().at(-1)?.data?.note).toBe("model call cap reached");
  });

  describe("when the first model fails", () => {
    const LIMIT = "The wording in this report comes from templates, because the model's daily limit was used up.";
    const CAP = "The wording in this report comes from templates, because the model call limit of this run was reached.";
    const UNUSABLE = "The wording in this report comes from templates, because the model gave no usable answer.";
    const http = (status: number) => new ModelProviderHttpError(`Model provider failed: ${status} see https://ai.example/quota`, status);
    const { reporter, planner } = config().models;

    /** One answer per model id; records the ids asked. */
    function models(answers: Record<string, string | Error>) {
      const asked: string[] = [];
      const providerFromModel: ProviderFromModel = (id) => functionModel({ id, respond: () => (asked.push(id), answers[id] ?? new Error("no answer")) });
      return { asked, providerFromModel };
    }

    const texts = (res: { markdownPath: string; htmlPath: string }): string[] => [
      sectionOf(readFileSync(res.markdownPath, "utf8"), "Small print"),
      readFileSync(res.htmlPath, "utf8").replaceAll("&#39;", "'"),
    ];

    it.each<[string, string | Error]>([
      ["its daily limit is used up", http(429)],
      ["its answer isn't JSON", "Good morning!"],
      ["none of its texts is valid", JSON.stringify({ changed: [{ id: "NC-001", text: "Cut 99 lines" }] })],
    ])("asks the Planner's model once when %s, and counts both calls", async (_name, answer) => {
      const { asked, providerFromModel } = models({ [reporter]: answer, [planner]: goodAnswer() });
      let counted = 0;
      const res = await writeReport(runDir, opts({ providerFromModel, onModelCall: () => counted++ }));
      expect(asked).toEqual([reporter, planner]);
      expect(counted).toBe(2);
      expect(res.words.source).toBe("model");
      expect(events().at(-1)?.data?.note).toContain(`${planner}: used instead`);
      for (const text of texts(res)) expect(text).not.toContain("comes from templates");
    });

    it.each<[string, string | Error, string]>([
      ["the daily limit", http(429), LIMIT],
      // Not 503: Omega sends that again after real waits.
      ["another error", http(400), UNUSABLE],
      ["a useless answer", "Good morning!", UNUSABLE],
    ])("names %s in the small print, never the raw error", async (_name, answer, sentence) => {
      const { asked, providerFromModel } = models({ [reporter]: answer, [planner]: answer });
      const res = await writeReport(runDir, opts({ providerFromModel }));
      expect(asked).toEqual([reporter, planner]);
      for (const text of texts(res)) {
        expect(text).toContain(sentence);
        expect(text).not.toContain("ai.example");
      }
    });

    it("names the call cap, and doesn't ask the second model past it", async () => {
      const none = await writeReport(runDir, opts({ modelAllowed: () => false }));
      for (const text of texts(none)) expect(text).toContain(CAP);
      const { asked, providerFromModel } = models({ [reporter]: http(429), [planner]: goodAnswer() });
      const one = await writeReport(runDir, opts({ providerFromModel, modelAllowed: () => asked.length < 1 }));
      expect(asked).toEqual([reporter]);
      expect(templateSentence(one.words)).toBe(LIMIT);
    });

    it("doesn't ask the same model twice", async () => {
      const { asked, providerFromModel } = models({});
      await writeReport(runDir, opts({ config: config({ models: { ...config().models, planner: reporter } }), providerFromModel }));
      expect(asked).toEqual([reporter]);
    });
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

  it("writes the replay and links to it right under the headline", async () => {
    const now = () => new Date(Date.parse(events().at(-1)?.ts ?? "") + 7000);
    const res = await writeReport(runDir, opts({ modelAllowed: () => false, log: new RunLog(runDir, RUN_ID, "Asia/Kolkata", { now }) }));
    const page = readFileSync(join(runDir, "REPLAY.html"), "utf8");
    expect(page).toContain("Wrote the morning report");
    expect(sectionOf(readFileSync(res.markdownPath, "utf8"), "Headline")).toMatch(/7 items tried\.\n\n\[Watch the night\]\(REPLAY\.html\)\n$/);
    expect(readFileSync(res.htmlPath, "utf8")).toMatch(/<p class="headline">[^\n]*<\/p><p><a href="REPLAY\.html">Watch the night<\/a><\/p>\n<h2>Crew notes/);
  });

  it("goes on without the link when the replay fails", async () => {
    // A folder with that name can't be replaced by the file.
    mkdirSync(join(runDir, "REPLAY.html"));
    const res = await writeReport(runDir, opts({ modelAllowed: () => false }));
    expect(readFileSync(res.markdownPath, "utf8")).not.toContain("Watch the night");
    expect(readFileSync(res.htmlPath, "utf8")).not.toContain("Watch the night");
    expect(events().slice(-2).map((e) => [e.event, e.data?.level])).toEqual([["warn", "warn"], ["report_written", undefined]]);
  });

  it("posts a short summary to Discord only when the webhook is set, and never logs its URL", async () => {
    const { posts, fetch } = recorder();
    await writeReport(runDir, opts({ fetch, env: { DISCORD_WEBHOOK_URL: HOOK }, modelAllowed: () => false }));
    expect(posts).toHaveLength(1);
    expect(posts[0]?.url).toBe(HOOK);
    const content = (JSON.parse(posts[0]?.body ?? "{}") as { content: string }).content;
    expect(content).toMatch(/^Good morning\. While you slept, the crew merged 4 fixes .*\n\n\*\*Your turn:\*\* 1 item needs a person/);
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
    const bodies: string[] = [];
    const runner = async (cmd: string[]): Promise<RunResult> => {
      calls.push(cmd);
      bodies.push(readFileSync(cmd[6] ?? "", "utf8"));
      return { code: 0, stdout: "https://github.com/ishan5608/boltons-nightcrew/issues/9\n", stderr: "", timedOut: false, durationMs: 1 };
    };
    const cfg = config({ report: { postIssue: true }, reportBaseUrl: "https://nc.example.org/runs/" });
    await writeReport(runDir, opts({ config: cfg, runner, modelAllowed: () => false }));
    expect(calls).toEqual([
      ["gh", "issue", "create", "--title", "Night Crew morning report · night of Dec 20 to 21", "--body-file", expect.any(String), "--repo", "ishan5608/boltons-nightcrew"],
    ]);
    // The issue starts with the greeting, links to the pages, and its temp file is gone.
    expect(bodies[0]).toMatch(/^Good morning\. While you slept, the crew merged 4 fixes/);
    expect(bodies[0]).not.toContain("# Night Crew morning report");
    expect(bodies[0]).toContain(`[Watch the night](https://nc.example.org/runs/${RUN_ID}/REPLAY.html)`);
    expect(existsSync(calls[0]?.[6] ?? "")).toBe(false);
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
    expect(lines).toEqual([
      "Morning report written (npm run report): 4 merged, 1 skipped, 1 need a person, 1 still open; model text.",
      `Wrote ${join(runDir, "MORNING_REPORT.md")} and ${join(runDir, "MORNING_REPORT.html")} (model text).`,
    ]);
    expect(existsSync(join(root, "runs", "2026-12-19-2200", "MORNING_REPORT.md"))).toBe(false);
  });

  /** Every log file of the run, byte for byte; the fixture has no `run.log`, so `setUpLogs` adds one. */
  const logs = (): string[] => ["run.log", "run.log.jsonl", "metrics.jsonl"].map((f) => readFileSync(join(runDir, f)).toString("hex"));
  function setUpLogs(): string[] {
    setUp();
    writeFileSync(join(runDir, "run.log"), "---- 2026-12-21 ----\n01:30:00  crew        ------  Run ended: STOP file.\n");
    return logs();
  }

  it.each<[string, string | Error]>([
    ["the model answers", goodAnswer()],
    ["the model fails", new Error("model down")],
  ])("leaves the run's logs as they are when %s, also the second time", async (_name, answer) => {
    const before = setUpLogs();
    const { seen, providerFromModel } = model(answer);
    for (let i = 0; i < 2; i++) {
      expect(await reportMain([RUN_ID], { root, loadConfig: () => config(), out: () => undefined, providerFromModel, env: {} })).toBe(0);
      expect(logs()).toEqual(before);
    }
    expect(seen.calls).toBeGreaterThanOrEqual(2);
  });

  it("prints a failed replay and a failed Discord post, one masked line each, instead of logging them", async () => {
    const before = setUpLogs();
    mkdirSync(join(runDir, "REPLAY.html"));
    const lines: string[] = [];
    const fetch: FetchLike = async () => Promise.reject(new Error(`no route\nto ${HOOK}`));
    const env = { DISCORD_WEBHOOK_URL: HOOK };
    expect(await reportMain([RUN_ID], { root, loadConfig: () => config({ maxReporterCalls: 0 }), out: (l) => lines.push(l), env, fetch })).toBe(0);
    expect(lines[0]).toMatch(/^Could not write the replay: /);
    expect(lines[1]).toMatch(/^Morning report written \(npm run report\): /);
    expect(lines[2]).toBe("Discord post failed: no route to ***");
    expect(lines.join("")).not.toContain("\n");
    expect(logs()).toEqual(before);
  });

  it("reports a given run, warns about counts, and refuses an unknown one", async () => {
    setUp();
    const lines: string[] = [];
    const base = { root, loadConfig: () => config({ maxReporterCalls: 0 }), out: (l: string) => lines.push(l), env: {} };
    writeFileSync(join(root, "state", "items.json"), JSON.stringify({ items: items.slice(0, 3) }));
    expect(await reportMain(["2026-12-19-2200"], base)).toBe(0);
    expect(lines[2]).toBe("The wording in this report comes from templates, because the model call limit of this run was reached.");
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

describe("the morning report as a handover", () => {
  const fact = (id: string, patch: Partial<ItemFact> = {}): ItemFact => ({ id, title: "t", kind: "smell", state: "MERGED", tries: 1, costUsd: 0, ...patch });
  const PR31 = "[#31](https://github.com/ishan5608/boltons-nightcrew/pull/31)";

  describe("the greeting", () => {
    it("names only what waits for a person, with the numbers from the facts", () => {
      const f = { ...buildFacts(runDir, items), apiChanges: [{ id: "NC-001", problems: ["p"] }, { id: "NC-004", problems: ["p"] }] };
      expect(greeting(f)).toEqual({
        hello: "Good morning. While you slept, the crew merged 4 fixes and took SonarQube from 214 open issues to 209. The gate on main is green.",
        turn: "2 merged fixes changed the public API, 1 item needs a person, 1 item didn't make it, and 1 item is still in flight. Start with the first table.",
        details: "Of the merged fixes: 1 confirmed closed by SonarQube, 3 not verified yet. Coverage 58.2% → 58.9%. 7 items tried.",
      });
    });

    it("tells a person to get a coffee when nothing needs them, and leaves out what is zero or didn't change", () => {
      const base = buildFacts(runDir, items);
      const f = { ...base, skipped: [], needsPerson: [], open: [], mergeCheck: { confirmed: 4, left: 0, unverified: 0 }, coverage: { first: 58.2, last: 58.2 } };
      expect(greeting(f).turn).toBe("Nothing needs you. Go get a coffee.");
      expect(greeting(f).details).toBe("Of the merged fixes: 4 confirmed closed by SonarQube. 7 items tried.");
      const md = renderMarkdown(f, templateWords(f));
      expect(md).toContain("**Your turn:** Nothing needs you. Go get a coffee.\n");
      const html = renderHtml(f, templateWords(f));
      expect(html).toContain('<p class="headline"><b>Your turn:</b> Nothing needs you. Go get a coffee.</p>');
      expect(html).not.toContain("need a person</span>");
    });

    it("says plainly when nothing merged", () => {
      const base = buildFacts(runDir, items);
      const f = { ...base, merged: [], mergeCheck: { confirmed: 0, left: 0, unverified: 0 } };
      expect(greeting(f).hello).toBe("Good morning. Nothing merged while you slept. SonarQube went from 214 open issues to 209. The gate on main is green.");
      expect(greeting({ ...f, dryRun: true, openIssues: null, gate: null }).hello).toBe("Good morning. This was a dry run, so nothing merged.");
      expect(renderMarkdown(f, templateWords(f))).not.toMatch(/merged 0/);
      const worse = { ...base, openIssues: { first: 200, last: 203 } };
      expect(greeting(worse).hello).toBe("Good morning. While you slept, the crew merged 4 fixes. SonarQube went from 200 open issues to 203. The gate on main is green.");
    });

    it.each([
      ["apiChanges", "1 merged fix changed the public API", "3 merged fixes changed the public API"],
      ["needsPerson", "1 item needs a person", "3 items need a person"],
      ["skipped", "1 item didn't make it", "3 items didn't make it"],
      ["open", "1 item is still in flight", "3 items are still in flight"],
    ] as const)("names %s alone", (key, one, three) => {
      const none = { ...buildFacts(runDir, items), apiChanges: [], needsPerson: [], skipped: [], open: [] };
      const list = (n: number) => Array.from({ length: n }, (_, i) => (key === "apiChanges" ? { id: `NC-00${i}`, problems: ["p"] } : fact(`NC-00${i}`)));
      expect(greeting({ ...none, [key]: list(1) }).turn).toBe(`${one}. Start with the first table.`);
      expect(greeting({ ...none, [key]: list(3) }).turn).toBe(`${three}. Start with the first table.`);
    });

    it("opens the Discord summary", () => {
      const f = buildFacts(runDir, items);
      expect(discordSummary(f, templateWords(f)).split("\n").slice(0, 3)).toEqual([greeting(f).hello, "", `**Your turn:** ${greeting(f).turn}`]);
    });
  });

  describe("Look at these first", () => {
    const SHAS: Record<string, string> = { "NC-001": "aaaa111", "NC-002": "bbbb222", "NC-003": "cccc333", "NC-004": "dddd444" };
    const withShas = (): WorkItem[] => items.map((i) => (SHAS[i.id] === undefined ? i : { ...i, mergeSha: SHAS[i.id] }));
    const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "", timedOut: false, durationMs: 1 });
    type Py = (input: string) => Promise<RunResult>;

    /** A fake target repo: `cccc333` isn't in it; each file's content names the commit, so the fake script can answer per merge. */
    function repo(changes: Record<string, { path: string; change: string }[]>, python?: Py) {
      const calls: { cmd: string[]; opts: RunOptions }[] = [];
      const runner = async (cmd: string[], o: RunOptions): Promise<RunResult> => {
        calls.push({ cmd, opts: o });
        const [prog, sub] = cmd;
        if (prog === "python") return python ? python(o.input ?? "") : answer(o.input ?? "");
        if (cmd.some((a) => a.startsWith("cccc333"))) return { code: 128, stdout: "", stderr: "fatal: bad revision", timedOut: false, durationMs: 1 };
        if (sub === "diff") return ok("3\t1\tboltons/a.py\n2\t0\ttests/test_a.py\n");
        if (sub === "ls-tree") return ok(`${cmd.at(-1) ?? ""}\n`);
        if (sub === "cat-file") return ok(`# ${cmd.at(-1) ?? ""}\n`);
        return { code: 1, stdout: "", stderr: `unexpected ${cmd.join(" ")}`, timedOut: false, durationMs: 1 };
      };
      const answer = async (input: string): Promise<RunResult> => {
        const after = (JSON.parse(input) as { files: { after: string }[] }).files[0]?.after ?? "";
        return ok(JSON.stringify({ changes: changes[after.slice(2, after.indexOf(":"))] ?? [] }));
      };
      return { runner, calls };
    }

    const TWO = {
      aaaa111: [
        { path: "boltons/a.py", change: "f removed" },
        { path: "boltons/a.py", change: "g(x → y)" },
      ],
      dddd444: [{ path: "boltons/a.py", change: "h removed" }],
    };

    it("lists the merges that changed the public API right after the crew notes, read-only, and still in Merged", async () => {
      const { runner, calls } = repo(TWO);
      const res = await writeReport(runDir, opts({ items: withShas(), runner, modelAllowed: () => false }));
      expect(res.facts.apiChanges.map((c) => c.id)).toEqual(["NC-001", "NC-004"]);
      expect(res.facts.apiUnchecked).toBe(1);
      const md = readFileSync(res.markdownPath, "utf8");
      const section = sectionOf(md, "Look at these first");
      expect(section).toContain(`Look at these first (2)\n${API_INTRO}\n\n| Item | What changed | PR | What a person should do |`);
      expect(section).toContain(
        `| NC-001 | In \`boltons/a.py\`: f removed; In \`boltons/a.py\`: g(x → y) | ${PR31} | Put the old name back, or release it as a breaking change. |`,
      );
      expect(section).toContain("| NC-004 | In `boltons/a.py`: h removed |");
      expect(md.indexOf("## Crew notes")).toBeLessThan(md.indexOf("## Look at these first"));
      expect(md.indexOf("## Look at these first")).toBeLessThan(md.indexOf("## Hour by hour"));
      expect(md).toContain("**Your turn:** 2 merged fixes changed the public API, 1 item needs a person,");
      expect(md).toContain("## Merged (4)");
      expect(md).toContain("1 merge wasn't checked for public API changes: the commit isn't in the local repo, or the check couldn't run in time.");
      const html = readFileSync(res.htmlPath, "utf8");
      expect(html).toMatch(/<\/div>\n<h2>Look at these first \(2\)<\/h2><p class="muted">These passed every test/);
      expect(html).toContain("<code>boltons/a.py</code>: f removed");
      // Only reads, in the target repo; test files are left out of the check.
      expect(calls.every((c) => c.opts.cwd === "/nowhere")).toBe(true);
      expect(calls.map((c) => c.cmd[1]).filter((s) => !["diff", "ls-tree", "cat-file", "-I"].includes(s ?? ""))).toEqual([]);
      expect(calls.some((c) => c.cmd.join(" ").includes("tests/test_a.py") && c.cmd[1] !== "diff")).toBe(false);
      expect(calls.find((c) => c.cmd[1] === "diff")?.cmd.slice(-2)).toEqual(["aaaa111^", "aaaa111"]);
    });

    it("lists every attempted item exactly once outside it", async () => {
      const { runner } = repo(TWO);
      const res = await writeReport(runDir, opts({ items: withShas(), runner, modelAllowed: () => false }));
      const md = readFileSync(res.markdownPath, "utf8");
      const rows = (s: string): string[] => s.split("\n").filter((l) => l.startsWith("| NC-")).map((l) => l.split(" | ")[0]?.slice(2) ?? "");
      const outside = md.split("\n## ").filter((s) => !s.startsWith("Look at these first") && !s.startsWith("What it fixed"));
      expect(outside.flatMap(rows).sort()).toEqual(["NC-001", "NC-002", "NC-003", "NC-004", "NC-005", "NC-006", "NC-007"]);
      expect(rows(sectionOf(md, "Look at these first"))).toEqual(["NC-001", "NC-004"]);
    });

    it("has no section and no small print when no merge changed the public API", async () => {
      const { runner } = repo({});
      const res = await writeReport(runDir, opts({ items: withShas().map((i) => (i.id === "NC-003" ? { ...i, mergeSha: "eeee555" } : i)), runner, modelAllowed: () => false }));
      expect(res.facts).toMatchObject({ apiChanges: [], apiUnchecked: 0 });
      const md = readFileSync(res.markdownPath, "utf8");
      expect(md).not.toContain("Look at these first");
      expect(md).not.toContain("checked for public API changes");
      expect(md).not.toContain("changed the public API");
    });

    it("counts merges without a commit as unchecked and never calls git for them", async () => {
      const { runner, calls } = repo(TWO);
      const res = await writeReport(runDir, opts({ items: patched("NC-001", { mergeSha: "--output=/tmp/x" }), runner, modelAllowed: () => false }));
      expect(res.facts.apiUnchecked).toBe(4);
      expect(calls).toEqual([]);
      expect(readFileSync(res.markdownPath, "utf8")).toContain("4 merges weren't checked for public API changes");
    });

    it("counts a check that fails as unchecked", async () => {
      const failing: Py = async () => ({ code: 1, stdout: "", stderr: "SyntaxError", timedOut: false, durationMs: 1 });
      const { runner } = repo(TWO, failing);
      const res = await writeReport(runDir, opts({ items: withShas(), runner, modelAllowed: () => false }));
      expect(res.facts).toMatchObject({ apiChanges: [], apiUnchecked: 4 });
    });

    it("gives up on a slow check after its time, and writes the report anyway", async () => {
      const hanging: Py = () => new Promise(() => undefined);
      const { runner } = repo(TWO, hanging);
      const started = Date.now();
      const res = await writeReport(runDir, opts({ items: withShas(), runner, modelAllowed: () => false, apiCheckMs: 50 }));
      expect(Date.now() - started).toBeLessThan(2000);
      expect(res.facts).toMatchObject({ apiChanges: [], apiUnchecked: 4 });
      expect(readFileSync(res.markdownPath, "utf8")).toContain("4 merges weren't checked");
    });

    it("gives no command more time than is left, and starts none after the time is up", async () => {
      const calls: RunOptions[] = [];
      const slow = async (_cmd: string[], o: RunOptions): Promise<RunResult> => {
        calls.push(o);
        await new Promise((r) => setTimeout(r, 40));
        return ok("");
      };
      const merged = [fact("NC-001", { mergeSha: "aaaa111" }), fact("NC-002", { mergeSha: "bbbb222" })];
      const cfg = { pythonCmd: ["python"], targetDir: "/nowhere", testDir: "tests" };
      expect(await checkPublicApi(merged, { config: cfg, runner: slow, limitMs: 20 })).toEqual({ changes: [], unchecked: 2 });
      await new Promise((r) => setTimeout(r, 100));
      expect(calls).toHaveLength(1);
      expect(calls[0]?.timeoutMs).toBeLessThanOrEqual(20);
    });
  });

  describe("Didn't make it", () => {
    const disputed = fact("NC-021", { state: "SKIPPED", reason: "v", prNumber: 50, dispute: { verifier: "It breaks the loop.", tirion: "The loop still ends." } });
    const plain = fact("NC-022", { state: "SKIPPED", reason: "tests failed (exit 1): boom" });
    const withSkipped = (skipped: ItemFact[]): Facts => ({ ...buildFacts(runDir, items), skipped });

    it("puts the disagreements first, and says once what to do about them", () => {
      const f = withSkipped([plain, disputed, { ...disputed, id: "NC-023", dispute: { verifier: "No.", tirion: "" } }]);
      const section = sectionOf(renderMarkdown(f, templateWords(f)), "Didn't make it");
      expect(section.indexOf(DISAGREE_INTRO)).toBeGreaterThan(0);
      expect(section.indexOf(DISAGREE_INTRO)).toBeLessThan(section.indexOf(SAID_NO_INTRO));
      expect(section).toContain("| Item | The Verifier says | Tirion says | PR |\n");
      expect(section).toContain("| NC-021 | It breaks the loop. | The loop still ends. | #50 |");
      expect(section).toContain("| NC-023 | No. | (no note) | #50 |");
      expect(section.split("npm run requeue")).toHaveLength(3);
      expect(section).toContain("give the crew another try: `npm run requeue -- NC-021 NC-023`\n\nSonarQube or a check said no.");
      expect(section).toContain("| NC-022 | tests failed (exit 1): boom | Decide whether");
      expect(section).toMatch(/^Didn't make it \(3\), and why\n/);
      const html = renderHtml(f, templateWords(f));
      expect(html).toContain("<th>The Verifier says</th><th>Tirion says</th><th>PR</th></tr>");
      expect(html).toContain('give the crew another try: <code class="cmd">npm run requeue -- <span class="id">NC-021</span> <span class="id">NC-023</span></code></p>');
      expect(html.indexOf(DISAGREE_INTRO)).toBeLessThan(html.indexOf(SAID_NO_INTRO));
    });

    it("shows each group alone", () => {
      const only = withSkipped([disputed]);
      const a = sectionOf(renderMarkdown(only, templateWords(only)), "Didn't make it");
      expect(a).toContain(DISAGREE_INTRO);
      expect(a).not.toContain(SAID_NO_INTRO);
      const other = withSkipped([plain]);
      const b = sectionOf(renderMarkdown(other, templateWords(other)), "Didn't make it");
      expect(b).toContain(`${SAID_NO_INTRO}\n\n| Item | What went wrong | What a person should do |`);
      expect(b).not.toContain(DISAGREE_INTRO);
      expect(renderHtml(other, templateWords(other))).not.toContain("The Verifier says");
    });
  });

  describe("the merged table", () => {
    const withMerged = (n: number): Facts => {
      const merged = Array.from({ length: n }, (_, i) => fact(`NC-${100 + i}`));
      return { ...buildFacts(runDir, items), merged, mergeCheck: { confirmed: n, left: 0, unverified: 0 } };
    };

    it.each([
      [10, "<details open>", "<details open>"],
      [11, "<details>", "<details>"],
    ])("with %i merges goes in %s, in Markdown and HTML", (n, md, html) => {
      const f = withMerged(n);
      const section = sectionOf(renderMarkdown(f, templateWords(f)), "Merged");
      expect(section).toMatch(new RegExp(`^Merged \\(${n}\\)\\n\\n${md}\\n<summary>All ${n} merged fixes</summary>\\n\\n\\| Item \\| What changed`));
      expect(section).toContain(`| NC-${99 + n} | t | - | 1 |\n\n</details>`);
      expect(renderHtml(f, templateWords(f))).toContain(`<h2>Merged (${n})</h2>${html}<summary>All ${n} merged fixes</summary><table>`);
    });

    it("has no details without merges, and says 'the one' for one", () => {
      const none = withMerged(0);
      expect(sectionOf(renderMarkdown(none, templateWords(none)), "Merged")).toBe("Merged (0)\nNothing merged tonight.\n");
      const one = withMerged(1);
      expect(renderMarkdown(one, templateWords(one))).toContain("<summary>The one merged fix</summary>");
    });
  });

  describe("links", () => {
    it("point to reportBaseUrl when it is set, and stay relative when it isn't", () => {
      const f = buildFacts(runDir, items);
      const w = templateWords(f);
      const base = `https://nc.example.org/runs/${RUN_ID}`;
      expect(renderMarkdown(f, w, { replay: true, baseUrl: "https://nc.example.org/runs//" })).toContain(
        `\n\n[Watch the night](${base}/REPLAY.html) · [Open this report as a page](${base}/MORNING_REPORT.html)\n\n## Crew notes`,
      );
      expect(renderMarkdown(f, w, { baseUrl: "https://nc.example.org/runs" })).toContain(`\n\n[Open this report as a page](${base}/MORNING_REPORT.html)\n\n`);
      const plain = renderMarkdown(f, w, { replay: true });
      expect(plain).toContain("\n\n[Watch the night](REPLAY.html)\n\n## Crew notes");
      expect(plain).not.toContain("Open this report as a page");
      expect(renderMarkdown(f, w, { replay: true, issue: true })).not.toContain("Watch the night");
      expect(renderHtml(f, w, true)).toContain('<a href="REPLAY.html">Watch the night</a>');
    });

    it("come from the config in the written report", async () => {
      const res = await writeReport(runDir, opts({ config: config({ reportBaseUrl: "https://nc.example.org" }), modelAllowed: () => false }));
      expect(readFileSync(res.markdownPath, "utf8")).toContain(`[Open this report as a page](https://nc.example.org/${RUN_ID}/MORNING_REPORT.html)`);
      expect(readFileSync(res.htmlPath, "utf8")).not.toContain("nc.example.org");
    });
  });
});

