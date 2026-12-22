/**
 * Reporter (SPEC 5.5 and 8.3), the Omega role `reporter`: heartbeats, hourly metrics, and the morning report.
 * Every number is computed here from `run.log.jsonl`, `metrics.jsonl` and the items. One batched model call per report
 * writes only words ("what changed", "what a person should do", crew notes); any number it invents sends that text back
 * to the template.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { z } from "zod";
import { DEFAULT_CONFIG_PATH, loadConfig, type CrewConfig } from "../lib/config.js";
import { run } from "../lib/exec.js";
import { GitHub } from "../lib/github.js";
import { RunLog } from "../lib/log.js";
import { mask } from "../lib/mask.js";
import { callStructured, reporterProviderFromModel, type AgentSpec, type ProviderFromModel } from "../lib/omega.js";
import { CrewStateStore, readJson } from "../lib/state.js";
import { hms, localDate, minutesBetween, nowIso } from "../lib/time.js";
import type { Runner } from "../lib/tirion.js";
import type { CrewState, ItemState, LogEvent, MetricsSnapshot, WorkItem } from "../lib/types.js";
import { originOf, recordMetrics, type ScanOptions } from "./scout.js";

export const REPORT_MD = "MORNING_REPORT.md";
export const REPORT_HTML = "MORNING_REPORT.html";
/** Hourly metrics: a snapshot is taken when the last one is at least this old. */
export const METRICS_EVERY_MINUTES = 60;
export const UP_NEXT = 10;
/** Checks that fail on every target PR for a GitHub runner reason (docs/TARGET_NOTES.md); mentioned once. */
export const KNOWN_RUNNER_CHECKS: readonly string[] = ["3.8", "3.9"];
export const DISCORD_ENV = "DISCORD_WEBHOOK_URL";
const DISCORD_MAX_CHARS = 1900;
const WORDS_MAX_CHARS = 240;
const MAX_HOURS = 48;
const RUN_ID = /^\d{4}-\d{2}-\d{2}-\d{4}$/;
/** Events the Reporter itself writes after the run; they never move the run's start or end. */
const REPORT_EVENTS: ReadonlySet<string> = new Set(["report_written", "report_posted", "report_post_failed", "discord_posted", "discord_failed"]);

// ---- heartbeat and hourly metrics ----

export interface HeartbeatCtx {
  config: Pick<CrewConfig, "timezone">;
  now: () => Date;
  crew: Pick<CrewStateStore, "update">;
  items: { get(id: string): WorkItem | undefined };
  log: Pick<RunLog, "event">;
}

/** One heartbeat: `lastHeartbeat` in crew.json plus a `heartbeat` event with the current item and state. */
export function heartbeat(ctx: HeartbeatCtx): void {
  const state = ctx.crew.update({ lastHeartbeat: nowIso(ctx.config.timezone, ctx.now()) });
  const item = state.currentItemId === undefined ? undefined : ctx.items.get(state.currentItemId);
  const msg = item ? `Working on ${item.id} at ${item.state}.` : "Idle between items.";
  ctx.log.event("reporter", "heartbeat", msg, item ? { item: item.id, data: { state: item.state } } : {});
}

function jsonLines(file: string): unknown[] {
  if (!existsSync(file)) return [];
  const out: unknown[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // A line cut short by a crash: skip it.
    }
  }
  return out;
}

const hasString = (v: unknown, key: string): boolean => typeof v === "object" && v !== null && typeof (v as Record<string, unknown>)[key] === "string";

export function readEvents(runDir: string): LogEvent[] {
  return jsonLines(join(runDir, "run.log.jsonl")).filter((v) => hasString(v, "ts") && hasString(v, "event")) as LogEvent[];
}

export function readMetrics(runDir: string): MetricsSnapshot[] {
  return jsonLines(join(runDir, "metrics.jsonl")).filter((v) => hasString(v, "ts")) as MetricsSnapshot[];
}

/** True when the run has no metrics snapshot yet, or the last one is at least an hour old. */
export function metricsDue(runDir: string, nowTs: string): boolean {
  const last = readMetrics(runDir).at(-1)?.ts;
  return last === undefined || minutesBetween(last, nowTs) >= METRICS_EVERY_MINUTES;
}

