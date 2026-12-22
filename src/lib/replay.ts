/**
 * The replay of a night (step 13): `runs/<run-id>/REPLAY.html`, one self-contained page that plays the real log. This file
 * reads the log and writes the page; what runs inside the page is in `replaypage.ts`.
 */
import { join } from "node:path";
import { GATE_FAILED } from "../agents/gatekeeper.js";
import { COLOURS, escapeHtml } from "./html.js";
import { readEvents, readMetrics } from "./log.js";
import { mask } from "./mask.js";
import { mergedBefore, outagesOf } from "./night.js";
import { PAGE_FUNCTIONS, type EndKind, type Point, type ReplayData, type ReplayEnd, type ReplayEvent, type ReplayItem } from "./replaypage.js";
import { writeTextAtomic } from "./state.js";
import type { LogEvent, WorkItem } from "./types.js";

export const REPLAY_HTML = "REPLAY.html";
export const TEXT_CHARS = 140;
/** A report written this soon after the run's end is the night's last scene; a later one isn't part of the night. */
const LAST_SCENE_MS = 10 * 60_000;

export interface ReplayOptions {
  /** For titles, files and PRs, which the log doesn't have. */
  items?: readonly WorkItem[];
  /** Item id → what changed, or why it didn't merge, in the morning report's words. */
  words?: ReadonlyMap<string, string>;
  /** The time zone's name; without it the page shows the log's offset. */
  timezone?: string;
  /** Where the secrets to mask come from. */
  env?: NodeJS.ProcessEnv;
}

// ---- texts ----

/** `text` on one line, cut at `max` characters. */
export function cut(text: string, max = TEXT_CHARS): string {
  const chars = Array.from(text.split(/\s/).filter((w) => w !== "").join(" "));
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
}

/** The URL when it is http(s), else undefined. */
export function safeUrl(url: unknown): string | undefined {
  if (typeof url !== "string" || !URL.canParse(url)) return undefined;
  return ["http:", "https:"].includes(new URL(url).protocol) ? url : undefined;
}

const METRIC_NAMES: ReadonlyMap<string, string> = new Map([["new_duplicated_lines_density", "new duplicated lines"]]);

/** `new_coverage 15.8 < 80` as `new coverage 15.8%`; ratings as SonarQube's letters. */
function conditionWords(condition: string): string {
  const [metric = "", actual = ""] = condition.split(" ");
  const name = METRIC_NAMES.get(metric) ?? metric.replaceAll("_", " ");
  if (metric.endsWith("_rating")) return `${name} ${"ABCDE".charAt(Number(actual) - 1) || actual}`;
  return `${name} ${actual}${metric.includes("coverage") || metric.includes("density") ? "%" : ""}`;
}

/** The part of the event's message after its first `: `. */
function reasonIn(msg: string): string {
  const at = msg.indexOf(": ");
  return at === -1 ? msg : msg.slice(at + 2);
}

function gateFailWords(e: LogEvent): string {
  const gate = reasonIn(e.msg).split("; ").find((p) => p.startsWith(GATE_FAILED));
  if (gate === undefined) return `The gate said no: ${reasonIn(e.msg)}`;
  const conditions = gate.slice(GATE_FAILED.length + 2);
  return `SonarQube said no${conditions === "" ? "" : `: ${conditions.split(", ").map(conditionWords).join(", ")}`}`;
}

function prNumberOf(text: string): number | undefined {
  const n = /\/pull\/(\d+)/.exec(text)?.[1] ?? /PR #(\d+)/.exec(text)?.[1];
  return n === undefined ? undefined : Number(n);
}

const prWords = (e: LogEvent): string => {
  const n = prNumberOf(e.msg);
  return n === undefined ? "the PR" : `PR #${n}`;
};

const tryWords = (e: LogEvent): string => ((e.attempt ?? 1) > 1 ? ` (try ${e.attempt})` : "");
const asLogged = (e: LogEvent): string => e.msg;

function scanWords(e: LogEvent): string {
  const issues = e.data?.issues;
  return typeof issues === "number" ? `Scanned the project: ${issues} open issues` : "Scanned the project";
}

function reconciledWords(e: LogEvent): string | null {
  return isMergeEvent(e) ? `Found ${prWords(e)} already merged` : null;
}

