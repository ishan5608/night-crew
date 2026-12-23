/**
 * The replay of a night (step 13): `runs/<run-id>/REPLAY.html`, one self-contained page that plays the real log. This file
 * reads the log and writes the page; what runs inside the page is in `replaypage.ts`.
 */
import { join } from "node:path";
import { GATE_FAILED } from "../agents/gatekeeper.js";
import type { CrewConfig } from "./config.js";
import { escapeHtml } from "./html.js";
import { readEvents, readMetrics } from "./log.js";
import { mask } from "./mask.js";
import { mergedBefore, outagesOf } from "./night.js";
import {
  clockAt, endedItems, logRows, markText, nowText, PAGE_FUNCTIONS, signOf, stateAt, traceRows, unbroken,
  type EndedItem, type EndKind, type NightState, type Point, type ReplayData, type ReplayEnd, type ReplayEvent, type ReplayItem,
} from "./replaypage.js";
import { trimTrailingSlashes } from "./sonar.js";
import { writeTextAtomic } from "./state.js";
import { BASE_CSS, keyHtml, panelHtml, statusBarHtml, THEME, type StatusWindow } from "./theme.js";
import type { LogEvent, WorkItem } from "./types.js";

export const REPLAY_HTML = "REPLAY.html";
export const REPORT_PAGE = "MORNING_REPORT.html";
/** The pages' policy forbids every request, so they can't load anything even by mistake. */
export const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:";
export const TEXT_CHARS = 140;
/** A report written this soon after the run's end is the night's last scene; a later one isn't part of the night. */
const LAST_SCENE_MS = 10 * 60_000;

/** Addresses for the status bar. `video` and `code` show only together with `home`, the shell's address. */
export interface PageLinks {
  home?: string | undefined;
  video?: string | undefined;
  code?: string | undefined;
}