/** Hourly metrics through the Scout's snapshot. Never throws: a failure is logged and the night goes on. */
export async function hourlyMetrics(opts: ScanOptions & { runDir: string }): Promise<MetricsSnapshot | null> {
  const nowTs = nowIso(opts.config.timezone, (opts.now ?? (() => new Date()))());
  if (!metricsDue(opts.runDir, nowTs)) return null;
  try {
    return await recordMetrics(opts, opts.runDir);
  } catch (err) {
    opts.log?.event("reporter", "error", `Hourly metrics failed: ${errorText(err)}`);
    return null;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---- facts ----

export interface ItemFact {
  id: string;
  /** `retry of NC-060` or `left over from NC-055`, when the item continues an older one. */
  origin?: string;
  title: string;
  kind: WorkItem["kind"];
  rule?: string;
  state: ItemState;
  prNumber?: number;
  prUrl?: string;
  /** Tirion runs this run (at least 1). */
  tries: number;
  costUsd: number;
  reason?: string;
  mergedAt?: string;
  fixMinutes?: number;
}

export interface Restart {
  stoppedAt: string;
  resumedAt: string;
  seconds: number;
}

export interface HourBar {
  hour: string;
  merged: number;
}

export interface Change {
  first: number | null;
  last: number | null;
}

export interface Facts {
  runId: string;
  dryRun: boolean;
  ended: boolean;
  start: string;
  end: string;
  durationMinutes: number;
  restarts: Restart[];
  spentUsd: number;
  budgetUsd: number | null;
  quotaWaits: number;
  quotaWaitMinutes: number;
  attempted: number;
  merged: ItemFact[];
  skipped: ItemFact[];
  needsPerson: ItemFact[];
  open: ItemFact[];
  /** Attempted ids that items.json doesn't know. */
  missing: string[];
  /** Findings the Scout set aside for a person when it queued them (never attempted). */
  setAside: ItemFact[];
  consistent: boolean;
  openIssues: Change | null;
  coverage: Change | null;
  gate: MetricsSnapshot["qualityGate"] | null;
  hours: HourBar[];
  longestFix: { id: string; minutes: number } | null;
  cheapestFix: { id: string; usd: number } | null;
  rejections: number;
  newFindings: number;
  omegaNewRuns: number;
  gateWarnings: number;
  warnedChecks: string[];
  upNext: ItemFact[];
}

export interface FactOptions {
  budgetUsd?: number;
  timezone?: string;
  now?: () => Date;
}

const countOf = (events: readonly LogEvent[], name: string): number => events.filter((e) => e.event === name).length;

function numberIn(data: LogEvent["data"], key: string): number {
  const v = data?.[key];
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Item ids in order of first appearance, from every event not written by the Scout. */
function attemptedIds(events: readonly LogEvent[]): Map<string, string> {
  const firstSeen = new Map<string, string>();
  for (const e of events) {
    if (e.item !== undefined && e.agent !== "scout" && !firstSeen.has(e.item)) firstSeen.set(e.item, e.ts);
  }
  return firstSeen;
}

/** The last element matching `pred` (ES2022 has no `findLast`). */
function lastOf<T>(list: readonly T[], pred: (v: T) => boolean): T | undefined {
  for (let i = list.length - 1; i >= 0; i--) {
    const v = list[i];
    if (v !== undefined && pred(v)) return v;
  }
  return undefined;
}

function mergedAtOf(item: WorkItem, events: readonly LogEvent[]): string | undefined {
  const fromHistory = lastOf(item.history, (h) => h.to === "MERGED")?.ts;
  return fromHistory ?? lastOf(events, (e) => e.item === item.id && e.event === "merged")?.ts;
}

function reasonOf(item: WorkItem): string | undefined {
  if (item.state === "SKIPPED") return item.skipReason ?? item.lastFailure;
  if (item.state === "NEEDS_PERSON") return item.needsPersonReason ?? item.lastFailure;
  if (isMerged(item.state)) return undefined;
  return `Still at ${item.state} when the run ended${item.lastFailure ? ` (last problem: ${item.lastFailure})` : ""}`;
}

const isMerged = (state: ItemState): boolean => state === "MERGED" || state === "VERIFIED";

function toFact(item: WorkItem, events: readonly LogEvent[], firstSeen?: string): ItemFact {
  const starts = events.filter((e) => e.item === item.id && e.event === "tirion_start").length;
  const fact: ItemFact = {
    id: item.id,
    title: item.title,
    kind: item.kind,
    state: item.state,
    tries: starts > 0 ? starts : Math.max(1, item.attempts),
    costUsd: item.costUsd,
  };
  const origin = originOf(item);
  if (origin !== undefined) fact.origin = origin;
  if (item.rule !== undefined) fact.rule = item.rule;
  if (item.prNumber !== undefined) fact.prNumber = item.prNumber;
  if (item.prUrl !== undefined) fact.prUrl = item.prUrl;
  const reason = reasonOf(item);
  if (reason !== undefined) fact.reason = reason;
  const mergedAt = isMerged(item.state) ? mergedAtOf(item, events) : undefined;
  if (mergedAt !== undefined) {
    fact.mergedAt = mergedAt;
    if (firstSeen !== undefined) fact.fixMinutes = Math.max(0, Math.round(minutesBetween(firstSeen, mergedAt)));
  }
  return fact;
}

function restartsOf(events: readonly LogEvent[]): Restart[] {
  const out: Restart[] = [];
  events.forEach((e, i) => {
    if (e.event !== "restart_detected") return;
    const stoppedAt = events[i - 1]?.ts ?? e.ts;
    const later = events.slice(i + 1);
    const nextRestart = later.findIndex((x) => x.event === "restart_detected");
    const window = nextRestart === -1 ? later : later.slice(0, nextRestart);
    const resumedAt = window.find((x) => x.event === "resume")?.ts ?? e.ts;
    out.push({ stoppedAt, resumedAt, seconds: Math.max(0, Math.round(minutesBetween(stoppedAt, resumedAt) * 60)) });
  });
  return out;
}

/** Minutes spent waiting for the Claude plan quota, counted up to the run's end. */
function quotaWait(events: readonly LogEvent[], end: string): number {
  const endMs = Date.parse(end);
  let ms = 0;
  for (const e of events.filter((x) => x.event === "tirion_quota")) {
    const resumeAt = e.data?.resumeAt;
    const until = typeof resumeAt === "string" ? Math.min(Date.parse(resumeAt), endMs) : endMs;
    ms += Math.max(0, until - Date.parse(e.ts));
  }
  return Math.round(ms / 60_000);
}

/** Minutes east of UTC in an ISO timestamp's offset (`Z` is 0). */
export function offsetMinutes(iso: string): number {
  if (iso.endsWith("Z")) return 0;
  const sign = iso.at(-6) === "-" ? -1 : 1;
  return sign * (Number(iso.slice(-5, -3)) * 60 + Number(iso.slice(-2)));
}

const hourKey = (ms: number, offset: number): number => Math.floor((ms + offset * 60_000) / 3_600_000);

/** Merged items per local hour, every hour from the run's start to its end. */
function hourBars(start: string, end: string, merged: readonly ItemFact[]): HourBar[] {
  const offset = offsetMinutes(start);
  const first = hourKey(Date.parse(start), offset);
  const last = Math.max(first, Math.min(hourKey(Date.parse(end), offset), first + MAX_HOURS - 1));
  const counts = new Map<number, number>();
  for (const m of merged) {
    if (m.mergedAt === undefined) continue;
    const key = Math.min(last, Math.max(first, hourKey(Date.parse(m.mergedAt), offset)));
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const bars: HourBar[] = [];
  for (let key = first; key <= last; key++) {
    bars.push({ hour: String(((key % 24) + 24) % 24).padStart(2, "0"), merged: counts.get(key) ?? 0 });
  }
  return bars;
}

function changeOf(snaps: readonly MetricsSnapshot[], pick: (s: MetricsSnapshot) => number | null): Change | null {
  const first = snaps[0];
  const last = snaps.at(-1);
  if (!first || !last) return null;
  return { first: pick(first), last: pick(last) };
}

function extremes(merged: readonly ItemFact[]): Pick<Facts, "longestFix" | "cheapestFix"> {
  let longestFix: Facts["longestFix"] = null;
  let cheapestFix: Facts["cheapestFix"] = null;
  for (const m of merged) {
    if (m.fixMinutes !== undefined && (longestFix === null || m.fixMinutes > longestFix.minutes)) longestFix = { id: m.id, minutes: m.fixMinutes };
    if (cheapestFix === null || m.costUsd < cheapestFix.usd) cheapestFix = { id: m.id, usd: m.costUsd };
  }
  return { longestFix, cheapestFix };
}

function warnedChecksOf(events: readonly LogEvent[]): string[] {
  const checks = new Set<string>();
  for (const e of events.filter((x) => x.event === "gate_warning")) {
    const list = e.data?.checks;
    if (Array.isArray(list)) for (const c of list) if (typeof c === "string") checks.add(c);
  }
  return [...checks].sort((a, b) => a.localeCompare(b));
}

function setAsideOf(events: readonly LogEvent[], byId: ReadonlyMap<string, WorkItem>, attempted: ReadonlyMap<string, string>): ItemFact[] {
  const ids = events
    .filter((e) => e.event === "item_added" && e.data?.state === "NEEDS_PERSON" && e.item !== undefined && !attempted.has(e.item))
    .map((e) => e.item ?? "");
  return [...new Set(ids)].flatMap((id) => {
    const item = byId.get(id);
    return item ? [toFact(item, events)] : [];
  });
}

function upNextOf(items: readonly WorkItem[]): WorkItem[] {
  return items
    .filter((i) => i.state === "QUEUED")
    .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))
    .slice(0, UP_NEXT);
}

interface Sorted {
  merged: ItemFact[];
  skipped: ItemFact[];
  needsPerson: ItemFact[];
  open: ItemFact[];
  missing: string[];
}

function sortAttempted(events: readonly LogEvent[], byId: ReadonlyMap<string, WorkItem>, attempted: ReadonlyMap<string, string>): Sorted {
  const out: Sorted = { merged: [], skipped: [], needsPerson: [], open: [], missing: [] };
  for (const [id, firstSeen] of attempted) {
    const item = byId.get(id);
    if (!item) {
      out.missing.push(id);
      continue;
    }
    const fact = toFact(item, events, firstSeen);
    if (isMerged(item.state)) out.merged.push(fact);
    else if (item.state === "SKIPPED") out.skipped.push(fact);
    else if (item.state === "NEEDS_PERSON") out.needsPerson.push(fact);
    else out.open.push(fact);
  }
  return out;
}

/** Every number in the morning report, from the run's log and metrics plus the work items. */
export function buildFacts(runDir: string, items: readonly WorkItem[], opts: FactOptions = {}): Facts {
  const events = readEvents(runDir).filter((e) => !REPORT_EVENTS.has(e.event));
  const snaps = readMetrics(runDir);
  const fallback = nowIso(opts.timezone, (opts.now ?? (() => new Date()))());
  const runStart = events.find((e) => e.event === "run_start");
  const runEnd = lastOf(events, (e) => e.event === "run_end");
  const start = runStart?.ts ?? events[0]?.ts ?? fallback;
  const end = runEnd?.ts ?? events.at(-1)?.ts ?? start;
  const byId = new Map(items.map((i) => [i.id, i]));
  const attempted = attemptedIds(events);
  const sorted = sortAttempted(events, byId, attempted);
  const spent = events.filter((e) => e.event === "tirion_end").reduce((sum, e) => sum + numberIn(e.data, "costUsd"), 0);
  const bucketed = sorted.merged.length + sorted.skipped.length + sorted.needsPerson.length + sorted.open.length;
  return {
    runId: events[0]?.run ?? basename(runDir),
    dryRun: runStart?.data?.dryRun === true,
    ended: runEnd !== undefined,
    start,
    end,
    durationMinutes: Math.max(0, Math.round(minutesBetween(start, end))),
    restarts: restartsOf(events),
    spentUsd: Math.round(spent * 100) / 100,
    budgetUsd: opts.budgetUsd !== undefined && opts.budgetUsd > 0 ? opts.budgetUsd : null,
    quotaWaits: countOf(events, "tirion_quota"),
    quotaWaitMinutes: quotaWait(events, end),
    attempted: attempted.size,
    ...sorted,
    setAside: setAsideOf(events, byId, attempted),
    consistent: bucketed === attempted.size,
    openIssues: changeOf(snaps, (s) => s.openIssues),
    coverage: changeOf(snaps, (s) => s.coverage),
    gate: snaps.at(-1)?.qualityGate ?? null,
    hours: hourBars(start, end, sorted.merged),
    ...extremes(sorted.merged),
    rejections: countOf(events, "gate_fail"),
    // A leftover isn't a new finding: a merged item already had it.
    newFindings: events.filter((e) => e.event === "item_added" && e.data?.leftoverFrom === undefined).length,
    omegaNewRuns: countOf(events, "omega_new_run"),
    gateWarnings: countOf(events, "gate_warning"),
    warnedChecks: warnedChecksOf(events),
    upNext: upNextOf(items).map((i) => toFact(i, events)),
  };
}

// ---- words: one batched model call, template text as the fallback ----

export interface CrewNotes {
  scout: string;
  gatekeeper: string;
  builder: string;
}

export interface Words {
  /** Merged item id → what changed. */
  changed: Map<string, string>;
  /** Failed item id → what a person should do. */
  todo: Map<string, string>;
  notes: CrewNotes;
  /** "model" when at least one text came from the model. */
  source: "model" | "template";
  /** Model texts replaced by template text (invented number, unknown id, empty). */
  rejected: number;
}

const line = z.object({
  id: z.string().describe("An item id exactly as given in the facts, e.g. NC-014"),
  text: z.string().describe("The text for that item"),
});

/** An `{ "NC-001": "text" }` object, which models sometimes send, read as `[{ id, text }]`. */
function asLines(value: unknown): unknown {
  if (Array.isArray(value) || typeof value !== "object" || value === null) return value;
  return Object.entries(value).map(([id, text]) => ({ id, text }));
}

const lines = (what: string) => z.preprocess(asLines, z.array(line)).describe(what);

export const wordsSchema = z.object({
  changed: lines("One entry per id in answerFor.changed: what changed in the code"),
  todo: lines("One entry per id in answerFor.todo: what a person should do next"),
  notes: z.object({ scout: z.string(), gatekeeper: z.string(), builder: z.string() }),
});
export type ModelWords = z.infer<typeof wordsSchema>;

export const REPORTER_INSTRUCTIONS = [
  "You write the words of Night Crew's morning report. Night Crew is a team of agents that fixed SonarQube findings overnight.",
  "You get the night's facts as JSON. Answer with JSON only, no markdown:",
  '{"changed":[{"id":"NC-001","text":"..."}],"todo":[{"id":"NC-002","text":"..."}],"notes":{"scout":"...","gatekeeper":"...","builder":"..."}}',
  "changed: an array with exactly one {id, text} entry for EVERY id listed in answerFor.changed (the merged items), using",
  "those exact ids, saying in plain words what changed in the code (at most 12 words). Never leave it empty when ids are listed.",
  "todo: an array with exactly one {id, text} entry for EVERY id listed in answerFor.todo (the failed items), using those",
  "exact ids, saying what a person should do next (at most 16 words).",
  "notes: one short sentence each, in the voice of the Scout, the Gatekeeper and the Builder, light and friendly.",
  "Use only numbers that appear in the facts. Never invent, round or compute a number. Be honest about failures.",
].join("\n");

function failed(facts: Facts): ItemFact[] {
  return [...facts.skipped, ...facts.open, ...facts.needsPerson];
}

/** The facts the model sees, and nothing else. */
export function modelInput(facts: Facts): string {
  return JSON.stringify({
    answerFor: { changed: facts.merged.map((m) => m.id), todo: failed(facts).map((f) => f.id) },
    night: { start: hm(facts.start), end: hm(facts.end), minutes: facts.durationMinutes, dryRun: facts.dryRun, restarts: facts.restarts.length },
    headline: {
      merged: facts.merged.length,
      didntMakeIt: facts.skipped.length + facts.open.length,
      needsPerson: facts.needsPerson.length,
      openIssues: facts.openIssues,
      coverage: facts.coverage,
      gateOnMain: facts.gate,
    },
    merged: facts.merged.map((m) => ({ id: m.id, title: m.title, rule: m.rule ?? m.kind, tries: m.tries })),
    needsAction: failed(facts).map((f) => ({ id: f.id, title: f.title, rule: f.rule ?? f.kind, state: f.state, reason: f.reason ?? "" })),
    crew: {
      newFindings: facts.newFindings,
      rejections: facts.rejections,
      longestFix: facts.longestFix,
      cheapestFixUsd: facts.cheapestFix ? money(facts.cheapestFix.usd) : null,
      quotaWaitMinutes: facts.quotaWaitMinutes,
    },
  });
}

const digitRuns = (text: string): string[] => text.match(/\d+/g) ?? [];

/** True when `text` holds a number that isn't among `allowed` (the digit runs of the facts). */
export function inventsNumber(text: string, allowed: ReadonlySet<string>): boolean {
  return digitRuns(text).some((d) => !allowed.has(d));
}

/** One line of plain text, safe inside a Markdown table cell. */
export function oneLine(text: string): string {
  return text
    .split("\n")
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .join(" ")
    .replaceAll("|", "/");
}

const TODO_HINTS: ReadonlyArray<[string, string]> = [
  ["test", "Run the tests on the branch and decide whether the fix or the test is wrong."],
  ["verifier", "Read the Verifier's reasons and fix it by hand if the change is still wanted."],
  ["closed", "Nothing, unless the PR was closed by mistake."],
  ["sonarqube", "Open the PR's SonarQube findings and fix them by hand, or add the rule to skipRules."],
  ["check", "Look at the failing check on the PR and fix it by hand, or add the rule to skipRules."],
];

export function templateTodo(fact: ItemFact): string {
  if (fact.state === "NEEDS_PERSON") return "Review the finding in SonarQube and decide by hand; the crew never marks it safe.";
  if (fact.state !== "SKIPPED") return "Nothing yet: the next run picks it up where it stopped.";
  const reason = (fact.reason ?? "").toLowerCase();
  return TODO_HINTS.find(([key]) => reason.includes(key))?.[1] ?? "Look at the finding and fix it by hand, or add the rule to skipRules.";
}

function templateNotes(facts: Facts): CrewNotes {
  const issues = facts.openIssues ? ` Open issues ${num(facts.openIssues.first)} → ${num(facts.openIssues.last)}.` : "";
  const turnedAway = facts.rejections === 1 ? "1 change" : `${facts.rejections} changes`;
  return {
    scout: `Found ${facts.newFindings} new ${facts.newFindings === 1 ? "finding" : "findings"} tonight.${issues}`,
    gatekeeper:
      facts.rejections > 0 ? `Turned away ${turnedAway}. Nothing got past SonarQube.` : "Turned nothing away tonight. Nothing got past SonarQube.",
    builder:
      facts.longestFix && facts.cheapestFix
        ? `Longest fix ${facts.longestFix.minutes} min (${facts.longestFix.id}). Cheapest fix ${money(facts.cheapestFix.usd)}.`
        : "No fix made it to main tonight. Fresh start next run.",
  };
}

export function templateWords(facts: Facts): Words {
  return {
    changed: new Map(facts.merged.map((m) => [m.id, oneLine(m.title)])),
    todo: new Map(failed(facts).map((f) => [f.id, templateTodo(f)])),
    notes: templateNotes(facts),
    source: "template",
    rejected: 0,
  };
}

/** Take each model text that passes the checks; everything else stays template text. */
export function mergeWords(facts: Facts, answer: ModelWords, allowed: ReadonlySet<string>): Words {
  const words = templateWords(facts);
  let used = 0;
  const accept = (text: string): string | null => {
    const clean = oneLine(text);
    if (clean === "" || clean.length > WORDS_MAX_CHARS || inventsNumber(clean, allowed)) {
      words.rejected++;
      return null;
    }
    used++;
    return clean;
  };
  const fill = (target: Map<string, string>, lines: ModelWords["changed"]): void => {
    for (const l of lines) {
      if (!target.has(l.id)) words.rejected++;
      else target.set(l.id, accept(l.text) ?? (target.get(l.id) ?? ""));
    }
  };
  fill(words.changed, answer.changed);
  fill(words.todo, answer.todo);
  for (const who of ["scout", "gatekeeper", "builder"] as const) words.notes[who] = accept(answer.notes[who]) ?? words.notes[who];
  words.source = used > 0 ? "model" : "template";
  return words;
}

export interface WordOptions {
  model: string;
  providerFromModel?: ProviderFromModel;
  /** False at the Reporter's call cap (`maxReporterCalls`): template text without a call. */
  modelAllowed?: () => boolean;
  /** Called once per model call with its tokens, to count it against the caps. */
  onModelCall?: (tokens: number) => void;
}

/** At most one model call: the batched words for the whole report. Never throws. */
export async function reportWords(facts: Facts, opts: WordOptions): Promise<{ words: Words; note: string }> {
  if (opts.modelAllowed && !opts.modelAllowed()) return { words: templateWords(facts), note: "model call cap reached" };
  const input = modelInput(facts);
  const spec: AgentSpec = { id: "reporter", description: "Heartbeats, hourly metrics, morning report", instructions: REPORTER_INSTRUCTIONS, model: opts.model };
  const res = await callStructured(spec, input, wordsSchema, opts.providerFromModel ?? reporterProviderFromModel);
  opts.onModelCall?.(res.tokens);
  if (!res.ok) return { words: templateWords(facts), note: res.error };
  const words = mergeWords(facts, res.value, new Set(digitRuns(input)));
  return { words, note: words.rejected > 0 ? `${words.rejected} model text(s) replaced by template text` : "" };
}

// ---- formatting ----

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export const hm = (iso: string): string => hms(iso).slice(0, 5);
export const money = (usd: number): string => `$${usd.toFixed(2)}`;
const num = (n: number | null): string => (n === null ? "n/a" : String(n));
const pct = (n: number | null): string => (n === null ? "n/a" : `${n}%`);
const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

function dayLabel(iso: string): { month: string; day: number } {
  const [, month, day] = localDate(iso).split("-").map(Number);
  return { month: MONTHS[(month ?? 1) - 1] ?? "", day: day ?? 0 };
}

/** "night of Dec 20 to 21", "night of Dec 31 to Jan 1", or "night of Dec 20". */
export function nightLabel(start: string, end: string): string {
  const a = dayLabel(start);
  const b = dayLabel(end);
  if (localDate(start) === localDate(end)) return `night of ${a.month} ${a.day}`;
  return a.month === b.month ? `night of ${a.month} ${a.day} to ${b.day}` : `night of ${a.month} ${a.day} to ${b.month} ${b.day}`;
}

/** "7 h 49 min", "49 min". */
export function duration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h} h ${m} min` : `${m} min`;
}

const seconds = (s: number): string => (s < 120 ? `${s} s` : duration(Math.round(s / 60)));

function restartText(restarts: readonly Restart[]): string {
  if (restarts.length === 0) return "no restarts";
  const each = restarts.map((r) => `${hm(r.stoppedAt)}, resumed in ${seconds(r.seconds)}`);
  return restarts.length === 1 ? `1 restart at ${each[0] ?? ""}` : `${restarts.length} restarts (at ${each.join("; at ")})`;
}

function spendText(facts: Facts): string {
  const of = facts.budgetUsd === null ? "" : ` of ${money(facts.budgetUsd)}`;
  return `spent ${money(facts.spentUsd)}${of} (Tirion's estimate, covered by the Claude plan)`;
}

export function titleLine(facts: Facts): string {
  return `# Night Crew morning report · ${nightLabel(facts.start, facts.end)}${facts.dryRun ? " (dry run)" : ""}`;
}

export function runLine(facts: Facts): string {
  const parts = [`Ran ${hm(facts.start)} to ${hm(facts.end)} (${duration(facts.durationMinutes)})`];
  if (!facts.ended) parts[0] += ", no run_end yet: still running or stopped hard";
  parts.push(restartText(facts.restarts), spendText(facts));
  if (facts.quotaWaits > 0) parts.push(`waited ${duration(facts.quotaWaitMinutes)} for the Claude plan quota`);
  return parts.join(" · ");
}

const GATE_WORDS: Record<MetricsSnapshot["qualityGate"], string> = { OK: "passed", ERROR: "failed", NONE: "no gate" };

export function headline(facts: Facts): string {
  const parts = [`${plural(facts.merged.length, "fix", "fixes")} merged.`];
  if (facts.openIssues) parts.push(`Open issues ${num(facts.openIssues.first)} → ${num(facts.openIssues.last)}.`);
  if (facts.coverage) parts.push(`Coverage ${pct(facts.coverage.first)} → ${pct(facts.coverage.last)}.`);
  parts.push(`Gate on main: ${facts.gate === null ? "not measured" : GATE_WORDS[facts.gate]}.`);
  const rest = [
    `${facts.skipped.length + facts.open.length} didn't make it`,
    `${facts.needsPerson.length} need a person`,
    `${facts.open.length} still open`,
  ];
  parts.push(`Of ${plural(facts.attempted, "item", "items")} tried: ${rest.join(", ")}.`);
  return parts.join(" ");
}

export function consistencyWarning(facts: Facts): string | null {
  if (facts.consistent) return null;
  const sum = facts.merged.length + facts.skipped.length + facts.needsPerson.length + facts.open.length;
  const missing = facts.missing.length > 0 ? ` Not in items.json: ${facts.missing.join(", ")}.` : "";
  return `> ⚠️ Counts don't add up: merged + skipped + needs a person + still open = ${sum}, but ${facts.attempted} items were attempted.${missing}`;
}

export function hourBarsLine(hours: readonly HourBar[]): string {
  if (hours.length === 0) return "No hours recorded.";
  return hours.map((h) => `${h.hour}h ${"█".repeat(h.merged) || "·"} ${h.merged}`).join("   ");
}

const prLink = (f: ItemFact): string => (f.prNumber === undefined ? "-" : f.prUrl ? `[#${f.prNumber}](${f.prUrl})` : `#${f.prNumber}`);

/** Notes the report states once: the known runner failures and Omega's fresh runs. */
export function housekeeping(facts: Facts): string[] {
  const out: string[] = [];
  const known = facts.warnedChecks.filter((c) => KNOWN_RUNNER_CHECKS.includes(c));
  const other = facts.warnedChecks.filter((c) => !KNOWN_RUNNER_CHECKS.includes(c));
  if (known.length > 0) {
    out.push(
      `Known: checks ${known.join(" and ")} fail on every PR at \`actions/setup-python\` because GitHub's runner no longer installs those Pythons ` +
        `(docs/TARGET_NOTES.md). Not caused by the fixes, and not required for merging.`,
    );
  }
  if (other.length > 0) out.push(`Other non-blocking checks that warned: ${other.join(", ")} (${plural(facts.gateWarnings, "gate warning", "gate warnings")} in all).`);
  if (facts.omegaNewRuns > 0) out.push(`Omega started ${plural(facts.omegaNewRuns, "fresh item run", "fresh item runs")} after an indeterminate step.`);
  return out;
}

function table(header: string[], rows: string[][]): string[] {
  return [`| ${header.join(" | ")} |`, `| ${header.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.join(" | ")} |`)];
}