/** The events worth showing, in plain words. Everything else (heartbeats, `gate_warning`, git details) stays out. */
const WORDS: ReadonlyMap<string, (e: LogEvent, id: string) => string | null> = new Map<string, (e: LogEvent, id: string) => string | null>([
  ["run_start", () => "The night starts"],
  ["run_end", asLogged],
  ["restart_detected", asLogged],
  ["resume", asLogged],
  ["queue_empty", () => "The queue is empty"],
  ["stop_file", asLogged],
  ["tirion_quota", asLogged],
  ["network_wait", asLogged],
  ["budget_warning", asLogged],
  ["budget_stop", asLogged],
  ["failure_pause", asLogged],
  ["failure_stop", asLogged],
  ["gave_up", asLogged],
  ["error", asLogged],
  ["scout_scan", scanWords],
  ["item_added", asLogged],
  ["item_verified", (_e, id) => `SonarQube confirms that ${id} is fixed`],
  ["item_refreshed", (_e, id) => `Looked up ${id} again after a merge`],
  ["analysis_wait", (_e, id) => `${id} waits for SonarQube to read the last merge`],
  ["plan_written", (_e, id) => `Wrote the plan for ${id}`],
  ["plan_fallback", (_e, id) => `Used the template plan for ${id}`],
  ["tirion_start", (e, id) => `Tirion is fixing ${id}${tryWords(e)}`],
  ["tirion_end", (e, id) => (e.msg.includes("ended: done") ? `Tirion finished ${id}` : `Tirion stopped on ${id}: ${reasonIn(e.msg)}`)],
  ["tirion_retryable", (_e, id) => `Tirion lost its connection on ${id} and tries again`],
  ["rule_check_fail", (e, id) => `${id} broke a crew rule: ${reasonIn(e.msg)}`],
  ["tests_pass", (_e, id) => `Tests pass for ${id}`],
  ["tests_fail", (_e, id) => `Tests fail for ${id}`],
  ["retry", (_e, id) => `${id} goes back for another try`],
  ["pushed", (_e, id) => `Pushed ${id} for the checks`],
  ["pr_opened", (e, id) => `Opened ${prWords(e)} for ${id}, waiting for the checks`],
  ["gate_wait", (_e, id) => `Still waiting for the checks of ${id}`],
  ["verifier_reject", (e, id) => `The Verifier said no to ${id}: ${reasonIn(e.msg)}`],
  ["gate_fail", gateFailWords],
  ["gate_pass", (_e, id) => `All checks passed for ${id}`],
  ["rework", (e, id) => (e.agent === "gatekeeper" ? `Sent ${id} back to the Builder` : null)],
  ["merged", (e) => `Merged ${prWords(e)}`],
  ["reconciled", reconciledWords],
  ["pr_closed", (e) => `Closed ${prWords(e)}`],
  ["report_written", () => "Wrote the morning report"],
]);

/** Cut to fit, with the item's id at the end when the text doesn't name it. */
function withId(text: string, id: string | undefined): string {
  if (id === undefined || text.includes(id)) return cut(text);
  return `${cut(text, TEXT_CHARS - id.length - 3)} (${id})`;
}

function endWords(kind: EndKind, id: string, reason: string): string {
  if (kind === "fixed") return `${id} was already fixed by another merge`;
  return kind === "person" ? `${id} needs a person: ${reason}` : `Gave up on ${id}: ${reason}`;
}

// ---- how each item ended ----

/** A merge, or one the crew only found out about after a restart. */
function isMergeEvent(e: LogEvent): boolean {
  return e.event === "merged" || (e.event === "reconciled" && (e.msg.includes("already merged") || e.msg.includes("to MERGED")));
}

/** `tried`: the crew worked on the item, so it counts as given up, as in the morning report. */
function endKind(e: LogEvent, tried: ReadonlySet<string>): EndKind | undefined {
  if (e.item === undefined) return undefined;
  if (isMergeEvent(e)) return "merged";
  if (e.event === "needs_person") return "person";
  if (e.event !== "skipped") return undefined;
  return tried.has(e.item) ? "skipped" : "fixed";
}