export interface ReplayOptions extends PageLinks {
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

const T = THEME;

/** The marks, restart lines and hour labels of the sky, which the shell (`shell.ts`) shows too. */
export const SKY_CSS = `
.restart{position:absolute;top:0;bottom:0;border-left:1px dashed ${T.amber};pointer-events:none}
.mark{position:absolute;width:1.3rem;height:1.3rem;margin:-.65rem 0 0 -.65rem;padding:0;border:0;min-height:0;background:none;color:${T.amber};text-decoration:none}
.mark::before{position:absolute;inset:0;font-size:1.4rem;font-weight:700;line-height:1.3rem;text-align:center}.skipped::before{content:"×"}.person::before{content:"▲";font-size:1rem}
.merged::before{content:"";inset:.2rem;background:${T.cyan};clip-path:polygon(50% 0,64% 36%,100% 50%,64% 64%,50% 100%,36% 64%,0 50%,36% 36%)}.s1::before{inset:.34rem}.s3::before{inset:.04rem}
.mark:hover,.mark[data-pin=yes]{background:${T.raised};outline:1px solid ${T.cyan}}.mark:focus-visible{outline:2px solid ${T.cyan}}
.hours{position:absolute;inset:auto 0 .1rem;height:1.4rem;line-height:1.4rem;font-size:.87rem;color:${T.slate};pointer-events:none}.hours span{position:absolute;transform:translateX(-50%)}.hours span:first-child{transform:none}
`;

/** The sky's part of a phone's media query. */
export const SKY_PHONE_CSS = `.hours span:nth-child(even){display:none}.mark{width:1rem;height:1rem;margin:-.5rem 0 0 -.5rem}.mark::before{line-height:1rem}.merged::before{inset:.1rem}.s1::before{inset:.2rem}.s3::before{inset:0}`;

const CSS = `${BASE_CSS}${SKY_CSS}
html{font-size:clamp(15px,min(1.2vw,1.95vh),26px)}
main{display:grid;height:100vh;min-height:600px;padding:.5rem 1rem 2.3rem;gap:.85rem .8rem;grid-template:"head head head" auto "crew now log" minmax(0,1fr) "sky sky sky" 27vh "keys keys keys" auto/minmax(0,26fr) minmax(0,42fr) minmax(0,32fr)}
header{grid-area:head;display:flex;justify-content:space-between;align-items:center;gap:1rem;line-height:1.2}h1 span{font-weight:400}
.clock{white-space:nowrap}#clock{font-size:1.87rem;font-weight:700}
.clamp{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;overflow-wrap:anywhere}
#crew{grid-area:crew}#agents{height:100%;display:grid;grid-template-rows:repeat(5,minmax(0,1fr));gap:.15rem;line-height:1.3}
#agents button{--glow:0;display:flex;flex-direction:column;justify-content:flex-start;width:100%;height:100%;padding:0 .4rem;overflow:hidden;text-align:left;border-color:transparent;background:color-mix(in srgb,${T.raised} calc(var(--glow)*100%),${T.panel})}
#agents button:hover{background:${T.raised}}#agents button[aria-pressed=true]{border-color:${T.cyan}}
.agent{display:flex;gap:.5rem;white-space:nowrap}.agent .name{color:${T.blue};font-weight:700}.role{font-size:.87rem;overflow:hidden;text-overflow:ellipsis}.spin{margin-left:auto;color:${T.cyan}}
.does{opacity:calc(.7 + .3*var(--glow))}
#now{grid-area:now;display:flex;flex-direction:column;gap:.35rem;line-height:1.35}
.top{display:flex;justify-content:space-between;align-items:baseline;gap:1rem}#now-id{font-size:1.87rem;font-weight:700;line-height:1.2;color:${T.blue}}
#now-finding{font-size:1.2rem}#now-file{overflow-wrap:anywhere;min-height:1.35em}#now-result{min-height:2.7em}#now[data-end=merged] #now-result{color:${T.cyan}}#now[data-end=skipped] #now-result,#now[data-end=person] #now-result{color:${T.amber}}
#now{container:now/inline-size}#pipeline{display:flex;flex-wrap:wrap;margin:.2rem 0;white-space:pre}@container now (min-width:70ch){#pipeline{font-size:1.2rem}}#pipeline[data-show=no]{visibility:hidden}#pipeline li+li::before{content:" ─ ";color:${T.slate}}
#pipeline li{color:${T.slate}}#pipeline [data-state=done]>span{color:${T.cyan}}#pipeline [data-state=running]{color:${T.text}}#pipeline [data-state=running]>span{color:${T.cyan}}#pipeline [data-state=failed]{color:${T.amber}}
#try{margin-left:1rem;color:${T.amber}}
.said{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
#trace{flex:1;min-height:0;display:flex;flex-flow:column-reverse wrap;align-content:flex-start;overflow:hidden;color:${T.slate}}#trace li{width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
@media(max-height:600px){#trace{display:none}}
.counters{display:grid;grid-template-columns:repeat(4,auto);justify-content:space-between;gap:.8rem;margin-top:auto}.counters div{display:flex;flex-direction:column-reverse}
.counters dd{font-size:1.87rem;font-weight:700;line-height:1.2}.counters dt{font-size:.87rem}#merged{color:${T.cyan}}#given-up{color:${T.amber}}
#log{grid-area:log;display:flex;flex-direction:column;gap:.3rem;line-height:1.35}
#rows{position:relative;flex:1;min-height:0;display:flex;flex-flow:column-reverse wrap;align-content:flex-start;overflow:hidden}#rows li{width:100%}
#rows button{display:grid;grid-template-columns:5ch 10ch 1ch minmax(0,1fr);gap:.6ch;width:100%;padding:.05rem .2rem;border:0;text-align:left;background:none}
#rows button:hover,#rows [data-chosen=yes] button{background:${T.raised}}#rows [data-chosen=yes] .when{color:${T.cyan}}.when{color:${T.slate}}.agent-name{color:${T.blue}}
.sign{color:${T.amber}}[data-sign="●"] .sign{color:${T.cyan}}#log[data-find=yes] .clamp{-webkit-line-clamp:1}#log[data-find=yes] #rows{justify-content:flex-end}
#find-box{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:.2rem .5rem}#find-box>span{color:${T.cyan}}#find-count{grid-column:1/-1;color:${T.slate}}
#sky{grid-area:sky;padding:0;cursor:crosshair;touch-action:pan-y;user-select:none}#sky:has(#seek:focus-visible){outline:2px solid ${T.cyan};outline-offset:1px}
#told{position:absolute;top:.55rem;left:.8rem;right:.8rem;line-height:1.3;pointer-events:none}#sky-info,#legend{width:fit-content;max-width:100%;background:${T.panel}}#sky-info{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#legend{display:flex;gap:1.5rem;color:${T.slate}}#legend i{font-style:normal;color:${T.amber}}#legend i.star{color:${T.cyan}}
#plot{position:absolute;inset:0 1.2rem}#field{position:absolute;inset:2rem 0 1.6rem}
#playhead{position:absolute;top:1.9rem;bottom:0;left:100%;width:2px;margin-left:-1px;background:${T.cyan};pointer-events:none}
#seek{position:absolute;inset:auto 0 0;width:100%;height:1.6rem;margin:0;opacity:0;pointer-events:none}
.controls{grid-area:keys;display:flex;align-items:center;justify-content:flex-start;gap:.4rem;white-space:nowrap}.speeds{margin-left:auto}#play-text{display:inline-block;min-width:5ch}
.speeds{display:flex;align-items:center;gap:.25rem;border:0;color:${T.slate}}.speeds label{position:relative;display:flex;align-items:center;padding:.2rem .4rem;border:1px solid ${T.line};border-radius:2px;color:${T.text};cursor:pointer}
.speeds input{position:absolute;inset:0;margin:0;opacity:0;cursor:pointer}.speeds label:has(:checked){border-color:${T.cyan};color:${T.cyan}}.speeds label:has(:focus-visible){outline:2px solid ${T.cyan};outline-offset:1px}
#keys-box{max-width:min(40rem,calc(100vw - 2rem));padding:1rem 1.2rem;color:${T.text};background:${T.panel};border:1px solid ${T.cyan};border-radius:2px}#keys-box::backdrop{background:${T.night};opacity:.7}
#keys-box dl{display:grid;grid-template-columns:auto 1fr;gap:.2rem 1.2rem;margin:.6rem 0 1rem}#keys-box dt{color:${T.slate}}
@media(max-width:800px){html{font-size:15px}main{height:auto;min-height:0;padding:.8rem .8rem calc(40px + .8rem);gap:1.1rem;grid-template:"head" auto "now" auto "sky" 160px "keys" auto "crew" auto "log" auto/minmax(0,1fr)}
header{flex-direction:column-reverse;align-items:flex-start;gap:.3rem}h1{overflow-wrap:anywhere}#now{min-height:21rem}#trace{display:none}.clamp{-webkit-line-clamp:4}.counters{grid-template-columns:repeat(2,1fr)}
#agents{height:auto;grid-template-rows:none}#agents button{min-height:4.6rem;padding:.3rem .4rem}.does{-webkit-line-clamp:2}
.controls{flex-wrap:wrap;justify-content:flex-start;gap:.5rem}.controls label{min-height:40px}.speeds{flex-wrap:wrap}
#rows{flex-wrap:nowrap}#rows li:nth-child(n+9){display:none}#rows button{padding:.3rem .2rem}#sky-info{white-space:normal;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3}#legend{gap:.8rem;font-size:.87rem}#legend .tip{display:none}
${SKY_PHONE_CSS}}
`;

const AGENTS: readonly [string, string][] = [
  ["scout", "finds the work"],
  ["planner", "writes the plans"],
  ["builder", "sends Tirion to fix it"],
  ["gatekeeper", "merges or says no"],
  ["reporter", "writes the report"],
];

const STEPS = ["plan", "fix", "tests", "PR", "gate", "merge"];
/** As many lines as the page's script fills; the tallest screen shows fewer. */
const ROWS = 40;

const KEYS: readonly [string, string][] = [
  ["space", "play or pause"],
  ["← →", "one minute back or on"],
  ["p n", "previous or next mark in the sky"],
  ["1 to 5", "show only this agent in the log; again shows all"],
  ["/", "find in the whole night: text, item, PR number or HH:MM"],
  ["↑ ↓ enter", "while finding: choose, then jump there"],
  ["esc", "close find or this list"],
  ["?", "this list"],
];

const speedHtml = (s: number): string => `<label><input type="radio" name="speed" value="${s}">${s} s</label>`;
const buttonHtml = (id: string, text: string, key: string): string => `<button type="button" id="${id}">${text} ${keyHtml(key)}</button>`;

function crewHtml(state: NightState): string {
  const rows = AGENTS.map(([id, role], i) => {
    const head = `<span class="agent"><span class="quiet">${i + 1}</span><span class="name">${id}</span><span class="role quiet">${role}</span><span class="spin" id="spin-${id}" aria-hidden="true"></span></span>`;
    return `<li><button type="button" id="card-${id}" aria-pressed="false">${head}<span class="does clamp" id="does-${id}">${escapeHtml(unbroken(state.cards[id]?.text ?? ""))}</span></button></li>`;
  });
  return panelHtml({ id: "crew", title: "crew", body: `<ol id="agents">${rows.join("")}</ol>` });
}

function nowHtml(state: NightState): string {
  const now = nowText(state);
  const e = escapeHtml;
  const steps = STEPS.map((s, i) => `<li id="step-${i}" data-state="waiting"><span id="sign-${i}" aria-hidden="true">·</span> ${s}<span class="said" id="said-${i}"></span></li>`);
  // Filled by the page's script for the item at work; the night's last picture has none.
  const trace = Array.from({ length: traceRows() }, (_, i) => `<li id="trace-${i}" hidden></li>`);
  const counters: [string, string, string][] = [
    ["merged", "merged", String(state.merged)],
    ["issues", "open issues", state.issues === null ? "n/a" : String(state.issues)],
    ["given-up", "given up", String(state.givenUp)],
    ["cost", "Tirion cost", `$${state.cost.toFixed(2)}`],
  ];
  const body = [
    `<div class="top"><span id="now-id">${e(now.id)}</span><a id="now-link" target="_blank" rel="noopener" hidden></a></div>`,
    `<p id="now-finding" class="clamp">${e(now.title)}</p><p id="now-file" class="quiet">${e(now.file)}</p>`,
    `<ol id="pipeline" aria-label="Steps of this item" data-show="no">${steps.join("")}<span id="try"></span></ol><p id="now-result" class="clamp">${e(now.result)}</p>`,
    `<ol id="trace" aria-label="This item's last steps, newest first">${trace.join("")}</ol>`,
    `<dl class="counters">${counters.map(([id, label, value]) => `<div><dt class="quiet">${label}</dt><dd id="${id}">${value}</dd></div>`).join("")}</dl>`,
  ];
  return panelHtml({ id: "now", title: "now", label: "The item the crew works on now", body: body.join("") });
}

function logHtml(data: ReplayData): string {
  const last = logRows(data, data.length, {}, ROWS);
  const e = escapeHtml;
  const rows = Array.from({ length: ROWS }, (_, i) => {
    const event = last[i];
    const [when, who, sign, what] = event === undefined ? ["", "", "", ""] : [clockAt(data, event.t).slice(0, 5), event.agent, signOf(data, event), unbroken(event.text)];
    const cells = `<span class="when" id="when-${i}">${when}</span><span class="agent-name" id="who-${i}">${e(who)}</span><span class="sign" id="mark-${i}">${sign}</span><span class="clamp" id="what-${i}">${e(what)}</span>`;
    return `<li id="row-${i}" data-sign="${sign}"${event === undefined ? " hidden" : ""}><button type="button" id="jump-${i}">${cells}</button></li>`;
  });
  const find = `<div id="find-box" hidden><span aria-hidden="true">/</span><input id="find-input" type="text" autocomplete="off" spellcheck="false" aria-label="Find an event" aria-describedby="find-count" placeholder="text, NC-016, #95 or 02:20">${buttonHtml("close", "Close", "esc")}<p id="find-count" role="status"></p></div>`;
  return panelHtml({ id: "log", title: "log", label: "Events, newest first", body: `${find}<ol id="rows">${rows.join("")}</ol>` });
}

function legendHtml(data: ReplayData): string {
  const person = data.items.some((i) => i.end?.kind === "person") ? `<span><i>▲</i> needs a person</span>` : "";
  const restart = data.restarts.length > 0 ? `<span><i>┆</i> restart</span>` : "";
  return `<div id="legend"><span><i class="star">✦</i> merged</span><span><i>×</i> given up</span>${person}${restart}<span class="tip">A larger star took longer. Point at one, or drag to another time.</span></div>`;
}

export interface SkyParts {
  restarts: string;
  /** `<div id="field">` with a mark per item that ended. */
  field: string;
  hours: string;
}

/** The sky's HTML, the same in the replay and in the shell: marks at their time and height, restarts and hours. */
export function skyParts(data: ReplayData): SkyParts {
  const heights = markHeights(data);
  const sizes = starSizes(data);
  const marks = endedItems(data).map((i) => markHtml(i, data, heights.get(i.id) ?? 50, sizes.get(i.id) ?? 2));
  const restarts = data.restarts.map((t) => `<i class="restart" data-t="${t}" style="left:${percent(t, data)}"></i>`);
  const hours = hourLabels(data).map((h) => `<span style="left:${percent(h.t, data)}">${h.text}</span>`);
  return { restarts: restarts.join(""), field: `<div id="field">${marks.join("")}</div>`, hours: `<div class="hours">${hours.join("")}</div>` };
}

function skyHtml(data: ReplayData): string {
  const { restarts, field, hours } = skyParts(data);
  const seek = `<input id="seek" type="range" min="0" max="${data.length}" step="any" value="${data.length}" aria-label="Time of the night">`;
  const plot = `<div id="plot">${restarts}${field}${hours}<i id="playhead"></i>${seek}</div>`;
  return panelHtml({ id: "sky", title: "sky", label: "Every merge and every item given up, by time", body: `<div id="told"><p id="sky-info" hidden></p>${legendHtml(data)}</div>${plot}` });
}

function controlsHtml(): string {
  const speeds = `<fieldset class="speeds" aria-label="Length of the replay"><span>Whole night in</span>${[30, 60, 120].map(speedHtml).join("")}</fieldset>`;
  const buttons = [
    buttonHtml("play", `<span id="play-text">Play</span>`, "space"),
    buttonHtml("back", "-1 min", "←"),
    buttonHtml("forward", "+1 min", "→"),
    buttonHtml("previous", "Previous", "p"),
    buttonHtml("next", "Next star", "n"),
    buttonHtml("find", "Find", "/"),
    speeds,
    buttonHtml("keys", "Keys", "?"),
  ];
  return `<div class="controls js">${buttons.join("")}</div>`;
}

function keysHtml(): string {
  const rows = KEYS.map(([key, does]) => `<dt>[${key}]</dt><dd>${does}</dd>`);
  return `<dialog id="keys-box" aria-labelledby="keys-title"><h2 id="keys-title">Keys</h2><dl>${rows.join("")}</dl><button type="button" id="keys-close">Close ${keyHtml("esc")}</button></dialog>`;
}

const percent = (t: number, data: ReplayData): string => `${Math.round((t / data.length) * 100_000) / 1000}%`;

/** From 0 to 1, always the same for the same text; one letter more or less gives a very different number. */
function hashOf(text: string): number {
  let h = 2_166_136_261;
  for (const c of text) h = Math.imul(h ^ (c.codePointAt(0) ?? 0), 16_777_619);
  h = Math.imul(h ^ (h >>> 15), 2_246_822_507);
  h = Math.imul(h ^ (h >>> 13), 3_266_489_909);
  return ((h ^ (h >>> 16)) >>> 0) / 2 ** 32;
}

/** The marks' part of the sky on the smallest desktop screen, 1280×640, and the side of a mark's box, in pixels. */
export const SKY = { width: 1208, height: 116, mark: 20 } as const;

/** How far two marks are apart, in boxes: from 1 on they don't overlap. */
function apart(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.max((Math.abs(a.x - b.x) * SKY.width) / SKY.mark, ((Math.abs(a.y - b.y) / 100) * SKY.height) / SKY.mark);
}

/** Item id → the height of its mark in percent, from a hash of the id. Where that place is taken, the hash's next one. */
export function markHeights(data: ReplayData): Map<string, number> {
  const placed: { id: string; x: number; y: number }[] = [];
  for (const item of endedItems(data)) {
    const x = item.end.t / data.length;
    const near = placed.filter((p) => (x - p.x) * SKY.width < SKY.mark);
    const room = (y: number): number => Math.min(1, ...near.map((p) => apart(p, { x, y })));
    const tries = Array.from({ length: 60 }, (_, n) => Math.round((9 + 82 * hashOf(`${item.id}/${n}`)) * 10) / 10);
    const best = Math.max(...tries.map(room));
    placed.push({ id: item.id, x, y: tries.find((y) => room(y) === best) ?? 50 });
  }
  return new Map(placed.map((p) => [p.id, p.y]));
}

/** Item id → 1, 2 or 3: the night's quickest third of the merges, the middle one and the slowest. */
export function starSizes(data: ReplayData): Map<string, number> {
  const merged = endedItems(data).filter((i) => i.end.kind === "merged");
  const took = new Map(merged.map((i) => [i.id, i.end.t - (data.events.find((e) => e.item === i.id && e.agent !== "scout")?.t ?? i.end.t)]));
  const sorted = [...took.values()].sort((a, b) => a - b);
  const rank = (seconds: number): number => sorted.indexOf(seconds) / sorted.length;
  return new Map([...took].map(([id, seconds]) => [id, 1 + Math.floor(rank(seconds) * 3)]));
}

/** A link to the PR, which works without JavaScript too; a button when the PR isn't known. */
function markHtml(item: EndedItem, data: ReplayData, height: number, size: number): string {
  const { end } = item;
  const star = end.kind === "merged" ? ` s${size}` : "";
  const attrs = `class="mark ${end.kind}${star}" data-t="${end.t}" data-item="${escapeHtml(item.id)}" style="left:${percent(end.t, data)};top:${height}%" aria-label="${escapeHtml(markText(data, item))}"`;
  return end.url === undefined ? `<button type="button" ${attrs}></button>` : `<a ${attrs} href="${escapeHtml(end.url)}" target="_blank" rel="noopener" draggable="false"></a>`;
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

export function dateText(data: Pick<ReplayData, "start" | "end" | "offset">): string {
  const day = (iso: string): Date => new Date(Date.parse(iso) + data.offset * 60_000);
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).formatRange(day(data.start), day(data.end));
}

/** JSON that can't end its own script block. */
export const jsonForScript = (data: unknown): string => JSON.stringify(data).replaceAll("<", String.raw`\u003c`);

/** The functions' source, then `start`; `__name` is a helper that tsx's compiler calls inside them. */
export function pageScript(functions: readonly ((...args: never[]) => unknown)[], start: string): string {
  return ["const __name = (f) => f;", ...functions.map(String), start].join("\n");
}

/** The status bar's addresses from the config. */
export function linksOf(config: Partial<Pick<CrewConfig, "reportBaseUrl" | "siteLinks">>): PageLinks {
  return { home: homeOf(config.reportBaseUrl), video: config.siteLinks?.video, code: config.siteLinks?.code };
}

/** The pages' own site: the folder above `reportBaseUrl`, where the shell is. */
export function homeOf(reportBaseUrl: string | undefined): string | undefined {
  const base = safeUrl(reportBaseUrl);
  return base === undefined ? undefined : new URL("..", `${trimTrailingSlashes(base)}/`).href;
}

/**
 * The status bar's windows, `current` marked. Those without a known address are left out; the last two need the shell's
 * address too. `replay: false` leaves out a replay that wasn't written.
 */
export function windowsOf({ home, video, code }: PageLinks, current: string, replay = true): StatusWindow[] {
  const link = (name: string, url: string | undefined): StatusWindow[] => {
    const href = home === undefined ? undefined : safeUrl(url);
    return href === undefined ? [] : [{ name, href }];
  };
  const page = (name: string, href: string): StatusWindow => (href === current ? { name, href, current: true } : { name, href });
  return [
    ...link("1:shell", home),
    ...(replay ? [page("2:replay", REPLAY_HTML)] : []),
    page("3:report", REPORT_PAGE),
    { name: "4:log", href: "run.log" },
    ...link("5:video", video),
    ...link("6:code", code),
  ];
}

/**
 * The whole page, under `PAGE_CSP`. It is written as the night's last picture, which is what a visitor without JavaScript sees.
 */
export function replayHtml(data: ReplayData, links: PageLinks = {}): string {
  const e = escapeHtml;
  const last = stateAt(data, data.length, 1);
  return [
    `<!doctype html>`,
    `<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`,
    `<meta http-equiv="Content-Security-Policy" content="${PAGE_CSP}">`,
    `<link rel="icon" href="data:,"><title>Night Crew · replay of ${e(data.runId)}</title><style>${CSS}</style><noscript><style>.js{display:none!important}</style></noscript></head><body><main>`,
    `<header><h1>night-crew replay <span class="quiet">· ${e(dateText(data))} · ${e(data.runId)}</span></h1>`,
    `<p class="clock"><span id="clock">${clockAt(data, data.length)}</span> <span class="quiet">${e(data.zone)}</span></p></header>`,
    crewHtml(last),
    nowHtml(last),
    logHtml(data),
    skyHtml(data),
    controlsHtml(),
    `</main>${keysHtml()}${statusBarHtml(windowsOf(links, REPLAY_HTML), `${last.merged} merged · ${last.givenUp} given up`)}<script type="application/json" id="data">${jsonForScript(data)}</script><script>${pageScript(PAGE_FUNCTIONS, "startReplay(document, window);")}</script></body></html>`,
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
  writeTextAtomic(path, replayHtml(maskData(replayData(runDir, opts), opts.env ?? process.env), opts));
  return path;
}