const todoOf = (words: Words, f: ItemFact): string => words.todo.get(f.id) ?? templateTodo(f);
/** The id, with the older item it continues: `NC-168 (retry of NC-060)`. */
const idText = (f: ItemFact): string => (f.origin === undefined ? f.id : `${f.id} (${f.origin})`);
const reasonText = (f: ItemFact): string => oneLine(f.reason ?? "no reason recorded");

function mergedSection(facts: Facts, words: Words): string[] {
  const head = `## Merged (${facts.merged.length})`;
  if (facts.merged.length === 0) return [head, "Nothing merged tonight."];
  const rows = facts.merged.map((m) => [idText(m), words.changed.get(m.id) ?? oneLine(m.title), prLink(m), String(m.tries)]);
  return [head, ...table(["Item", "What changed", "PR", "Tries"], rows)];
}

/** `Still in flight when the run ended: NC-015 at GATE_PASSED, PR #10.`, or null when no item is. */
export function inFlightLine(open: readonly ItemFact[], link: (f: ItemFact) => string, text: (s: string) => string = (s) => s): string | null {
  if (open.length === 0) return null;
  const parts = open.map((f) => `${text(f.id)} at ${text(f.state)}, ${f.prNumber === undefined ? "no PR yet" : `PR ${link(f)}`}`);
  return `Still in flight when the run ended: ${parts.join("; ")}.`;
}

