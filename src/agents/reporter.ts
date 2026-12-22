/**
 * Reporter (SPEC 5.5 and 8.3), the Omega role `reporter`: heartbeats, hourly metrics, and the morning report.
 * Every number is computed here from `run.log.jsonl`, `metrics.jsonl` and the items. One batched model call per report
 * writes only words ("what changed" and the crew notes); any number it invents sends that text back to the template.
 * "What a person should do" is never model text: it comes from the skip reason, or quotes Tirion and the Verifier.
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
import { SonarClient } from "../lib/sonar.js";
import type { Runner } from "../lib/tirion.js";
import type { CrewState, ItemState, LogEvent, MetricsSnapshot, WorkItem } from "../lib/types.js";
import { NO_CHANGE, tirionSummaryPath } from "./builder.js";
import { disagreement, GATE_FAILED, MAX_PR_ISSUES, TIMEOUT_REASON } from "./gatekeeper.js";
import { ALREADY_FIXED, mergedAtOf, originOf, recordMetrics, STALE_CLOSED, type ScanOptions } from "./scout.js";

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
/** How much of Tirion's note or the Verifier's verdict the report quotes. */
export const QUOTE_CHARS = 200;
/** A scan this long after a merge has seen its analysis (the crew waits for one just as long). */
const ANALYSED_AFTER_MINUTES = 20;
/** A report written longer than this after the run's end says when it was written. */
export const WRITTEN_LATER_MINUTES = 30;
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
  /** Set when the Verifier rejected Tirion's change and that ended the item: what each of them said. */
  dispute?: Dispute;
}

export interface Dispute {
  verifier: string;
  /** Tirion's final note; empty when there is none. */
  tirion: string;
}

/** What SonarQube said about the merged items' findings. The three add up to the merged count. */
export interface MergeCheck {
  confirmed: number;
  left: number;
  /** Merged too late in the run for a scan to tell. */
  unverified: number;
}

/** The time main's quality gate was Red during the run, as the Scout's snapshots saw it. */
export interface RedGate {
  minutes: number;
  /** The first snapshot was already Red, so the reason is older than the run. */
  fromStart: boolean;
  /** From SonarQube's quality gate events; empty when it no longer has them. */
  reasons: string[];
}