function toEnd(e: LogEvent, kind: EndKind, t: number, item: WorkItem | undefined, words: string | undefined): ReplayEnd {
  const url = safeUrl(e.data?.url) ?? safeUrl(item?.prUrl);
  const pr = prNumberOf(url ?? "") ?? prNumberOf(e.msg) ?? item?.prNumber;
  const fallback = kind === "merged" ? (item?.title ?? prWords(e)) : reasonIn(e.msg);
  return { kind, t, text: cut(words ?? fallback), ...(pr === undefined ? {} : { pr }), ...(url === undefined ? {} : { url }) };
}

/** SonarQube's whole message where there is one: the title is cut and starts with the file, which the page shows anyway. */
function toItem(id: string, item: WorkItem | undefined, end: ReplayEnd | undefined): ReplayItem {
  const line = item?.lines === undefined ? "" : `:${item.lines[0]}`;
  return { id, title: cut(item?.message ?? item?.title ?? ""), file: item === undefined ? "" : `${item.file}${line}`, ...(end === undefined ? {} : { end }) };
}

// ---- the data ----

/** Minutes east of UTC in an ISO timestamp. */
function offsetOf(iso: string): number {
  const m = /([+-])(\d{2}):(\d{2})$/.exec(iso);
  return m === null ? 0 : (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
}

function zoneText(offset: number): string {
  const abs = Math.abs(offset);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `UTC${offset < 0 ? "-" : "+"}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

const ms = (e: { ts: string }): number => Date.parse(e.ts);

interface Night {
  events: LogEvent[];
  start: string;
  end: string;
  over?: string;
}

/** The night's own events: up to `run_end` and the report right after it, without reports written again days later. */
function nightOf(all: readonly LogEvent[]): Night {
  // `run_end` with `abandoned` is written by a later `--new-run`, maybe days after the crew stopped.
  const events = all.filter((e) => !Number.isNaN(ms(e)) && e.data?.abandoned !== true).sort((a, b) => ms(a) - ms(b));
  const first = events[0];
  if (first === undefined) throw new Error("the run log has no events");
  const over = events.filter((e) => e.event === "run_end").at(-1)?.ts;
  const own = events.filter((e) => over === undefined || ms(e) <= Date.parse(over));
  const report = over === undefined ? undefined : events.find((e) => e.event === "report_written" && ms(e) > Date.parse(over) && ms(e) - Date.parse(over) <= LAST_SCENE_MS);
  if (report !== undefined) own.push(report);
  return { events: own, start: first.ts, end: (own.at(-1) ?? first).ts, ...(over === undefined ? {} : { over }) };
}

/** Points where the value changes. */
function changes(points: readonly Point[]): Point[] {
  return points.filter((p, i) => i === 0 || p[1] !== points[i - 1]?.[1]);
}

function costPoints(events: readonly LogEvent[], at: (ts: string) => number): Point[] {
  let sum = 0;
  return events.flatMap((e): Point[] => {
    const usd = e.event === "tirion_end" ? e.data?.costUsd : undefined;
    if (typeof usd !== "number" || !Number.isFinite(usd)) return [];
    sum += usd;
    return [[at(e.ts), Math.round(sum * 10_000) / 10_000]];
  });
}

const WORK: ReadonlySet<string> = new Set(["tirion_start", "item_added", "merged", "run_end", "restart_detected", "resume"]);

/** From each `queue_empty` to the next sign of work, or the end. */
function idleSpans(night: Night, at: (ts: string) => number): Point[] {
  const spans: Point[] = [];
  let from: number | undefined;
  for (const e of night.events) {
    if (e.event === "queue_empty") from ??= at(e.ts);
    if (from === undefined || !WORK.has(e.event)) continue;
    spans.push([from, at(e.ts)]);
    from = undefined;
  }
  // Still idle at the last frame of a log without an end.
  if (from !== undefined) spans.push([from, at(night.end) + 1]);
  return spans;
}

function endsOf({ events, start }: Night, opts: ReplayOptions, at: (ts: string) => number): Map<string, ReplayEnd> {
  const byId = new Map((opts.items ?? []).map((i) => [i.id, i]));
  const tried = new Set(events.filter((e) => e.agent !== "scout").map((e) => e.item ?? ""));
  const ends = new Map<string, ReplayEnd>();
  for (const e of events) {
    const kind = endKind(e, tried);
    const id = e.item ?? "";
    // A PR merged before the night isn't the night's merge, as in the morning report.
    if (kind === "merged" && mergedBefore(byId.get(id), start)) continue;
    if (kind !== undefined && !ends.has(id)) ends.set(id, toEnd(e, kind, at(e.ts), byId.get(id), opts.words?.get(id)));
  }
  return ends;
}

/** The events to show. A `gate_fail` right after the Verifier's verdict on the same item only repeats it. */
function shownEvents(events: readonly LogEvent[], ends: ReadonlyMap<string, ReplayEnd>, at: (ts: string) => number): ReplayEvent[] {
  const before = new Map<string, string>();
  return events.flatMap((e) => {
    const id = e.item ?? "";
    const repeats = e.event === "gate_fail" && before.get(id) === "verifier_reject";
    before.set(id, e.event);
    if (repeats) return [];
    const end = e.event === "skipped" || e.event === "needs_person" ? ends.get(id) : undefined;
    const text = end === undefined ? (WORDS.get(e.event)?.(e, id) ?? null) : endWords(end.kind, id, end.text);
    if (text === null) return [];
    return [{ t: at(e.ts), agent: e.agent, event: e.event, text: withId(text, e.item), ...(e.item === undefined ? {} : { item: e.item }) }];
  });
}

/** Everything the page shows, from the run's `run.log.jsonl` and `metrics.jsonl`. Reads only. */
export function replayData(runDir: string, opts: ReplayOptions = {}): ReplayData {
  const night = nightOf(readEvents(runDir));
  const startMs = Date.parse(night.start);
  const length = Math.max(1, (Date.parse(night.end) - startMs) / 1000);
  const at = (ts: string): number => Math.max(0, (Date.parse(ts) - startMs) / 1000);
  const offset = offsetOf(night.start);
  const ends = endsOf(night, opts, at);
  const events = shownEvents(night.events, ends, at);
  const byId = new Map((opts.items ?? []).map((i) => [i.id, i]));
  const ids = new Set([...events.flatMap((e) => (e.item === undefined || e.agent === "scout" ? [] : [e.item])), ...ends.keys()]);
  const issues = readMetrics(runDir).filter((m) => typeof m.openIssues === "number" && ms(m) <= Date.parse(night.end));
  return {
    runId: night.events[0]?.run ?? "",
    zone: opts.timezone ?? zoneText(offset),
    offset,
    start: night.start,
    end: night.end,
    length,
    events,
    items: [...ids].map((id) => toItem(id, byId.get(id), ends.get(id))),
    issues: changes(issues.map((m): Point => [at(m.ts), m.openIssues])),
    costs: costPoints(night.events, at),
    restarts: outagesOf(night.events).map((o) => at(o.backAt)),
    idle: idleSpans(night, at),
    ...(night.over === undefined ? {} : { over: at(night.over) }),
  };
}

// ---- the page ----

const C = COLOURS;
/** A lit card stays dark enough that lighting up is no flash (WCAG: less than 10% of the brightest white). */
export const LIT_PANEL = "#2b3c69";

const CSS = `
*{box-sizing:border-box}html{font-size:max(10px,min(1.25vw,2.222vh))}
body{margin:0;background:${C.page};color:${C.text};font:1rem/1.35 system-ui,-apple-system,"Segoe UI",sans-serif}
main{height:100vh;padding:1.25rem 2rem 1rem;display:grid;gap:.9rem;grid-template-rows:auto minmax(0,1fr) 8.8rem 10.8rem auto auto}
h1,h2,p,ol,dl,dd{margin:0;padding:0}a{color:${C.accent}}
header{display:flex;justify-content:space-between;align-items:flex-start}
h1{font-size:1.25rem;font-weight:600}.sub{color:${C.muted}}
.clock{text-align:right;line-height:1}#clock{font-size:3.4rem;font-weight:700;font-variant-numeric:tabular-nums}.clock .sub{font-size:.9rem;margin-top:.3rem}
#now{display:grid;grid-template-columns:auto minmax(0,1fr);gap:0 1.75rem;align-items:center;align-content:center;border-left:.4rem solid ${C.accent};padding-left:1.4rem}
#now[data-end=merged]{border-color:${C.good}}#now[data-end=skipped]{border-color:${C.bad}}#now[data-end=person]{border-color:${C.mid}}
#now-id{font-size:3.6rem;font-weight:700;line-height:1.1;white-space:nowrap}
#now-title{font-size:1.6rem;line-height:1.22}#now-file{color:${C.accent};font-size:1.05rem}#now-result{color:${C.muted};font-size:1.05rem;-webkit-line-clamp:1}
.clamp{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;overflow-wrap:anywhere}
.cards{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:.8rem}
.card{--glow:0;border-radius:.75rem;padding:.7rem .9rem;overflow:hidden;border:.13rem solid color-mix(in srgb,${C.accent} calc(var(--glow)*100%),${C.line});background:color-mix(in srgb,${LIT_PANEL} calc(var(--glow)*100%),${C.panel})}
.card[data-on=yes]{box-shadow:inset 0 .28rem ${C.accent}}
.card h2{font-size:1.15rem;color:${C.accent}}.card .role{font-size:.8rem;color:${C.muted}}
.card .does{margin-top:.35rem;font-size:1.02rem;line-height:1.28;-webkit-line-clamp:3;opacity:calc(.68 + .32*var(--glow))}
.facts{display:grid;grid-template-columns:minmax(0,2fr) minmax(0,3fr);gap:.8rem}
.counters{display:grid;grid-template-columns:1fr 1fr;gap:.8rem}
.counters div{background:${C.panel};border-radius:.75rem;padding:.5rem 1rem;display:flex;flex-direction:column-reverse;justify-content:center}
.counters dd{font-size:2.3rem;font-weight:700;line-height:1.1;font-variant-numeric:tabular-nums}.counters dt{color:${C.muted};font-size:.95rem}
#merged{color:${C.good}}#given-up{color:${C.bad}}
.recent{list-style:none;background:${C.panel};border-radius:.75rem;padding:.6rem 1rem;display:grid;grid-template-rows:repeat(6,1fr);align-items:center}
.recent li{display:grid;grid-template-columns:3.2rem 7rem minmax(0,1fr);gap:.5rem;min-height:1.5rem}.recent li:first-child{font-weight:600}
.recent span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.recent span:first-child{color:${C.muted};font-variant-numeric:tabular-nums}.recent span:nth-child(2){color:${C.accent};text-transform:capitalize}
.line{position:relative;height:3.6rem}
.track{position:absolute;inset:0;background:${C.panel};border-radius:.5rem}.track::after{content:"";position:absolute;left:0;right:0;top:50%;border-top:1px solid ${C.line}}
#seek{position:absolute;inset:0;width:100%;height:100%;margin:0;appearance:none;background:none;cursor:pointer}
#seek::-webkit-slider-runnable-track{height:100%}
#seek::-webkit-slider-thumb{appearance:none;width:4px;height:100%;background:${C.text};border-radius:2px}
#seek::-moz-range-thumb{width:4px;height:3.6rem;border:0;background:${C.text};border-radius:2px}
.mark{position:absolute;width:.85rem;height:.85rem;margin-left:-.425rem;visibility:hidden;opacity:calc(1 - var(--up,0));transform:translateY(calc(var(--up,0)*-1.6rem))}
.mark::before{content:"";position:absolute;inset:0}
.merged::before{background:${C.good};border-radius:50%}.skipped::before{background:${C.bad};clip-path:polygon(50% 0,100% 50%,50% 100%,0 50%)}.person::before{background:${C.mid};clip-path:polygon(50% 0,100% 100%,0 100%)}
.line .merged{top:.55rem}.line .skipped,.line .person{bottom:.55rem}
.restart{position:absolute;top:0;bottom:0;width:0;border-left:.15rem dashed ${C.mid};visibility:hidden;pointer-events:none}
.hours{position:relative;height:1.3rem;color:${C.muted};font-size:.9rem;margin-top:.2rem}.hours span{position:absolute;transform:translateX(-50%)}.hours span:first-child{transform:none}
.controls{display:flex;align-items:center;gap:.8rem}
button,.speeds label{font:inherit;color:${C.text};background:${C.panel};border:1px solid ${C.line};border-radius:.5rem;padding:.35rem .9rem;cursor:pointer}
#play{min-width:5.2rem;font-weight:600}
.speeds{display:flex;align-items:center;gap:.4rem;border:0;margin:0 0 0 .8rem;padding:0;color:${C.muted}}.speeds span{margin-right:.3rem}
.speeds input{position:absolute;opacity:0}.speeds label:has(:checked){border-color:${C.accent};color:${C.accent}}
:focus-visible,.speeds label:has(:focus-visible){outline:.15rem solid ${C.accent};outline-offset:.15rem}
.legend{margin-left:auto;display:flex;gap:1.2rem;color:${C.muted};font-size:.95rem}.legend span{display:flex;align-items:center;gap:.4rem}
.legend .mark{position:relative;margin:0;visibility:visible}.legend .restart{position:static;visibility:visible;height:1rem}
@media(max-width:800px){html{font-size:16px}main{height:auto;padding:1rem;grid-template-rows:none;grid-template-columns:minmax(0,1fr)}
header{gap:1rem}#clock{font-size:2.2rem}#now{grid-template-columns:minmax(0,1fr);min-height:14rem}#now-id{font-size:2.4rem}#now-title{font-size:1.3rem}.clamp,#now-result{-webkit-line-clamp:4}
.cards,.facts{grid-template-columns:minmax(0,1fr)}.card{min-height:6.6rem}.recent li{grid-template-columns:3rem 5.6rem minmax(0,1fr)}
.controls,.legend{flex-wrap:wrap}.speeds,.legend{margin-left:0}.mark{width:.6rem;height:.6rem;margin-left:-.3rem}}
`;

const CARDS: readonly [string, string, string][] = [
  ["scout", "Scout", "finds the work"],
  ["planner", "Planner", "writes a plan per item"],
  ["builder", "Builder", "sends Tirion to fix it"],
  ["gatekeeper", "Gatekeeper", "merges it or says no"],
  ["reporter", "Reporter", "writes the morning report"],
];

const COUNTERS: readonly [string, string][] = [
  ["merged", "merged"],
  ["issues", "open issues"],
  ["given-up", "given up"],
  ["cost", "Tirion cost so far"],
];

const cardHtml = ([id, name, role]: readonly [string, string, string]): string =>
  `<section class="card" id="card-${id}"><h2>${name}</h2><p class="role">${role}</p><p class="does clamp" id="does-${id}"></p></section>`;
const counterHtml = ([id, label]: readonly [string, string]): string => `<div><dt>${label}</dt><dd id="${id}"></dd></div>`;
const recentHtml = (i: number): string => `<li><span id="when-${i}"></span><span id="who-${i}"></span><span id="what-${i}"></span></li>`;
const speedHtml = (s: number): string => `<label><input type="radio" name="speed" value="${s}">${s} s</label>`;

const percent = (t: number, data: ReplayData): string => `${Math.round((t / data.length) * 100_000) / 1000}%`;

function markHtml(item: ReplayItem, data: ReplayData): string {
  const { end } = item;
  if (end === undefined || end.kind === "fixed") return "";
  const label = escapeHtml([item.id, ...(end.pr === undefined ? [] : [`PR #${end.pr}`]), end.text].join(" · "));
  const attrs = `class="mark ${end.kind}" data-t="${end.t}" style="left:${percent(end.t, data)}" title="${label}"`;
  return end.url === undefined ? `<span ${attrs}></span>` : `<a ${attrs} aria-label="${label}" href="${escapeHtml(end.url)}" target="_blank" rel="noopener"></a>`;
}

const HOUR = 3600;

/** Seconds between two labels, so that any run gets a handful. */
function labelStep(length: number): number {
  return [600, HOUR / 2, HOUR, 2 * HOUR, 4 * HOUR].find((s) => length / s <= 12) ?? 24 * HOUR;
}

/** The start, then every full hour (or part of one in a short run) that has room for its label. */
export function hourLabels(data: ReplayData): { t: number; text: string }[] {
  const step = labelStep(data.length);
  const startMs = Date.parse(data.start) + data.offset * 60_000;
  const text = (t: number): string => new Date(startMs + t * 1000).toISOString().slice(11, 16);
  const labels = [{ t: 0, text: text(0) }];
  const first = (step - ((startMs / 1000) % step)) % step;
  for (let t = first; t <= data.length * 0.98; t += step) if (t >= data.length * 0.06) labels.push({ t, text: text(t) });
  return labels;
}

function dateText(data: ReplayData): string {
  const day = (iso: string): Date => new Date(Date.parse(iso) + data.offset * 60_000);
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).formatRange(day(data.start), day(data.end));
}