function didntSection(facts: Facts, words: Words): string[] {
  const list = [...facts.skipped, ...facts.open];
  const head = `## Didn't make it (${list.length}), and why`;
  if (list.length === 0) return [head, "Everything the crew tried made it."];
  const rows = list.map((f) => [idText(f), reasonText(f), todoOf(words, f)]);
  const inFlight = inFlightLine(facts.open, prLink);
  return [head, ...table(["Item", "What went wrong", "What a person should do"], rows), ...(inFlight ? ["", inFlight] : [])];
}

function needsSection(facts: Facts, words: Words): string[] {
  const out = [`## Needs a person (${facts.needsPerson.length})`, "Security hotspots and findings that look like false alarms, with reasons. Not marked safe."];
  if (facts.needsPerson.length > 0) {
    out.push("", ...table(["Item", "Why", "What a person should do"], facts.needsPerson.map((f) => [idText(f), reasonText(f), todoOf(words, f)])));
  }
  if (facts.setAside.length > 0) {
    out.push("", `The Scout also set aside ${facts.setAside.length} new ${facts.setAside.length === 1 ? "finding" : "findings"} for a person: ${facts.setAside.map((f) => `${f.id} (${f.origin === undefined ? "" : `${f.origin}: `}${reasonText(f)})`).join("; ")}.`);
  }
  return out;
}