export interface ModelUse {
  model: string;
  runs: number;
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
  /** When this report was written, if that was long after the run's end; else null. */
  writtenLater: string | null;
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
  /** Null when no snapshot of the run saw a Red gate. */
  redGate: RedGate | null;
  mergeCheck: MergeCheck;
  /** Items skipped before any work because another merge had fixed them; not among the attempted. */
  alreadyFixed: number;
  /** The models Tirion's runs really used, in order of first use; empty for logs without that field. */
  tirionModels: ModelUse[];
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
  /** The time of writing; without it the report never says it was written later. */
  now?: () => Date;
  /** Tirion's last final text for an item, empty when there is none. */
  notesOf?: (id: string) => string;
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

const mergeEvent = (item: WorkItem, events: readonly LogEvent[]): LogEvent | undefined => lastOf(events, (e) => e.item === item.id && e.event === "merged");

/** This run's log has the merge, or it is not after the run's end. An item that doesn't say when it merged counts. */
function mergedInRun(item: WorkItem, events: readonly LogEvent[], end: string): boolean {
  const times = [item.mergedAt, lastOf(item.history, (h) => h.to === "MERGED")?.ts].filter((t) => t !== undefined);
  return times.length === 0 || times.some((t) => Date.parse(t) <= Date.parse(end)) || mergeEvent(item, events) !== undefined;
}

const IN_PROGRESS: readonly ItemState[] = ["QUEUED", "PLANNED", "BRANCHED", "FIXED", "TESTED", "PR_OPEN", "GATE_PASSED", "REWORK"];

/** The state an item is in after an event that doesn't carry it. */
const STATE_AFTER: ReadonlyMap<string, ItemState> = new Map([
  ["plan_written", "PLANNED"],
  ["plan_fallback", "PLANNED"],
  ["retry", "PLANNED"],
  ["branch_created", "BRANCHED"],
  ["committed", "FIXED"],
  ["rework_unchanged", "FIXED"],
  ["tests_pass", "TESTED"],
  ["pr_opened", "PR_OPEN"],
  ["gate_pass", "GATE_PASSED"],
  ["rework", "REWORK"],
]);

function stateIn(e: LogEvent): ItemState | undefined {
  const said = IN_PROGRESS.find((s) => s === e.data?.state);
  if (said !== undefined) return said;
  return e.event === "coverage_check" && e.data?.passed === true ? "TESTED" : STATE_AFTER.get(e.event);
}

/** The item as this run left it: one that a later run merged goes back to the last state this run's log shows. */
function atRunEnd(item: WorkItem, events: readonly LogEvent[], end: string): WorkItem {
  if (!isMerged(item.state) || mergedInRun(item, events, end)) return item;
  const states = events.flatMap((e) => (e.item === item.id ? (stateIn(e) ?? []) : []));
  // Its last failure may be the later run's.
  return { ...item, state: states.at(-1) ?? "QUEUED", lastFailure: undefined };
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
  const mergedAt = isMerged(item.state) ? (mergedAtOf(item) ?? mergeEvent(item, events)?.ts) : undefined;
  if (mergedAt !== undefined) {
    fact.mergedAt = mergedAt;
    if (firstSeen !== undefined) fact.fixMinutes = Math.max(0, Math.round(minutesBetween(firstSeen, mergedAt)));
  }
  return fact;
}

const REJECT_PREFIX = "Verifier rejected the change: ";
/** Enough of a verdict to recognise it in a skip reason or a `gate_fail` message, which may be cut or have more after it. */
const VERDICT_MATCH_CHARS = 200;

/** The verdict that ended a SKIPPED item: its skip reason, or the last word before Tirion stood by its change. */
function endingVerdict(item: WorkItem, own: readonly LogEvent[]): string | undefined {
  const last = lastOf(own, (e) => e.event === "verifier_reject");
  if (last === undefined) return undefined;
  const verdict = last.msg.slice(REJECT_PREFIX.length).trim() || "verifier rejected the change";
  const start = verdict.slice(0, VERDICT_MATCH_CHARS);
  const reason = item.skipReason ?? "";
  if (reason.startsWith(start)) return verdict;
  if (!reason.startsWith(NO_CHANGE)) return undefined;
  // A later gate failure for another reason is what Tirion's last run answered, not this verdict.
  const gate = lastOf(own, (e) => e.event === "gate_fail");
  return gate === undefined || gate.msg.includes(start) ? verdict : undefined;
}

/** Tirion's side as the Gatekeeper stored it in `needsPersonReason`, for when its notes file is gone. */
function storedNotes(item: WorkItem): string {
  const none = "(no notes)";
  const before = disagreement(item.lastFailure ?? "", "").slice(0, -none.length);
  const reason = item.needsPersonReason ?? "";
  const notes = reason.startsWith(before) ? reason.slice(before.length) : "";
  return notes === none ? "" : notes;
}

function loggedNotes(own: readonly LogEvent[]): string {
  const text = lastOf(own, (e) => typeof e.data?.finalText === "string")?.data?.finalText;
  return typeof text === "string" ? text : "";
}

function disputeOf(item: WorkItem, events: readonly LogEvent[], notesOf: (id: string) => string): Dispute | undefined {
  if (item.state === "NEEDS_PERSON" && item.personDecides === true) {
    return { verifier: item.lastFailure ?? "no reason recorded", tirion: notesOf(item.id).trim() || storedNotes(item) };
  }
  if (item.state !== "SKIPPED") return undefined;
  const own = events.filter((e) => e.item === item.id);
  const verifier = endingVerdict(item, own);
  return verifier === undefined ? undefined : { verifier, tirion: notesOf(item.id).trim() || loggedNotes(own) };
}

/** Every finding of a merged item is closed: its own, and those it left to a later item. */
function allClosed(item: WorkItem, leftovers: ReadonlyMap<string, WorkItem[]>): boolean {
  const kids = leftovers.get(item.id) ?? [];
  return kids.length > 0 ? kids.every((k) => allClosed(k, leftovers)) : item.state === "VERIFIED";
}

/**
 * Items since step F8 tell by themselves: what a merge left open moved to an item with `leftoverFrom`. Older runs have
 * only the log: a merge that later scans never verified left findings open.
 */
function mergeCheckOf(merged: readonly ItemFact[], items: readonly WorkItem[], events: readonly LogEvent[]): MergeCheck {
  const byId = new Map(items.map((i) => [i.id, i]));
  const leftovers = new Map<string, WorkItem[]>();
  for (const i of items) if (i.leftoverFrom !== undefined) leftovers.set(i.leftoverFrom, [...(leftovers.get(i.leftoverFrom) ?? []), i]);
  const verified = new Set(events.filter((e) => e.event === "item_verified").map((e) => e.item));
  const lastScan = lastOf(events, (e) => e.event === "scout_scan")?.ts;
  const out: MergeCheck = { confirmed: 0, left: 0, unverified: 0 };
  for (const m of merged) {
    const item = byId.get(m.id);
    const moved = leftovers.has(m.id);
    const closed = (item !== undefined && allClosed(item, leftovers)) || (!moved && verified.has(m.id));
    const scanned = m.mergedAt !== undefined && lastScan !== undefined && minutesBetween(m.mergedAt, lastScan) >= ANALYSED_AFTER_MINUTES;
    if (closed) out.confirmed++;
    else if (moved || scanned) out.left++;
    else out.unverified++;
  }
  return out;
}

/** Items the Scout skipped as fixed by another merge. One the crew had also worked on is counted there instead. */
function alreadyFixedOf(events: readonly LogEvent[], attempted: ReadonlyMap<string, string>): number {
  const skips = events.filter((e) => e.agent === "scout" && e.event === "skipped" && e.data?.reason === ALREADY_FIXED);
  return new Set(skips.flatMap((e) => (e.item === undefined || attempted.has(e.item) ? [] : [e.item]))).size;
}

/** Red from each snapshot that saw ERROR until the next one that didn't, or the run's end. */
function redGateOf(events: readonly LogEvent[], end: string): RedGate | null {
  const seen = events.filter((e) => e.event === "metrics" && typeof e.data?.qualityGate === "string");
  const isRed = (e: LogEvent | undefined): boolean => e?.data?.qualityGate === "ERROR";
  if (!seen.some(isRed)) return null;
  let minutes = 0;
  seen.forEach((e, i) => {
    if (isRed(e)) minutes += Math.max(0, minutesBetween(e.ts, seen[i + 1]?.ts ?? end));
  });
  return { minutes: Math.max(1, Math.round(minutes)), fromStart: isRed(seen[0]), reasons: [] };
}

function tirionModelsOf(events: readonly LogEvent[]): ModelUse[] {
  const runs = new Map<string, number>();
  for (const e of events) {
    const model = e.event === "tirion_end" ? e.data?.effectiveModel : undefined;
    if (typeof model === "string" && model !== "") runs.set(model, (runs.get(model) ?? 0) + 1);
  }
  return [...runs].map(([model, n]) => ({ model, runs: n }));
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

function sortAttempted(
  events: readonly LogEvent[],
  byId: ReadonlyMap<string, WorkItem>,
  attempted: ReadonlyMap<string, string>,
  end: string,
  notesOf: (id: string) => string,
): Sorted {
  const out: Sorted = { merged: [], skipped: [], needsPerson: [], open: [], missing: [] };
  for (const [id, firstSeen] of attempted) {
    const now = byId.get(id);
    if (!now) {
      out.missing.push(id);
      continue;
    }
    const item = atRunEnd(now, events, end);
    const fact = toFact(item, events, firstSeen);
    const dispute = disputeOf(item, events, notesOf);
    if (dispute) fact.dispute = dispute;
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
  const written = nowIso(opts.timezone, (opts.now ?? (() => new Date()))());
  const runStart = events.find((e) => e.event === "run_start");
  const runEnd = lastOf(events, (e) => e.event === "run_end");
  const start = runStart?.ts ?? events[0]?.ts ?? written;
  const end = runEnd?.ts ?? events.at(-1)?.ts ?? start;
  const byId = new Map(items.map((i) => [i.id, i]));
  const attempted = attemptedIds(events);
  const sorted = sortAttempted(events, byId, attempted, end, opts.notesOf ?? (() => ""));
  const spent = events.filter((e) => e.event === "tirion_end").reduce((sum, e) => sum + numberIn(e.data, "costUsd"), 0);
  const bucketed = sorted.merged.length + sorted.skipped.length + sorted.needsPerson.length + sorted.open.length;
  return {
    runId: events[0]?.run ?? basename(runDir),
    dryRun: runStart?.data?.dryRun === true,
    ended: runEnd !== undefined,
    start,
    end,
    durationMinutes: Math.max(0, Math.round(minutesBetween(start, end))),
    writtenLater: opts.now !== undefined && minutesBetween(end, written) > WRITTEN_LATER_MINUTES ? written : null,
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
    redGate: redGateOf(events, end),
    mergeCheck: mergeCheckOf(sorted.merged, items, events),
    alreadyFixed: alreadyFixedOf(events, attempted),
    tirionModels: tirionModelsOf(events),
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

// ---- why main was Red: SonarQube's quality gate events ----

/** The part of `SonarClient` the Reporter uses. */
export type GateHistory = Pick<SonarClient, "get">;

const gateEventsSchema = z.object({
  analyses: z.array(
    z.object({
      date: z.string(),
      events: z.array(z.object({ category: z.string().optional(), name: z.string().optional(), description: z.string().optional() })).default([]),
    }),
  ),
});

/** Why main's gate turned Red in the run, e.g. `Duplicated Lines (%) on New Code > 3`, oldest first and each once. */
export async function redReasons(sonar: GateHistory, projectKey: string, facts: Pick<Facts, "start" | "end" | "redGate">): Promise<string[]> {
  const { analyses } = await sonar.get("/api/project_analyses/search", { project: projectKey, category: "QUALITY_GATE", ps: 100 }, gateEventsSchema);
  const red = analyses
    .flatMap((a) => a.events.filter((e) => e.name?.startsWith("Red") === true).map((e) => ({ at: Date.parse(a.date), why: oneLine(e.description ?? "") })))
    .filter((e) => e.why !== "" && e.at <= Date.parse(facts.end))
    .sort((a, b) => a.at - b.at);
  const start = Date.parse(facts.start);
  const before = facts.redGate?.fromStart === true ? red.filter((e) => e.at < start).slice(-1) : [];
  return [...new Set([...before, ...red.filter((e) => e.at >= start)].map((e) => e.why))];
}

/** Fill in the reasons of a Red gate. No request when main stayed Green; a failed one only leaves them out. */
async function addRedReasons(facts: Facts, config: CrewConfig, sonar: GateHistory | undefined, env: NodeJS.ProcessEnv): Promise<string> {
  if (facts.redGate === null) return "";
  try {
    const client = sonar ?? new SonarClient(config.sonar.baseUrl, env.SONAR_TOKEN, { warn: () => undefined });
    facts.redGate.reasons = await redReasons(client, config.sonar.targetProjectKey, facts);
    return "";
  } catch (err) {
    return `could not read why the gate was Red: ${errorText(err)}`;
  }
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
  notes: z.object({ scout: z.string(), gatekeeper: z.string(), builder: z.string() }),
});
export type ModelWords = z.infer<typeof wordsSchema>;

export const REPORTER_INSTRUCTIONS = [
  "You write the words of Night Crew's morning report. Night Crew is a team of agents that fixed SonarQube findings overnight.",
  "You get the night's facts as JSON. Answer with JSON only, no markdown:",
  '{"changed":[{"id":"NC-001","text":"..."}],"notes":{"scout":"...","gatekeeper":"...","builder":"..."}}',
  "changed: an array with exactly one {id, text} entry for EVERY id listed in answerFor.changed (the merged items), using",
  "those exact ids, saying in plain words what changed in the code (at most 12 words). Never leave it empty when ids are listed.",
  "notes: one short sentence each, in the voice of the Scout, the Gatekeeper and the Builder. Make them fun to read, but the",
  "fun is only in the voice: every claim must be a fact from the JSON. Don't give advice.",
  "The Scout looks for findings, the Gatekeeper turns changes away or lets them merge, the Builder fixes the code.",
  "When gateRedMinutes isn't null, main's quality gate was Red for that long: the Gatekeeper must say so.",
  "Use only numbers that appear in the facts. Never invent, round or compute a number. Be honest about failures.",
].join("\n");

function failed(facts: Facts): ItemFact[] {
  return [...facts.skipped, ...facts.open, ...facts.needsPerson];
}

/** The facts the model sees, and nothing else. */
export function modelInput(facts: Facts): string {
  return JSON.stringify({
    answerFor: { changed: facts.merged.map((m) => m.id) },
    night: { start: hm(facts.start), end: hm(facts.end), minutes: facts.durationMinutes, dryRun: facts.dryRun, restarts: facts.restarts.length },
    headline: {
      merged: facts.merged.length,
      confirmedBySonarQube: facts.mergeCheck.confirmed,
      alreadyFixedByAnotherMerge: facts.alreadyFixed,
      didntMakeIt: facts.skipped.length,
      stillInFlight: facts.open.length,
      needsPerson: facts.needsPerson.length,
      openIssues: facts.openIssues,
      coverage: facts.coverage,
      gateOnMain: facts.gate,
      gateRedMinutes: facts.redGate?.minutes ?? null,
    },
    merged: facts.merged.map((m) => ({ id: m.id, title: m.title, rule: m.rule ?? m.kind, tries: m.tries })),
    didntMerge: failed(facts).map((f) => ({ id: f.id, title: f.title, rule: f.rule ?? f.kind, state: f.state, reason: f.reason ?? "" })),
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

/** `Busiest hour: 02h, 9 merged.`, the first one on a tie; empty when nothing merged. */
function busiestHour(hours: readonly HourBar[]): string {
  const top = Math.max(0, ...hours.map((h) => h.merged));
  const best = hours.find((h) => h.merged === top);
  return best === undefined || top === 0 ? "" : ` Busiest hour: ${best.hour}h, ${top} merged.`;
}

function templateNotes(facts: Facts): CrewNotes {
  const issues = facts.openIssues ? ` Open issues ${num(facts.openIssues.first)} → ${num(facts.openIssues.last)}.` : "";
  const found = facts.newFindings === 0 ? "No new findings on my rounds tonight." : `Found ${plural(facts.newFindings, "new finding", "new findings")} tonight.`;
  const turnedAway = facts.rejections === 0 ? "Turned nothing away tonight." : `Turned away ${plural(facts.rejections, "change", "changes")}.`;
  const main = facts.redGate === null ? "Every change that merged had passed its gate first." : `Main still went Red for ${duration(facts.redGate.minutes)}, and I'm not proud of it.`;
  return {
    scout: `${found}${issues}`,
    gatekeeper: `${turnedAway} ${main}`,
    builder:
      facts.longestFix && facts.cheapestFix
        ? `Longest fix ${facts.longestFix.minutes} min (${facts.longestFix.id}). Cheapest fix ${money(facts.cheapestFix.usd)}.${busiestHour(facts.hours)}`
        : "No fix made it to main tonight. Fresh start next run.",
  };
}

export function templateWords(facts: Facts): Words {
  return {
    changed: new Map(facts.merged.map((m) => [m.id, oneLine(m.title)])),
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
  for (const l of answer.changed) {
    const template = words.changed.get(l.id);
    if (template === undefined) words.rejected++;
    else words.changed.set(l.id, accept(l.text) ?? template);
  }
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
  if (facts.writtenLater !== null) {
    const { month, day } = dayLabel(facts.writtenLater);
    parts.push(`written again on ${month} ${day}, ${hm(facts.writtenLater)} from the same log`);
  }
  return parts.join(" · ");
}

const GATE_WORDS: Record<MetricsSnapshot["qualityGate"], string> = { OK: "passed", ERROR: "failed", NONE: "no gate" };

/** `44 merged (33 confirmed closed by SonarQube, 11 with findings left).`; the split only when not all are confirmed. */
function mergedText(facts: Facts): string {
  const { confirmed, left, unverified } = facts.mergeCheck;
  const n = facts.merged.length;
  if (confirmed === n) return `${n} merged.`;
  const parts = [`${confirmed} confirmed closed by SonarQube`];
  if (left > 0) parts.push(`${left} with findings left`);
  if (unverified > 0) parts.push(`${unverified} not verified yet`);
  return `${n} merged (${parts.join(", ")}).`;
}

/** `passed`, or `passed at the end; Red for 22 min during the run (<reasons>)`. */
export function gateText(facts: Pick<Facts, "gate" | "redGate">): string {
  const now = facts.gate === null ? "not measured" : GATE_WORDS[facts.gate];
  if (facts.redGate === null) return now;
  const why = facts.redGate.reasons.length > 0 ? ` (${facts.redGate.reasons.join("; ")})` : "";
  return `${now} at the end; Red for ${duration(facts.redGate.minutes)} during the run${why}`;
}

export function headline(facts: Facts): string {
  const parts = [mergedText(facts)];
  if (facts.alreadyFixed > 0) parts.push(`${facts.alreadyFixed} more ${facts.alreadyFixed === 1 ? "was" : "were"} already fixed by another merge.`);
  if (facts.openIssues) parts.push(`Open issues ${num(facts.openIssues.first)} → ${num(facts.openIssues.last)}.`);
  if (facts.coverage) parts.push(`Coverage ${pct(facts.coverage.first)} → ${pct(facts.coverage.last)}.`);
  parts.push(`Gate on main: ${gateText(facts)}.`);
  const rest = [`${facts.skipped.length} didn't make it`, `${facts.needsPerson.length} need a person`, `${facts.open.length} still in flight`];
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

/** `Tirion used A for 33 fixes and B for 24 (retries included).`, or null for a log that doesn't name the model. */
export function modelsLine(models: readonly ModelUse[]): string | null {
  const parts = models.map((m, i) => `${m.model} for ${i === 0 ? plural(m.runs, "fix", "fixes") : m.runs}`);
  const last = parts.pop();
  if (last === undefined) return null;
  return `Tirion used ${parts.length > 0 ? `${parts.join(", ")} and ` : ""}${last} (retries included).`;
}

/** Notes the report states once: Tirion's models, the known runner failures and Omega's fresh runs. */
export function housekeeping(facts: Facts): string[] {
  const models = modelsLine(facts.tirionModels);
  const out: string[] = models === null ? [] : [models];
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

/** The id, with the older item it continues: `NC-168 (retry of NC-060)`. */
const idText = (f: ItemFact): string => (f.origin === undefined ? f.id : `${f.id} (${f.origin})`);
const reasonText = (f: ItemFact): string => oneLine(f.reason ?? "no reason recorded");

/** How a table cell is written: Markdown or HTML. The rows themselves are built once for both. */
interface Show {
  text(s: string): string;
  code(s: string): string;
  pr(f: ItemFact): string;
}

/** `text` cut at its backtick pairs; a backtick without a partner stays in the text. */
function codeSpans(text: string): { text: string; code: boolean }[] {
  const parts = text.split("`");
  const lonely = parts.length % 2 === 0 ? parts.length - 1 : -1;
  return parts.map((p, i) => (i === lonely ? { text: `\`${p}`, code: false } : { text: p, code: i % 2 === 1 }));
}

/** Outside code, `__ne__` would show as a bold "ne", so its underscores are escaped. */
const markdownText = (s: string): string =>
  codeSpans(oneLine(s))
    .map((p) => (p.code ? `\`${p.text}\`` : p.text.replaceAll("__", "\\_\\_")))
    .join("");

const MARKDOWN: Show = { text: markdownText, code: (s) => `\`${s}\``, pr: prLink };

// ---- what a person should do: fixed text per reason, never the model's ----

/** True when the word ends a sentence: `forever.` or `decide."`, before a word that doesn't start in lower case (`e.g. this`). */
function endsSentence(word: string, next: string | undefined): boolean {
  let last = word.length - 1;
  while (last > 0 && `"')`.includes(word.charAt(last))) last--;
  if (!".!?".includes(word.charAt(last))) return false;
  const first = next?.charAt(0) ?? "";
  return first === first.toUpperCase();
}

/**
 * The start of `text` on one line, without Markdown markers: its whole sentences up to `QUOTE_CHARS` characters. When the
 * first sentence alone is longer, it is cut at a word and ends with `…`.
 */
export function quote(text: string): string {
  const words = oneLine(text.replaceAll("**", "").replaceAll("`", "")).split(" ").filter((w) => w !== "");
  const all = words.join(" ");
  if (all.length <= QUOTE_CHARS) return all;
  let fits = "";
  let sentences = "";
  for (const [i, word] of words.entries()) {
    const longer = fits === "" ? word : `${fits} ${word}`;
    if (longer.length > QUOTE_CHARS) break;
    fits = longer;
    if (endsSentence(word, words[i + 1])) sentences = fits;
  }
  return sentences || `${fits || Array.from(all).slice(0, QUOTE_CHARS).join("")}…`;
}

// ---- gate failures in plain words ----

/** How a failing condition reads, for the metrics we know. */
const CONDITION_WORDS: ReadonlyMap<string, (actual: string, threshold: string) => string> = new Map([
  ["new_coverage <", (actual: string, threshold: string) => `tests cover ${actual}% of the new code, the gate needs ${threshold}%`],
  ["new_duplicated_lines_density >", (actual: string, threshold: string) => `${actual}% of the new code is duplicated, the gate allows ${threshold}%`],
]);

/** One condition as `formatCondition` writes it, `new_coverage 73.3 < 80`; an unknown metric keeps that text. */
function conditionText(condition: string): string {
  const [metric, actual, sign, threshold] = condition.split(" ");
  const isNumber = (v: string | undefined): v is string => v !== undefined && v !== "" && Number.isFinite(Number(v));
  const words = CONDITION_WORDS.get(`${metric ?? ""} ${sign ?? ""}`);
  return words && isNumber(actual) && isNumber(threshold) ? words(actual, threshold) : condition;
}

const ISSUES_PREFIX = "SonarQube issues: ";
const CHECKS_PREFIX = "failed checks: ";

/** `it has 3 new issues`; "at least" when the reason may not hold them all. */
function issuesText(issues: string): string {
  const n = issues.split(" | ").length;
  const atLeast = n >= MAX_PR_ISSUES || issues.endsWith("…") ? "at least " : "";
  return `it has ${atLeast}${plural(n, "new issue", "new issues")}`;
}

/** The Gatekeeper's reason in plain words when SonarQube's gate failed; null for any other reason. */
export function gateFailureText(reason: string): string | null {
  const at = reason.indexOf(ISSUES_PREFIX);
  const parts = (at === -1 ? reason : reason.slice(0, at)).split("; ");
  const gate = parts.find((p) => p.startsWith(GATE_FAILED));
  if (gate === undefined) return null;
  const conditions = gate.slice(GATE_FAILED.length + 2);
  const why = conditions === "" ? [] : [conditions.split(", ").map(conditionText).join("; ")];
  if (at !== -1) why.push(issuesText(reason.slice(at + ISSUES_PREFIX.length)));
  const checks = parts.find((p) => p.startsWith(CHECKS_PREFIX))?.slice(CHECKS_PREFIX.length).split(", ") ?? [];
  const others = checks.filter((c) => !c.toLowerCase().includes("sonar"));
  const alsoFailed = others.length > 0 ? ` Other failed checks: ${others.join(", ")}.` : "";
  return `SonarQube said no${why.length > 0 ? `: ${why.join(", and ")}` : ""}.${alsoFailed}`;
}

interface Advice {
  /** Tested on the lower-case reason. */
  when: (reason: string) => boolean;
  /** `again` is the requeue command for the item. */
  text: (f: ItemFact, show: Show, again: string) => string;
}

const says = (...parts: string[]) => (reason: string): boolean => parts.some((p) => reason.includes(p.toLowerCase()));
const startsWith = (...parts: string[]) => (reason: string): boolean => parts.some((p) => reason.startsWith(p.toLowerCase()));

/** First match wins. */
const ADVICE: readonly Advice[] = [
  { when: startsWith(ALREADY_FIXED, STALE_CLOSED), text: () => "Already fixed on main; nothing to do." },
  {
    // SonarQube wasn't asked, couldn't answer or still reported the finding, so the report can't promise it is fixed.
    when: startsWith(NO_CHANGE),
    text: (_f, _show, again) => `Tirion found nothing to change, so it may already be fixed on main. If SonarQube still reports it, try again: ${again}`,
  },
  { when: says("more than maxChangedLines"), text: (_f, show, again) => `Split into two PRs or raise ${show.code("maxChangedLines")}, then try again: ${again}` },
  { when: says("closed without merging"), text: (_f, _show, again) => `Nothing, unless the PR was closed by mistake. Then try again: ${again}` },
  { when: startsWith(TIMEOUT_REASON), text: (_f, _show, again) => `The checks didn't finish in time. Try again: ${again}` },
  {
    when: says(GATE_FAILED, CHECKS_PREFIX, "required check", "gate ERROR"),
    text: (f, show, again) => `${f.prNumber === undefined ? "" : `See PR ${show.pr(f)}. `}Fix it by hand, or try again: ${again}`,
  },
  { when: startsWith("tests failed"), text: (_f, _show, again) => `Decide whether the old behaviour or the test is right, then fix it by hand or try again: ${again}` },
  { when: startsWith("Tirion "), text: (_f, _show, again) => `Tirion's run didn't finish. Try again: ${again}` },
];

const inPr = (f: ItemFact, show: Show): string => (f.prNumber === undefined ? "" : ` in PR ${show.pr(f)}`);

function disputeAdvice(f: ItemFact, dispute: Dispute, show: Show): string {
  if (dispute.tirion === "") return `Tirion left no note. Compare its change with the Verifier's reason${inPr(f, show)} and decide.`;
  return `Tirion's note: "${show.text(quote(dispute.tirion))}" Compare it with the Verifier's reason${inPr(f, show)} and decide.`;
}

/** What a person should do about an item that didn't merge. */
export function adviceFor(f: ItemFact, show: Show = MARKDOWN): string {
  const again = show.code(`npm run requeue -- ${f.id}`);
  if (f.state === "NEEDS_PERSON") {
    if (f.dispute) return `Compare both sides${inPr(f, show)}. If Tirion is right, restore the branch and reopen the PR; for a new try: ${again}`;
    return "Review the finding in SonarQube and decide by hand; the crew never marks it safe.";
  }
  if (f.state === "GATE_PASSED") return `${f.prNumber === undefined ? "It" : `PR ${show.pr(f)}`} passed the gate; the next run resumes it.`;
  if (f.state !== "SKIPPED") return "Nothing yet: the next run picks it up where it stopped.";
  if (f.dispute) return disputeAdvice(f, f.dispute, show);
  const reason = (f.reason ?? "").toLowerCase();
  const advice = ADVICE.find((a) => a.when(reason));
  return advice?.text(f, show, again) ?? `Look at the finding and fix it by hand, or add the rule to ${show.code("skipRules")}. For a new try: ${again}`;
}

/** Why a skipped item failed. A verdict says whose it is, also when the skip reason is only that Tirion stood by its change. */
function wrongText(f: ItemFact): string {
  const reason = f.reason ?? "no reason recorded";
  if (!f.dispute) return gateFailureText(reason) ?? reason;
  const stoodBy = reason.startsWith(NO_CHANGE) ? " Tirion then stood by its change." : "";
  return `The Verifier rejected it: ${quote(f.dispute.verifier)}${stoodBy}`;
}

// ---- sections: the same titles, headers and rows for Markdown and HTML ----

interface Table {
  intro?: string;
  header: string[];
  rows: string[][];
}

interface Section {
  title: string;
  /** Only tables with rows. */
  tables: Table[];
  /** A last line; shown alone when there is no table. */
  note?: string;
}

/** A section with one table, or with `empty` instead when it has no rows. */
const oneTable = (title: string, header: string[], rows: string[][], empty: string): Section =>
  rows.length === 0 ? { title, tables: [], note: empty } : { title, tables: [{ header, rows }] };

function mergedTable(facts: Facts, words: Words, show: Show): Section {
  const rows = facts.merged.map((m) => [show.text(idText(m)), show.text(words.changed.get(m.id) ?? m.title), show.pr(m), String(m.tries)]);
  return oneTable(`Merged (${rows.length})`, ["Item", "What changed", "PR", "Tries"], rows, "Nothing merged tonight.");
}

function didntTable(facts: Facts, show: Show): Section {
  const rows = facts.skipped.map((f) => [show.text(idText(f)), show.text(wrongText(f)), adviceFor(f, show)]);
  const empty = facts.open.length + facts.needsPerson.length > 0 ? "Nothing was given up." : "Everything the crew tried made it.";
  return oneTable(`Didn't make it (${rows.length}), and why`, ["Item", "What went wrong", "What a person should do"], rows, empty);
}

function inFlightTable(facts: Facts, show: Show): Section {
  const rows = facts.open.map((f) => [show.text(idText(f)), show.text(reasonText(f)), show.pr(f), adviceFor(f, show)]);
  return oneTable(`Still in flight (${rows.length})`, ["Item", "Where it stopped", "PR", "What happens next"], rows, "");
}

function reviewTable(facts: Facts, show: Show): Table {
  const rows = facts.needsPerson.filter((f) => !f.dispute).map((f) => [show.text(idText(f)), show.text(reasonText(f)), adviceFor(f, show)]);
  const intro = "Security hotspots and findings that look like false alarms, with reasons. Not marked safe.";
  return { intro, header: ["Item", "Why", "What a person should do"], rows };
}

function disputeTable(facts: Facts, show: Show): Table {
  const rows = facts.needsPerson.flatMap((f) =>
    f.dispute ? [[show.text(idText(f)), show.text(quote(f.dispute.verifier)), show.text(quote(f.dispute.tirion) || "(no note)"), show.pr(f), adviceFor(f, show)]] : [],
  );
  const intro = "Tirion and the Verifier disagree here. Every other check passed, and the PR is closed until a person picks a side.";
  return { intro, header: ["Item", "The Verifier says", "Tirion says", "PR", "What a person should do"], rows };
}

/** `The Scout also set aside 1 new finding for a person: NC-008 (weak hash).`, or undefined when it didn't. */
function setAsideNote(facts: Facts, show: Show): string | undefined {
  if (facts.setAside.length === 0) return undefined;
  const each = facts.setAside.map((f) => `${f.id} (${f.origin === undefined ? "" : `${f.origin}: `}${reasonText(f)})`);
  const also = facts.needsPerson.length > 0 ? "also " : "";
  return show.text(`The Scout ${also}set aside ${plural(each.length, "new finding", "new findings")} for a person: ${each.join("; ")}.`);
}

/** Hotspots and false alarms, then disagreements, then what the Scout set aside without a try. */
function needsTables(facts: Facts, show: Show): Section {
  const tables = [reviewTable(facts, show), disputeTable(facts, show)].filter((t) => t.rows.length > 0);
  const count = facts.needsPerson.length > 0 ? ` (${facts.needsPerson.length})` : "";
  const note = setAsideNote(facts, show);
  return { title: `Needs a person${count}`, tables, ...(note === undefined ? {} : { note }) };
}

/** Every item of the night, what a person must look at first. */
function itemSections(facts: Facts, words: Words, show: Show): Section[] {
  return [
    ...(facts.needsPerson.length + facts.setAside.length > 0 ? [needsTables(facts, show)] : []),
    didntTable(facts, show),
    ...(facts.open.length > 0 ? [inFlightTable(facts, show)] : []),
    mergedTable(facts, words, show),
  ];
}

function sectionMarkdown(s: Section): string[] {
  const blocks = s.tables.map((t) => [...(t.intro === undefined ? [] : [t.intro, ""]), ...table(t.header, t.rows)]);
  if (s.note !== undefined) blocks.push([s.note]);
  return [`## ${s.title}`, ...blocks.flatMap((b, i) => (i === 0 ? b : ["", ...b]))];
}

function upNextSection(facts: Facts): string[] {
  const head = "## Up next tonight";
  if (facts.upNext.length === 0) return [head, "The queue is empty: the Scout looks again when the next run starts."];
  return [head, `The next ${facts.upNext.length} items in the queue:`, ...facts.upNext.map((f) => `- ${idText(f)} · ${f.rule ?? f.kind} · ${MARKDOWN.text(f.title)}`)];
}

const SMALL_PRINT = "Small print";

/** `MORNING_REPORT.md` in the layout of SPEC 8.3. */
export function renderMarkdown(facts: Facts, words: Words): string {
  const warning = consistencyWarning(facts);
  const { scout, gatekeeper, builder } = words.notes;
  const small = housekeeping(facts);
  const blocks: string[][] = [
    [...(warning ? [warning, ""] : []), titleLine(facts), runLine(facts)],
    ["## Headline", headline(facts)],
    ["## Crew notes", `Scout: ${scout}`, "", `Gatekeeper: ${gatekeeper}`, "", `Builder: ${builder}`],
    ["## Hour by hour", hourBarsLine(facts.hours)],
    ...itemSections(facts, words, MARKDOWN).map(sectionMarkdown),
    upNextSection(facts),
    ...(small.length > 0 ? [[`## ${SMALL_PRINT}`, small.join("\n\n")]] : []),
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
.tiles{display:flex;gap:12px}.tile{flex:1 1 0;background:#1a2233;border-radius:12px;padding:14px 12px}
.tile b{display:block;font-size:26px;line-height:1.2;white-space:nowrap}.tile span{display:block;color:#a9b3c6;font-size:13px;line-height:1.3}
@media(max-width:1099px){.tiles{display:grid;grid-template-columns:repeat(4,1fr)}}
@media(max-width:800px){main{padding:24px 16px}table{display:block;overflow-x:auto}.tiles{grid-template-columns:repeat(2,minmax(0,1fr))}.tile:last-child:nth-child(odd){grid-column:1/-1}
.tile.pair b{font-size:clamp(15px,4.6vw,26px)}}
.id{white-space:nowrap}code{font:.9em ui-monospace,Menlo,Consolas,monospace;background:#0f1420;border-radius:4px;padding:1px 4px}.small{font-size:14px}
.good b{color:#5be49b}.bad b{color:#ff7a7a}.mid b{color:#ffd166}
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

function coverageTile(c: Change | null): string {
  const unchanged = c !== null && c.last !== null && c.first === c.last;
  return unchanged ? tile(pct(c.last), "coverage, unchanged") : tile(arrow(c, pct), "coverage", "pair");
}

function tilesHtml(facts: Facts): string {
  const gate = facts.gate === null ? "n/a" : GATE_WORDS[facts.gate];
  const wasRed = facts.redGate === null ? "" : ` (Red for ${duration(facts.redGate.minutes)})`;
  const greenTone = facts.redGate === null ? "good" : "mid";
  return [
    tile(String(facts.merged.length), "fixes merged", "good"),
    tile(String(facts.skipped.length), "didn't make it", facts.skipped.length > 0 ? "bad" : ""),
    ...(facts.open.length > 0 ? [tile(String(facts.open.length), "still in flight", "mid")] : []),
    tile(String(facts.needsPerson.length), "need a person", facts.needsPerson.length > 0 ? "mid" : ""),
    tile(arrow(facts.openIssues, num), "open issues", "pair"),
    coverageTile(facts.coverage),
    tile(gate, `gate on main${wasRed}`, facts.gate === "OK" ? greenTone : "bad"),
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

/** Escaped text whose item ids never break at their hyphen. */
const idsHtml = (text: string): string => escapeHtml(text).replace(/NC-\d+/g, '<span class="id">$&</span>');
const codeHtml = (text: string): string => `<code>${idsHtml(text)}</code>`;
const textHtml = (text: string): string =>
  codeSpans(oneLine(text))
    .map((p) => (p.code ? codeHtml(p.text) : idsHtml(p.text)))
    .join("");

const HTML: Show = { text: textHtml, code: codeHtml, pr: prHtml };

/** `s.note` and the intros are already HTML: the note comes from `show.text`, the rest is fixed text. */
function sectionHtml(s: Section): string {
  const muted = (html: string | undefined): string => (html === undefined ? "" : `<p class="muted">${html}</p>`);
  return `<h2>${escapeHtml(s.title)}</h2>${s.tables.map((t) => `${muted(t.intro)}${tableHtml(t.header, t.rows)}`).join("")}${muted(s.note)}`;
}

/** `MORNING_REPORT.html`: one self-contained page (inline CSS, no external files) with the same facts. */
export function renderHtml(facts: Facts, words: Words): string {
  const e = escapeHtml;
  const warning = consistencyWarning(facts);
  const notes = [`Scout: ${words.notes.scout}`, `Gatekeeper: ${words.notes.gatekeeper}`, `Builder: ${words.notes.builder}`];
  const small = housekeeping(facts).map((n) => `<p class="muted small">${textHtml(n)}</p>`);
  const next = facts.upNext.map((f) => `<li>${textHtml(idText(f))} · ${e(f.rule ?? f.kind)} · ${textHtml(f.title)}</li>`).join("");
  return [
    "<!doctype html>",
    `<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`,
    `<title>${e(titleLine(facts).slice(2))}</title><style>${CSS}</style></head><body><main>`,
    warning ? `<div class="warn">${textHtml(warning.slice(2))}</div>` : "",
    `<h1>${e(titleLine(facts).slice(2))}</h1><p class="sub">${e(runLine(facts))}</p>`,
    `<div class="tiles">${tilesHtml(facts)}</div><p class="headline">${textHtml(headline(facts))}</p>`,
    `<h2>Crew notes</h2><div class="notes">${notes.map((n) => `<p>${textHtml(n)}</p>`).join("")}</div>`,
    `<h2>Hour by hour</h2>${barsHtml(facts.hours)}`,
    ...itemSections(facts, words, HTML).map(sectionHtml),
    `<h2>Up next tonight</h2>${next ? `<ul>${next}</ul>` : `<p class="muted">The queue is empty.</p>`}`,
    small.length > 0 ? `<h2>${SMALL_PRINT}</h2>${small.join("")}` : "",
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
  /** Night Crew's `state/` folder, for Tirion's notes; without it the report uses what the log and the items kept. */
  stateDir?: string;
  /** Asked only when main was Red in the run; SonarQube's own API by default. */
  sonar?: GateHistory;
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

function notesIn(stateDir: string, id: string): string {
  const path = tirionSummaryPath(stateDir, id);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

/** Write `MORNING_REPORT.md` and `.html` in `runDir`, log `report_written`, then share it where configured. */
export async function writeReport(runDir: string, opts: ReportOptions): Promise<ReportResult> {
  const { config, stateDir } = opts;
  const facts = buildFacts(runDir, opts.items, {
    budgetUsd: config.budgetUsd,
    timezone: config.timezone,
    now: opts.now ?? (() => new Date()),
    ...(stateDir === undefined ? {} : { notesOf: (id: string) => notesIn(stateDir, id) }),
  });
  const gateNote = await addRedReasons(facts, config, opts.sonar, opts.env ?? process.env);
  const { words, note: wordsNote } = await reportWords(facts, { ...opts, model: config.models.reporter });
  const note = [gateNote, wordsNote].filter((n) => n !== "").join("; ");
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
  sonar?: GateHistory;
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
    stateDir,
    log: new RunLog(runDir, runId, config.timezone),
    trigger: "npm run report",
    ...reporterCaps(config, new CrewStateStore(join(stateDir, "crew.json")), runId),
    providerFromModel: deps.providerFromModel ?? reporterProviderFromModel,
    ...(deps.runner ? { runner: deps.runner } : {}),
    ...(deps.sonar ? { sonar: deps.sonar } : {}),
    ...(deps.env ? { env: deps.env } : {}),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  });
  out(`Wrote ${res.markdownPath} and ${res.htmlPath} (${res.words.source} text).`);
  if (!res.facts.consistent) out("Warning: the report's counts don't add up; see its first line.");
  return 0;
}