/** JSON that can't end its own script block. */
const jsonForScript = (data: ReplayData): string => JSON.stringify(data).replaceAll("<", String.raw`\u003c`);

/** The functions' source; `__name` is a helper that tsx's compiler calls inside them. */
function pageScript(): string {
  return ["const __name = (f) => f;", ...PAGE_FUNCTIONS.map(String), "startReplay(document, window);"].join("\n");
}

/** The whole page. Its policy forbids every request, so it can't load anything even by mistake. */
export function replayHtml(data: ReplayData): string {
  const e = escapeHtml;
  const hours = hourLabels(data).map((h) => `<span style="left:${percent(h.t, data)}">${h.text}</span>`);
  const restarts = data.restarts.map((t) => `<i class="restart" data-t="${t}" style="left:${percent(t, data)}"></i>`);
  return [
    `<!doctype html>`,
    `<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`,
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:">`,
    `<link rel="icon" href="data:,"><title>Night Crew · replay of ${e(data.runId)}</title><style>${CSS}</style></head><body><main>`,
    `<header><div><h1>Night Crew · replay of the real log</h1><p class="sub">Run ${e(data.runId)} · ${e(dateText(data))}</p></div>`,
    `<div class="clock"><div id="clock"></div><p class="sub">${e(data.zone)}</p></div></header>`,
    `<section id="now" aria-label="The item the crew works on now"><div id="now-id"></div><div><p id="now-title" class="clamp"></p><p id="now-file"></p><p id="now-result" class="clamp"></p></div></section>`,
    `<div class="cards">${CARDS.map(cardHtml).join("")}</div>`,
    `<div class="facts"><dl class="counters">${COUNTERS.map(counterHtml).join("")}</dl><ol class="recent" aria-label="Last events">${[0, 1, 2, 3, 4, 5].map(recentHtml).join("")}</ol></div>`,
    `<div><div class="line"><div class="track"></div>${restarts.join("")}<input id="seek" type="range" min="0" max="${data.length}" step="any" value="0" aria-label="Time of the night">`,
    `${data.items.map((i) => markHtml(i, data)).join("")}</div><div class="hours">${hours.join("")}</div></div>`,
    `<div class="controls"><button type="button" id="play">Play</button><button type="button" id="again">Start again</button>`,
    `<fieldset class="speeds" aria-label="Length of the replay"><span>Whole night in</span>${[30, 60, 120].map(speedHtml).join("")}</fieldset>`,
    `<div class="legend"><span><i class="mark merged"></i>merged</span><span><i class="mark skipped"></i>given up</span>`,
    data.items.some((i) => i.end?.kind === "person") ? `<span><i class="mark person"></i>needs a person</span>` : "",
    data.restarts.length > 0 ? `<span><i class="restart"></i>restart</span>` : "",
    `</div></div></main><script type="application/json" id="data">${jsonForScript(data)}</script><script>${pageScript()}</script></body></html>`,
    "",
  ].join("\n");
}

/** Every text of the data, masked like the log. */
function maskData(data: ReplayData, env: NodeJS.ProcessEnv): ReplayData {
  const hide = (text: string): string => mask(text, env);
  const maskEnd = (end: ReplayEnd): ReplayEnd => ({ ...end, text: hide(end.text), ...(end.url === undefined ? {} : { url: hide(end.url) }) });
  return {
    ...data,
    events: data.events.map((e) => ({ ...e, text: hide(e.text) })),
    items: data.items.map((i) => ({ ...i, title: hide(i.title), file: hide(i.file), ...(i.end === undefined ? {} : { end: maskEnd(i.end) }) })),
  };
}

/** Write `REPLAY.html` next to the log and return its path. */
export function writeReplay(runDir: string, opts: ReplayOptions = {}): string {
  const path = join(runDir, REPLAY_HTML);
  writeTextAtomic(path, replayHtml(maskData(replayData(runDir, opts), opts.env ?? process.env)));
  return path;
}