function upNextSection(facts: Facts): string[] {
  const head = "## Up next tonight";
  if (facts.upNext.length === 0) return [head, "The queue is empty: the Scout looks again when the next run starts."];
  return [head, `The next ${facts.upNext.length} items in the queue:`, ...facts.upNext.map((f) => `- ${idText(f)} · ${f.rule ?? f.kind} · ${oneLine(f.title)}`)];
}

/** `MORNING_REPORT.md` in the layout of SPEC 8.3. */
export function renderMarkdown(facts: Facts, words: Words): string {
  const warning = consistencyWarning(facts);
  const blocks: string[][] = [
    [...(warning ? [warning, ""] : []), titleLine(facts), runLine(facts)],
    ["## Headline", headline(facts)],
    mergedSection(facts, words),
    didntSection(facts, words),
    needsSection(facts, words),
    ["## Hour by hour", hourBarsLine(facts.hours)],
    ["## Crew notes", `Scout: ${words.notes.scout}`, "", `Gatekeeper: ${words.notes.gatekeeper}`, "", `Builder: ${words.notes.builder}`, ...housekeeping(facts).flatMap((h) => ["", h])],
    upNextSection(facts),
  ];
  return `${blocks.map((b) => b.join("\n")).join("\n\n")}\n`;
}

// ---- HTML ----

export function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

const CSS = `
body{font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;background:#0f1420;color:#e8ecf3}
main{max-width:1100px;margin:0 auto;padding:32px 24px}
h1{font-size:30px;margin:0 0 4px}h2{font-size:20px;margin:32px 0 10px;color:#9fb4ff}
.sub{color:#a9b3c6;margin:0 0 20px}.warn{background:#5a2a00;border-left:6px solid #ff9f1c;padding:10px 14px;margin-bottom:16px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
.tile{background:#1a2233;border-radius:12px;padding:14px 16px}.tile b{display:block;font-size:34px;line-height:1.1}
.tile span{color:#a9b3c6;font-size:14px}.good b{color:#5be49b}.bad b{color:#ff7a7a}.mid b{color:#ffd166}
.headline{font-size:19px;margin:16px 0 0}
.bars{display:flex;align-items:flex-end;gap:8px;height:160px;padding:8px;background:#1a2233;border-radius:12px}
.bar{flex:1;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;height:100%;font-size:13px;color:#a9b3c6}
.bar i{display:block;width:100%;background:linear-gradient(#7aa2ff,#4c6fff);border-radius:6px 6px 0 0;min-height:2px}
table{border-collapse:collapse;width:100%;background:#1a2233;border-radius:12px;overflow:hidden}
th,td{text-align:left;padding:8px 12px;border-bottom:1px solid #2a3550;vertical-align:top}th{color:#9fb4ff;font-weight:600}
a{color:#9fb4ff}.notes p{background:#1a2233;border-radius:12px;padding:10px 14px;margin:8px 0}.muted{color:#a9b3c6}
`;

function tile(value: string, label: string, tone = ""): string {
  return `<div class="tile ${tone}"><b>${escapeHtml(value)}</b><span>${escapeHtml(label)}</span></div>`;
}

const arrow = (c: Change | null, fmt: (n: number | null) => string): string => (c ? `${fmt(c.first)} → ${fmt(c.last)}` : "n/a");

function tilesHtml(facts: Facts): string {
  const failedCount = facts.skipped.length + facts.open.length;
  const gate = facts.gate === null ? "n/a" : GATE_WORDS[facts.gate];
  return [
    tile(String(facts.merged.length), "fixes merged", "good"),
    tile(String(failedCount), "didn't make it", failedCount > 0 ? "bad" : ""),
    tile(String(facts.needsPerson.length), "need a person", facts.needsPerson.length > 0 ? "mid" : ""),
    tile(arrow(facts.openIssues, num), "open issues"),
    tile(arrow(facts.coverage, pct), "coverage"),
    tile(gate, "gate on main", facts.gate === "OK" ? "good" : "bad"),
    tile(money(facts.spentUsd), facts.budgetUsd === null ? "Tirion estimate" : `of ${money(facts.budgetUsd)} (Tirion estimate)`),
  ].join("");
}

function barsHtml(hours: readonly HourBar[]): string {
  if (hours.length === 0) return `<p class="muted">No hours recorded.</p>`;
  const top = Math.max(1, ...hours.map((h) => h.merged));
  const bars = hours.map((h) => `<div class="bar">${h.merged}<i style="height:${Math.round((h.merged / top) * 100)}%"></i>${h.hour}h</div>`);
  return `<div class="bars">${bars.join("")}</div>`;
}

function tableHtml(header: string[], rows: string[][]): string {
  const head = header.map((h) => `<th>${escapeHtml(h)}</th>`).join("");
  const body = rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("");
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

const prHtml = (f: ItemFact): string =>
  f.prNumber === undefined ? "-" : f.prUrl ? `<a href="${escapeHtml(f.prUrl)}">#${f.prNumber}</a>` : `#${f.prNumber}`;

function sectionHtml(title: string, empty: string, header: string[], rows: string[][]): string {
  return `<h2>${escapeHtml(title)}</h2>${rows.length === 0 ? `<p class="muted">${escapeHtml(empty)}</p>` : tableHtml(header, rows)}`;
}

function tablesHtml(facts: Facts, words: Words): string {
  const e = escapeHtml;
  const merged = facts.merged.map((m) => [e(idText(m)), e(words.changed.get(m.id) ?? m.title), prHtml(m), String(m.tries)]);
  const didnt = [...facts.skipped, ...facts.open].map((f) => [e(idText(f)), e(reasonText(f)), e(todoOf(words, f))]);
  const needs = facts.needsPerson.map((f) => [e(idText(f)), e(reasonText(f)), e(todoOf(words, f))]);
  const inFlight = inFlightLine(facts.open, prHtml, e);
  return [
    sectionHtml(`Merged (${merged.length})`, "Nothing merged tonight.", ["Item", "What changed", "PR", "Tries"], merged),
    sectionHtml(`Didn't make it (${didnt.length}), and why`, "Everything the crew tried made it.", ["Item", "What went wrong", "What a person should do"], didnt),
    inFlight ? `<p>${inFlight}</p>` : "",
    sectionHtml(`Needs a person (${needs.length})`, "Nobody needed tonight.", ["Item", "Why", "What a person should do"], needs),
  ].join("");
}

/** `MORNING_REPORT.html`: one self-contained page (inline CSS, no external files) with the same facts. */
export function renderHtml(facts: Facts, words: Words): string {
  const e = escapeHtml;
  const warning = consistencyWarning(facts);
  const notes = [`Scout: ${words.notes.scout}`, `Gatekeeper: ${words.notes.gatekeeper}`, `Builder: ${words.notes.builder}`, ...housekeeping(facts)];
  const next = facts.upNext.map((f) => `<li>${e(idText(f))} · ${e(f.rule ?? f.kind)} · ${e(f.title)}</li>`).join("");
  return [
    "<!doctype html>",
    `<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`,
    `<title>${e(titleLine(facts).slice(2))}</title><style>${CSS}</style></head><body><main>`,
    warning ? `<div class="warn">${e(warning.slice(2))}</div>` : "",
    `<h1>${e(titleLine(facts).slice(2))}</h1><p class="sub">${e(runLine(facts))}</p>`,
    `<div class="tiles">${tilesHtml(facts)}</div><p class="headline">${e(headline(facts))}</p>`,
    `<h2>Hour by hour</h2>${barsHtml(facts.hours)}`,
    tablesHtml(facts, words),
    `<h2>Crew notes</h2><div class="notes">${notes.map((n) => `<p>${e(n)}</p>`).join("")}</div>`,
    `<h2>Up next tonight</h2>${next ? `<ul>${next}</ul>` : `<p class="muted">The queue is empty.</p>`}`,
    "</main></body></html>",
    "",
  ].join("\n");
}

// ---- sharing: GitHub issue and Discord ----

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number }>;

/** Headline plus the top 3 merged items, for Discord. */
export function discordSummary(facts: Facts, words: Words): string {
  const top = facts.merged.slice(0, 3).map((m) => `• ${m.id}: ${words.changed.get(m.id) ?? oneLine(m.title)}${m.prNumber === undefined ? "" : ` (#${m.prNumber})`}`);
  const text = [`**${titleLine(facts).slice(2)}**`, headline(facts), ...(top.length > 0 ? ["Top merged:", ...top] : [])].join("\n");
  return text.length > DISCORD_MAX_CHARS ? `${text.slice(0, DISCORD_MAX_CHARS - 1)}…` : text;
}

type EventLog = Pick<RunLog, "event">;

/** Post the summary to `DISCORD_WEBHOOK_URL` when set. The URL is never logged; without it, nothing happens. */
export async function postDiscord(text: string, env: NodeJS.ProcessEnv, fetchFn: FetchLike, log?: EventLog): Promise<boolean> {
  const url = env[DISCORD_ENV];
  if (url === undefined || url.trim() === "") return false;
  const hide = (msg: string): string => mask(msg.split(url).join("***"), env);
  try {
    const res = await fetchFn(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: text }) });
    if (!res.ok) {
      log?.event("reporter", "discord_failed", `Discord webhook answered HTTP ${res.status}.`);
      return false;
    }
    log?.event("reporter", "discord_posted", "Posted the morning summary to Discord.");
    return true;
  } catch (err) {
    log?.event("reporter", "discord_failed", hide(`Discord post failed: ${errorText(err)}`));
    return false;
  }
}

/** `gh issue create --repo <targetRepo>` with the report as its body. Logs and swallows failures. */
export async function postIssue(config: CrewConfig, facts: Facts, mdPath: string, runner: Runner, log?: EventLog): Promise<string | null> {
  try {
    const url = await new GitHub(config, { runner }).createIssue({ title: titleLine(facts).slice(2), bodyFile: mdPath });
    log?.event("reporter", "report_posted", `Posted the morning report as an issue: ${url}`, { data: { url } });
    return url;
  } catch (err) {
    log?.event("reporter", "report_post_failed", `Posting the morning report as an issue failed: ${errorText(err)}`);
    return null;
  }
}

// ---- writing the report ----

/** Write text to a temp file in the same folder, then rename it over `path`. */
function writeTextAtomic(path: string, text: string): void {
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export interface ReportOptions extends Omit<WordOptions, "model"> {
  config: CrewConfig;
  items: readonly WorkItem[];
  log?: EventLog;
  /** What asked for the report: `run_end`, `crash`, `npm run report`. */
  trigger?: string;
  runner?: Runner;
  env?: NodeJS.ProcessEnv;
  fetch?: FetchLike;
  now?: () => Date;
}

export interface ReportResult {
  markdownPath: string;
  htmlPath: string;
  facts: Facts;
  words: Words;
}

const defaultFetch: FetchLike = (url, init) => fetch(url, init);

/** Write `MORNING_REPORT.md` and `.html` in `runDir`, log `report_written`, then share it where configured. */
export async function writeReport(runDir: string, opts: ReportOptions): Promise<ReportResult> {
  const { config } = opts;
  const facts = buildFacts(runDir, opts.items, { budgetUsd: config.budgetUsd, timezone: config.timezone, ...(opts.now ? { now: opts.now } : {}) });
  const { words, note } = await reportWords(facts, { ...opts, model: config.models.reporter });
  mkdirSync(runDir, { recursive: true });
  const markdownPath = join(runDir, REPORT_MD);
  const htmlPath = join(runDir, REPORT_HTML);
  writeTextAtomic(markdownPath, renderMarkdown(facts, words));
  writeTextAtomic(htmlPath, renderHtml(facts, words));
  const trigger = opts.trigger ?? "run_end";
  const counts = `${facts.merged.length} merged, ${facts.skipped.length} skipped, ${facts.needsPerson.length} need a person, ${facts.open.length} still open`;
  opts.log?.event("reporter", "report_written", `Morning report written (${trigger}): ${counts}; ${words.source} text.`, {
    data: { trigger, markdown: markdownPath, html: htmlPath, words: words.source, consistent: facts.consistent, ...(note ? { note } : {}) },
  });
  if (config.report.postIssue) await postIssue(config, facts, markdownPath, opts.runner ?? run, opts.log);
  await postDiscord(discordSummary(facts, words), opts.env ?? process.env, opts.fetch ?? defaultFetch, opts.log);
  return { markdownPath, htmlPath, facts, words };
}

/** For the crash handler and STOP: best effort, never throws. */
export async function writeReportSafely(runDir: string, opts: ReportOptions): Promise<ReportResult | null> {
  try {
    return await writeReport(runDir, opts);
  } catch (err) {
    try {
      opts.log?.event("reporter", "error", `Morning report failed: ${errorText(err)}`);
    } catch {
      // Nothing left to tell.
    }
    return null;
  }
}

// ---- `npm run report -- [run-id]` ----

/** The newest `YYYY-MM-DD-HHmm` folder in `runs/`. */
export function latestRunId(runsDir: string): string | undefined {
  if (!existsSync(runsDir)) return undefined;
  return readdirSync(runsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && RUN_ID.test(d.name))
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b))
    .at(-1);
}

/**
 * `maxReporterCalls` for a report written outside the crew: counted in crew.json when it belongs to that run,
 * else per process.
 */
export function reporterCaps(config: Pick<CrewConfig, "maxReporterCalls" | "maxModelCallsPerRun">, store: Pick<CrewStateStore, "load" | "update">, runId: string) {
  let used = 0;
  const current = (): CrewState | undefined => {
    const s = store.load();
    return s?.runId === runId ? s : undefined;
  };
  return {
    modelAllowed: (): boolean => {
      const s = current();
      if (!s) return used < config.maxReporterCalls;
      return (s.reporterCallsUsed ?? 0) < config.maxReporterCalls && (s.modelCallsUsed ?? 0) < config.maxModelCallsPerRun;
    },
    onModelCall: (): void => {
      used++;
      const s = current();
      if (s) store.update({ reporterCallsUsed: (s.reporterCallsUsed ?? 0) + 1, modelCallsUsed: (s.modelCallsUsed ?? 0) + 1 });
    },
  };
}

export interface ReportCliDeps {
  root?: string;
  configPath?: string;
  loadConfig?: (path: string) => CrewConfig;
  out?: (line: string) => void;
  providerFromModel?: ProviderFromModel;
  runner?: Runner;
  env?: NodeJS.ProcessEnv;
  fetch?: FetchLike;
}

/** `report [run-id]`: (re)write the morning report of a run, the latest one when no id is given. */
export async function reportMain(argv: readonly string[], deps: ReportCliDeps = {}): Promise<number> {
  const root = resolve(deps.root ?? process.cwd());
  const out = deps.out ?? ((l: string) => console.log(l));
  const config = (deps.loadConfig ?? loadConfig)(resolve(root, deps.configPath ?? DEFAULT_CONFIG_PATH));
  const runsDir = join(root, "runs");
  const runId = argv[0] ?? latestRunId(runsDir);
  const runDir = runId === undefined ? undefined : join(runsDir, runId);
  if (runId === undefined || runDir === undefined || !existsSync(join(runDir, "run.log.jsonl"))) {
    out(runId === undefined ? "No runs in runs/ yet." : `No run log for ${runId} in runs/.`);
    return 1;
  }
  const stateDir = join(root, "state");
  const items = readJson<{ items: WorkItem[] }>(join(stateDir, "items.json"), { items: [] }).items;
  const res = await writeReport(runDir, {
    config,
    items,
    log: new RunLog(runDir, runId, config.timezone),
    trigger: "npm run report",
    ...reporterCaps(config, new CrewStateStore(join(stateDir, "crew.json")), runId),
    providerFromModel: deps.providerFromModel ?? reporterProviderFromModel,
    ...(deps.runner ? { runner: deps.runner } : {}),
    ...(deps.env ? { env: deps.env } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
  out(`Wrote ${res.markdownPath} and ${res.htmlPath} (${res.words.source} text).`);
  if (!res.facts.consistent) out("Warning: the report's counts don't add up; see its first line.");
  return 0;
}
