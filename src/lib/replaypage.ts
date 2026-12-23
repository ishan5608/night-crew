/**
 * The replay page's own script (step 13). `replayHtml` copies the source of every function in `PAGE_FUNCTIONS` into the
 * page, so the page and the tests run the same code. That is why each one is a plain function declaration that uses only
 * its arguments and the other functions here: no imports, no module constants.
 *
 * The picture is always computed from the time and what the visitor chose (`View`), never from the picture before it, so
 * seeking back equals playing to there.
 */
import type { LogEvent } from "./types.js";

/** Every `t` is in seconds since the run's start. */
export interface ReplayEvent {
  t: number;
  agent: LogEvent["agent"];
  item?: string;
  event: string;
  text: string;
}

/** `fixed`: another merge had fixed it before the crew tried, so nobody gave up on it. */
export type EndKind = "merged" | "skipped" | "person" | "fixed";

export interface ReplayEnd {
  kind: EndKind;
  t: number;
  pr?: number;
  url?: string;
  /** What changed, or why it didn't merge. */
  text: string;
}

export interface ReplayItem {
  id: string;
  title: string;
  file: string;
  end?: ReplayEnd;
}

/** An item with a mark in the sky. */
export type EndedItem = ReplayItem & { end: ReplayEnd };

/** `[t, value]`, oldest first. */
export type Point = [number, number];

export interface ReplayData {
  runId: string;
  zone: string;
  /** Minutes east of UTC. */
  offset: number;
  /** ISO 8601, as in the log. */
  start: string;
  end: string;
  /** Seconds from start to end, at least 1. */
  length: number;
  events: ReplayEvent[];
  items: ReplayItem[];
  issues: Point[];
  /** Tirion's cost so far. */
  costs: Point[];
  restarts: number[];
  /** `[from, to]` while the queue was empty. */
  idle: Point[];
  /** When the run ended; absent for a run that is still going or was stopped hard. */
  over?: number;
}

export interface CardState {
  text: string;
  /** 1 while the agent acts, then down to 0. */
  glow: number;
  /** This is the agent that acts; at most one card at a time. */
  on: boolean;
}

export interface NightState {
  merged: number;
  givenUp: number;
  issues: number | null;
  cost: number;
  phase: "start" | "work" | "idle" | "over";
  item?: ReplayItem;
  /** The item's end, once it is reached. */
  end?: ReplayEnd;
  cards: Record<string, CardState>;
}

/** What the visitor chose. */
export interface View {
  /** The log shows only this agent. */
  agent?: string;
  /** The item of the mark that was clicked: `now` shows it until the time moves on. */
  pin?: string;
  /** The item of the mark under the pointer or with the focus. */
  point?: string;
  find?: { query: string; chosen: number };
}

/** How many entries of a list sorted by time are at or before `t`. */
export function countUpTo<T>(list: readonly T[], t: number, timeOf: (v: T) => number): number {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (timeOf(list[mid] as T) <= t) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** The last value at or before `t`; `before` when there is none yet. */
export function valueAt(points: readonly Point[], t: number, before: number | null): number | null {
  const n = countUpTo(points, t, (p) => p[0]);
  return points[n - 1]?.[1] ?? before;
}

export function isIdle(data: ReplayData, t: number): boolean {
  return data.idle.some(([from, to]) => t >= from && t < to);
}

/**
 * One agent's card: its last line, lit until another agent acts and then fading for `fade` seconds of the night. With an
 * empty queue nobody holds the work, so a scan lights up and fades by itself. After the run only the last agent stays lit.
 */
export function cardAt(data: ReplayData, agent: string, t: number, fade: number): CardState {
  let left: number | undefined;
  for (let i = countUpTo(data.events, t, (e) => e.t) - 1; i >= 0; i--) {
    const e = data.events[i] as ReplayEvent;
    if (e.agent === "crew") continue;
    if (e.agent === agent) {
      if (left !== undefined && t >= (data.over ?? Infinity)) return { text: e.text, glow: 0, on: false };
      const since = left ?? (isIdle(data, t) ? e.t : t);
      const glow = Math.max(0, 1 - (t - since) / Math.max(fade, 0.001));
      return { text: e.text, glow, on: left === undefined && glow === 1 };
    }
    left = e.t;
  }
  return { text: "", glow: 0, on: false };
}

/** The item of the last step that wasn't the Scout's: the Scout looks at items the crew isn't working on. */
export function itemAt(data: ReplayData, t: number): ReplayItem | undefined {
  for (let i = countUpTo(data.events, t, (e) => e.t) - 1; i >= 0; i--) {
    const e = data.events[i] as ReplayEvent;
    if (e.item !== undefined && e.agent !== "scout") return data.items.find((x) => x.id === e.item);
  }
  return undefined;
}

export function phaseAt(data: ReplayData, t: number, item: ReplayItem | undefined): NightState["phase"] {
  if (data.over !== undefined && t >= data.over) return "over";
  if (isIdle(data, t)) return "idle";
  return item === undefined ? "start" : "work";
}

/** The whole picture at `t`. `fade`: how many seconds of the night a card takes to go dark. `pin`: the item to show. */
export function stateAt(data: ReplayData, t: number, fade: number, pin?: string): NightState {
  const ended = data.items.filter((i) => i.end !== undefined && i.end.t <= t).map((i) => i.end?.kind);
  const pinned = data.items.find((i) => i.id === pin);
  const item = pinned ?? itemAt(data, t);
  const end = item?.end !== undefined && item.end.t <= t ? item.end : undefined;
  const cards: Record<string, CardState> = {};
  for (const agent of ["scout", "planner", "builder", "gatekeeper", "reporter"]) cards[agent] = cardAt(data, agent, t, fade);
  return {
    merged: ended.filter((k) => k === "merged").length,
    givenUp: ended.filter((k) => k === "skipped" || k === "person").length,
    issues: valueAt(data.issues, t, data.issues[0]?.[1] ?? null),
    cost: valueAt(data.costs, t, 0) ?? 0,
    phase: pinned === undefined ? phaseAt(data, t, item) : "work",
    ...(item === undefined ? {} : { item }),
    ...(end === undefined ? {} : { end }),
    cards,
  };
}

/** `HH:MM:SS` in the run's time zone. */
export function clockAt(data: Pick<ReplayData, "start" | "offset">, t: number): string {
  return new Date(Date.parse(data.start) + data.offset * 60_000 + Math.floor(t) * 1000).toISOString().slice(11, 19);
}

/** The `t` of a clock time like `23:41`; a time outside the run gives its nearer end. */
export function timeOfClock(data: Pick<ReplayData, "start" | "offset" | "length">, clock: string): number | undefined {
  const seconds = (text: string): number => {
    const [h = Number.NaN, m = Number.NaN, s = 0] = text.split(":").map(Number);
    return h < 24 && m < 60 && s < 60 ? h * 3600 + m * 60 + s : Number.NaN;
  };
  const t = (seconds(clock) - seconds(clockAt(data, 0)) + 86_400) % 86_400;
  if (Number.isNaN(t)) return undefined;
  if (t <= data.length) return t;
  return 86_400 - t < t - data.length ? 0 : data.length;
}

export interface Start {
  seconds: number;
  t: number;
  play: boolean;
}

/** What the address asks for: `#seconds=40&play` or `#at=23:41`. It plays by itself unless `at` is given. */
export function startFrom(data: Pick<ReplayData, "start" | "offset" | "length">, hash: string): Start {
  const asked = new URLSearchParams(hash.replace("#", ""));
  const seconds = Number(asked.get("seconds"));
  const at = timeOfClock(data, asked.get("at") ?? "");
  return { seconds: seconds >= 5 && seconds <= 3600 ? seconds : 60, t: at ?? 0, play: at === undefined || asked.has("play") };
}

export interface NowText {
  id: string;
  title: string;
  file: string;
  result: string;
}

/** The texts in the middle. */
export function nowText(state: NightState): NowText {
  const { item, end, phase } = state;
  if (phase === "over") return { id: "Good morning", title: `The night is over: ${state.merged} merged, ${state.givenUp} given up.`, file: "", result: "" };
  if (phase === "idle") return { id: "All quiet", title: "Nothing left to fix. Scout keeps checking.", file: "", result: "" };
  if (item === undefined) return { id: "Good evening", title: "The crew is getting ready.", file: "", result: "" };
  const words = { merged: "● Merged", skipped: "× Given up", person: "▲ Needs a person", fixed: "Already fixed" };
  return { id: item.id, title: item.title, file: item.file, result: end === undefined ? "" : `${words[end.kind]}: ${end.text}` };
}

/** The spinner's frame, from the time alone: about 10 a second when the whole night takes a minute. */
export function spinnerAt(length: number, t: number): string {
  return "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏".charAt(Math.floor((t * 600) / length) % 10);
}

// ---- the item's trace ----

/** An event in a few words: `wrote the plan`, `opened PR #128, waiting for the checks`, `gave up on it`. */
export function traceText(e: ReplayEvent, id: string): string {
  // The reason of a give-up is in the result line right below it.
  if (e.text.startsWith(`Gave up on ${id}`)) return "gave up on it";
  const text = e.text
    .replace(`Looked up ${id} again`, "Looked it up again")
    .replace(` for ${id}`, "")
    .replace(` (${id})`, "")
    .replace(` that ${id} is`, " it is")
    .replaceAll(id, "it");
  const first = text.split(" ")[0] ?? "";
  return ["Tirion", "SonarQube"].includes(first) ? text : text.charAt(0).toLowerCase() + text.slice(1);
}

/** How many lines of the trace the page has; the screen shows as many as fit. */
export function traceRows(): number {
  return 12;
}

/** The item's own events up to `t`, newest first, at most `max`, like `22:57 planner wrote the plan`. */
export function traceAt(data: ReplayData, id: string, t: number, max: number): string[] {
  const rows: string[] = [];
  for (let i = countUpTo(data.events, t, (e) => e.t) - 1; i >= 0 && rows.length < max; i--) {
    const e = data.events[i] as ReplayEvent;
    if (e.item === id) rows.push(`${clockAt(data, e.t).slice(0, 5)} ${e.agent} ${traceText(e, id)}`);
  }
  return rows;
}

// ---- the item's pipeline ----

export interface Pipeline {
  /** How many of the six steps are done: plan, fix, tests, PR, gate, merge. */
  done: number;
  /** The step after them failed; otherwise it is running. */
  failed: boolean;
  attempt: number;
  /** Sent back, and the next try hasn't started yet. */
  back: boolean;
  /** The PR exists, so the next push goes straight to the gate. */
  pr: boolean;
  over: boolean;
}

/** The number of the try: sent back once is try 2. A text that names the try wins, for a night that began in the middle. */
export function attemptAfter(p: Pipeline, e: ReplayEvent): number {
  const named = /\(try (\d+)\)/.exec(e.text)?.[1];
  if (named !== undefined) return Number(named);
  return (e.event === "rework" || e.event === "retry") && !p.back ? p.attempt + 1 : p.attempt;
}

export function pipelineAfter(p: Pipeline, e: ReplayEvent): Pipeline {
  const done: Record<string, number> = { plan_written: 1, plan_fallback: 1, tirion_start: 1, rework: 1, retry: 1, tests_pass: 3, pushed: p.pr ? 4 : 3, pr_opened: 4, gate_pass: 5 };
  const failed: Record<string, number> = { rule_check_fail: 2, tests_fail: 2, gate_fail: 4, verifier_reject: 4 };
  if (p.over) return p;
  if (e.event === "merged" || e.event === "reconciled") return { ...p, done: 6, failed: false, over: true };
  if (e.event === "skipped" || e.event === "needs_person") return { ...p, failed: true, over: true };
  if (e.event === "tirion_end") return e.text.startsWith("Tirion stopped") ? { ...p, done: 1, failed: true } : { ...p, done: 2, failed: false };
  const bad = failed[e.event];
  if (bad !== undefined) return { ...p, done: bad, failed: true };
  const good = done[e.event];
  if (good === undefined) return p;
  const sent = e.event === "rework" || e.event === "retry";
  const back = sent || (p.back && e.event !== "tirion_start");
  return { ...p, done: good, failed: false, attempt: attemptAfter(p, e), back, pr: p.pr || e.event === "pr_opened" };
}

/** How far the item got by `t`, from its own events. */
export function pipelineAt(data: ReplayData, item: string, t: number): Pipeline {
  const first: Pipeline = { done: 0, failed: false, attempt: 1, back: false, pr: false, over: false };
  const seen = data.events.slice(0, countUpTo(data.events, t, (e) => e.t));
  return seen.filter((e) => e.item === item && e.agent !== "scout").reduce((p, e) => pipelineAfter(p, e), first);
}

export type StepState = "done" | "running" | "failed" | "waiting";

export function stepState(p: Pipeline, step: number): StepState {
  if (step < p.done) return "done";
  if (step > p.done) return "waiting";
  return p.failed ? "failed" : "running";
}

// ---- the log ----

export function searchEvents(data: ReplayData, query: string): ReplayEvent[] {
  const q = query.trim().toLowerCase();
  const pr = /^(?:pr ?)?#?(\d+)$/.exec(q)?.[1];
  const clock = /^\d{1,2}:\d{2}$/.test(q) ? q.padStart(5, "0") : undefined;
  const ofPr = new Set(data.items.filter((i) => pr !== undefined && i.end?.pr === Number(pr)).map((i) => i.id));
  return data.events.filter((e) => {
    if (e.text.toLowerCase().includes(q) || e.item?.toLowerCase() === q) return true;
    if (e.item !== undefined && ofPr.has(e.item)) return true;
    return clock !== undefined && clockAt(data, e.t).startsWith(clock);
  });
}

/** The log's lines, newest first: the last `max` up to `t`, or around the chosen one while finding. */
export function logRows(data: ReplayData, t: number, view: View, max: number): ReplayEvent[] {
  if (view.find !== undefined) {
    const matches = searchEvents(data, view.find.query);
    const to = Math.min(matches.length, Math.max(view.find.chosen + 3, 8));
    return matches.slice(Math.max(0, to - max), to).reverse();
  }
  const rows: ReplayEvent[] = [];
  for (let i = countUpTo(data.events, t, (e) => e.t) - 1; i >= 0 && rows.length < max; i--) {
    const e = data.events[i] as ReplayEvent;
    if (view.agent === undefined || e.agent === view.agent) rows.push(e);
  }
  return rows;
}

/** `●` for a merge, `×` for a refusal or a give-up, `▲` for a person's turn. */
export function signOf(data: ReplayData, e: ReplayEvent): string {
  if (e.event === "merged" || e.event === "reconciled") return "●";
  if (e.event === "needs_person") return "▲";
  if (e.event === "skipped") return data.items.find((i) => i.id === e.item)?.end?.kind === "fixed" ? "" : "×";
  return ["gate_fail", "verifier_reject", "tests_fail", "rule_check_fail"].includes(e.event) ? "×" : "";
}

export function findCount(matches: number): string {
  if (matches === 0) return "No event matches.";
  return matches === 1 ? "1 event matches." : `${matches} events match.`;
}

// ---- the sky ----

/** The items with a mark, in the order of their end. */
export function endedItems(data: ReplayData): EndedItem[] {
  return data.items.filter((i): i is EndedItem => i.end !== undefined && i.end.kind !== "fixed").sort((a, b) => a.end.t - b.end.t);
}

/** The mark after (`step` 1) or before (-1) the pinned one, else after or before `t`; undefined at the ends. */
export function nextMark(data: ReplayData, t: number, step: number, pin?: string): EndedItem | undefined {
  const marks = endedItems(data);
  const at = marks.findIndex((i) => i.id === pin);
  if (at !== -1) return marks[at + step];
  return step > 0 ? marks.find((i) => i.end.t > t) : marks.filter((i) => i.end.t < t).at(-1);
}

export function markText(data: ReplayData, item: EndedItem): string {
  const { t, pr, text } = item.end;
  return [clockAt(data, t).slice(0, 5), ...(pr === undefined ? [] : [`PR #${pr}`]), item.id, text].join(" · ");
}

// ---- drawing ----

export function setText(doc: Document, id: string, text: string): void {
  const el = doc.getElementById(id);
  if (el !== null && el.textContent !== text) el.textContent = text;
}

/** With a hyphen that doesn't break, NC-018 stays on one line. */
export function unbroken(text: string): string {
  return text.replace(/-(?=\d)/g, "\u2011");
}

export function setHidden(doc: Document, id: string, hidden: boolean): void {
  const el = doc.getElementById(id);
  if (el !== null) el.hidden = hidden;
}

export function drawCrew(doc: Document, state: NightState, view: View, spinner: string): void {
  for (const [agent, card] of Object.entries(state.cards)) {
    const el = doc.getElementById(`card-${agent}`);
    // Squared, so that the agent that acts stands out from the ones that just stopped.
    el?.style.setProperty("--glow", (card.glow * card.glow).toFixed(3));
    el?.setAttribute("data-on", card.on ? "yes" : "no");
    el?.setAttribute("aria-pressed", String(view.agent === agent));
    setText(doc, `spin-${agent}`, card.on && state.phase !== "over" ? spinner : "");
    setText(doc, `does-${agent}`, unbroken(card.text));
  }
}

export function drawPipeline(doc: Document, p: Pipeline | undefined, spinner: string): void {
  doc.getElementById("pipeline")?.setAttribute("data-show", p === undefined ? "no" : "yes");
  const signs = { done: "✓", running: spinner, failed: "×", waiting: "·" };
  for (let i = 0; i < 6; i++) {
    const state = p === undefined ? "waiting" : stepState(p, i);
    doc.getElementById(`step-${i}`)?.setAttribute("data-state", state);
    setText(doc, `sign-${i}`, signs[state]);
    setText(doc, `said-${i}`, ` ${state}`);
  }
  setText(doc, "try", p !== undefined && p.attempt > 1 ? `try ${p.attempt}` : "");
}

export function drawLink(doc: Document, end: ReplayEnd | undefined): void {
  const link = doc.getElementById("now-link") as HTMLAnchorElement;
  link.hidden = end?.url === undefined;
  link.href = end?.url ?? "";
  setText(doc, "now-link", end?.pr === undefined ? "Open the PR" : `Open PR #${end.pr}`);
}

/** The lines between the result and the counters, newest at the bottom; those that don't fit wrap out of sight. */
export function drawTrace(doc: Document, rows: readonly string[]): void {
  for (let i = 0; i < traceRows(); i++) {
    setText(doc, `trace-${i}`, rows[i] ?? "");
    setHidden(doc, `trace-${i}`, rows[i] === undefined);
  }
}

export function drawNow(doc: Document, data: ReplayData, t: number, state: NightState, spinner: string): void {
  const now = nowText(state);
  const atWork = state.phase === "work" && state.item !== undefined;
  setText(doc, "now-id", now.id);
  setText(doc, "now-file", now.file);
  setText(doc, "now-result", now.result);
  setText(doc, "now-finding", now.title);
  doc.getElementById("now")?.setAttribute("data-end", atWork ? (state.end?.kind ?? "") : "");
  drawPipeline(doc, atWork ? pipelineAt(data, state.item?.id ?? "", t) : undefined, spinner);
  drawLink(doc, atWork ? state.end : undefined);
  drawTrace(doc, atWork ? traceAt(data, state.item?.id ?? "", t, traceRows()) : []);
  setText(doc, "merged", String(state.merged));
  setText(doc, "issues", state.issues === null ? "n/a" : String(state.issues));
  setText(doc, "given-up", String(state.givenUp));
  setText(doc, "cost", `$${state.cost.toFixed(2)}`);
}

export function drawRow(doc: Document, data: ReplayData, i: number, e: ReplayEvent | undefined, chosen: boolean): void {
  setHidden(doc, `row-${i}`, e === undefined);
  const sign = e === undefined ? "" : signOf(data, e);
  const row = doc.getElementById(`row-${i}`);
  row?.setAttribute("data-sign", sign);
  row?.setAttribute("data-chosen", chosen ? "yes" : "no");
  setText(doc, `when-${i}`, e === undefined ? "" : clockAt(data, e.t).slice(0, 5));
  setText(doc, `who-${i}`, e?.agent ?? "");
  setText(doc, `mark-${i}`, sign);
  setText(doc, `what-${i}`, unbroken(e?.text ?? ""));
}

/** The list wraps lines that don't fit into a second column, outside the panel: those can't take the focus either. */
export function hideOverflow(doc: Document): void {
  for (let i = 0; i < 40; i++) {
    const row = doc.getElementById(`row-${i}`);
    if (row !== null) row.style.visibility = row.offsetLeft > 4 ? "hidden" : "visible";
  }
}

export function drawLog(doc: Document, data: ReplayData, t: number, view: View): void {
  const { find, agent } = view;
  const rows = logRows(data, t, view, 40);
  const matches = find === undefined ? [] : searchEvents(data, find.query);
  const chosen = find === undefined ? undefined : matches[find.chosen];
  for (let i = 0; i < 40; i++) drawRow(doc, data, i, rows[i], chosen !== undefined && rows[i] === chosen);
  doc.getElementById("log")?.setAttribute("data-find", find === undefined ? "no" : "yes");
  setHidden(doc, "find-box", find === undefined);
  setText(doc, "find-count", find === undefined ? "" : findCount(matches.length));
  const filter = agent === undefined ? "log" : `log · only ${agent}`;
  setText(doc, "log-title", find === undefined ? filter : "log · find");
  hideOverflow(doc);
}

/** Marks appear at their time; the line at the top tells about the one pointed at, or else the one clicked. */
export function drawSky(doc: Document, data: ReplayData, t: number, view: View): void {
  for (const el of doc.querySelectorAll<HTMLElement>("[data-t]")) {
    el.style.visibility = Number(el.dataset.t) > t ? "hidden" : "visible";
    if (el.dataset.item !== undefined) el.setAttribute("data-pin", el.dataset.item === view.pin ? "yes" : "no");
  }
  const told = endedItems(data).find((i) => i.id === (view.point ?? view.pin) && i.end.t <= t);
  setText(doc, "sky-info", told === undefined ? "" : markText(data, told));
  setHidden(doc, "sky-info", told === undefined);
  setHidden(doc, "legend", told !== undefined);
  doc.getElementById("playhead")?.style.setProperty("left", `${((t / data.length) * 100).toFixed(3)}%`);
  const seek = doc.getElementById("seek") as HTMLInputElement;
  seek.value = String(t);
  seek.setAttribute("aria-valuetext", clockAt(data, t).slice(0, 5));
}

export function drawNight(doc: Document, data: ReplayData, t: number, fade: number, view: View): void {
  const state = stateAt(data, t, fade, view.pin);
  const spinner = spinnerAt(data.length, t);
  setText(doc, "clock", clockAt(data, t));
  drawCrew(doc, state, view, spinner);
  drawNow(doc, data, t, state, spinner);
  drawLog(doc, data, t, view);
  drawSky(doc, data, t, view);
}

// ---- playing ----

export interface Player {
  play(): void;
  pause(): void;
  seek(t: number): void;
  speed(seconds: number): void;
  draw(): void;
  time(): number;
  playing(): boolean;
}

/** Moves the time along, evenly: `length / seconds` seconds of the night per real second. */
export function makePlayer(doc: Document, win: Window, data: ReplayData, view: View): Player {
  let t = 0;
  let seconds = 60;
  let playing = false;
  let last: number | undefined;
  let frame = 0;
  const draw = (): void => {
    if (playing) delete view.pin;
    drawNight(doc, data, t, (data.length / seconds) * 0.5, view);
    setText(doc, "play-text", playing ? "Pause" : "Play");
  };
  const tick = (now: number): void => {
    // A tab in the background gets no frames: it goes on where it was instead of jumping ahead.
    if (last !== undefined) t += (Math.min(now - last, 250) / 1000) * (data.length / seconds);
    last = now;
    if (t >= data.length) {
      t = data.length;
      playing = false;
    }
    draw();
    if (playing) frame = win.requestAnimationFrame(tick);
  };
  return {
    play: () => {
      win.cancelAnimationFrame(frame);
      if (t >= data.length) t = 0;
      playing = true;
      last = undefined;
      draw();
      frame = win.requestAnimationFrame(tick);
    },
    pause: () => {
      win.cancelAnimationFrame(frame);
      playing = false;
      draw();
    },
    seek: (to) => {
      t = Math.min(data.length, Math.max(0, to || 0));
      draw();
    },
    speed: (s) => {
      seconds = s;
      draw();
    },
    draw,
    time: () => t,
    playing: () => playing,
  };
}

// ---- what the visitor does ----

export interface Page {
  doc: Document;
  win: Window;
  data: ReplayData;
  view: View;
  player: Player;
}

/** Go to `t`. The clicked mark is let go, so that `now` follows the time again. */
export function goTo(page: Page, t: number): void {
  delete page.view.pin;
  page.player.seek(t);
}

export function pickMark(page: Page, item: EndedItem | undefined): void {
  if (item === undefined) return;
  page.player.pause();
  page.view.pin = item.id;
  page.player.seek(item.end.t);
}

export function filterAgent(page: Page, agent: string): void {
  if (page.view.agent === agent) delete page.view.agent;
  else page.view.agent = agent;
  page.player.draw();
}

export function openFind(page: Page): void {
  const input = page.doc.getElementById("find-input") as HTMLInputElement;
  page.view.find ??= { query: input.value, chosen: 0 };
  page.player.draw();
  input.focus();
  input.select();
}

export function closeFind(page: Page): void {
  if (page.view.find === undefined) return;
  delete page.view.find;
  page.player.draw();
  page.doc.getElementById("find")?.focus();
}

/** The line at `i`: jump to its time and pause. */
export function jumpToRow(page: Page, i: number): void {
  const { data, view, player } = page;
  const e = logRows(data, player.time(), view, 40)[i];
  if (e === undefined) return;
  if (view.find !== undefined) view.find.chosen = searchEvents(data, view.find.query).indexOf(e);
  player.pause();
  goTo(page, e.t);
}

export function findKey(page: Page, key: string): boolean {
  const { find } = page.view;
  if (key === "Escape") closeFind(page);
  if (find === undefined || !["ArrowUp", "ArrowDown", "Enter"].includes(key)) return key === "Escape";
  const matches = searchEvents(page.data, find.query);
  const chosen = matches[find.chosen];
  if (key !== "Enter") {
    find.chosen = Math.max(0, Math.min(matches.length - 1, find.chosen + (key === "ArrowDown" ? 1 : -1)));
    page.player.draw();
  } else if (chosen !== undefined) {
    page.player.pause();
    goTo(page, chosen.t);
  }
  return true;
}

export function toggleKeys(page: Page): void {
  const box = page.doc.getElementById("keys-box") as HTMLDialogElement;
  if (box.open) box.close();
  else box.showModal();
}

/** Do what a button or its key says. */
export function act(page: Page, action: string): void {
  const { data, view, player } = page;
  const actions: Record<string, () => void> = {
    play: () => (player.playing() ? player.pause() : player.play()),
    back: () => goTo(page, player.time() - 60),
    forward: () => goTo(page, player.time() + 60),
    previous: () => pickMark(page, nextMark(data, player.time(), -1, view.pin)),
    next: () => pickMark(page, nextMark(data, player.time(), 1, view.pin)),
    find: () => openFind(page),
    close: () => closeFind(page),
    keys: () => toggleKeys(page),
  };
  const run = actions[action];
  if (run === undefined) filterAgent(page, action);
  else run();
}

export function actionOf(key: string): string | undefined {
  const keys: Record<string, string> = {
    " ": "play", ArrowLeft: "back", ArrowRight: "forward", p: "previous", n: "next", "/": "find", "?": "keys", Escape: "close",
    1: "scout", 2: "planner", 3: "builder", 4: "gatekeeper", 5: "reporter",
  };
  return keys[key];
}

/** Keys that belong to the browser or to what has the focus: shortcuts, typing, a button's space bar, a choice's arrows. */
export function isTaken(e: KeyboardEvent): boolean {
  if (e.ctrlKey || e.metaKey || e.altKey) return true;
  const { tagName, type } = (e.target ?? {}) as HTMLInputElement;
  if (tagName === "BUTTON") return e.key === " ";
  if (tagName !== "INPUT" || type === "range") return false;
  return type !== "radio" || e.key === " " || e.key.startsWith("Arrow");
}

export function onKey(page: Page, e: KeyboardEvent): void {
  const action = actionOf(e.key);
  if (action === undefined || isTaken(e)) return;
  // The dialog closes itself on Escape; behind it nothing moves.
  if ((page.doc.getElementById("keys-box") as HTMLDialogElement).open && action !== "keys") return;
  e.preventDefault();
  const mayRepeat = ["back", "forward", "previous", "next"].includes(action);
  if (!e.repeat || mayRepeat) act(page, action);
}

/** The item of the mark at an event's target. */
export function markAt(page: Page, target: EventTarget | null): EndedItem | undefined {
  const id = (target as Element | null)?.closest("[data-item]")?.getAttribute("data-item");
  return endedItems(page.data).find((i) => i.id === id);
}

/** Point at a mark, by pointer or focus, and click it. A click with a modifier key opens the PR as any link does. */
export function wireMarks(page: Page): void {
  const { doc, view, player } = page;
  const field = doc.getElementById("field");
  const point = (e: Event): void => {
    const item = markAt(page, e.target);
    if (item === undefined) return;
    view.point = item.id;
    player.draw();
  };
  const leave = (): void => {
    delete view.point;
    player.draw();
  };
  field?.addEventListener("pointerover", point);
  field?.addEventListener("focusin", point);
  field?.addEventListener("pointerout", leave);
  field?.addEventListener("focusout", leave);
  field?.addEventListener("click", (e) => {
    const item = markAt(page, e.target);
    if (item === undefined || e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    pickMark(page, item);
  });
}

/** Click or drag anywhere in the sky to seek. On a mark a drag starts after 4 pixels, so that a click stays a click. */
export function wireDrag(page: Page): void {
  const { doc, player } = page;
  const sky = doc.getElementById("sky");
  const plot = doc.getElementById("plot");
  if (sky === null || plot === null) return;
  let from: number | undefined;
  let moving = false;
  let resume = false;
  const seek = (x: number): void => {
    const { left, width } = plot.getBoundingClientRect();
    goTo(page, ((x - left) / width) * page.data.length);
  };
  const begin = (e: PointerEvent): void => {
    moving = true;
    resume = player.playing();
    player.pause();
    sky.setPointerCapture(e.pointerId);
    seek(e.clientX);
  };
  const end = (): void => {
    if (moving && resume) player.play();
    from = undefined;
    moving = false;
  };
  sky.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    from = e.clientX;
    if (markAt(page, e.target) === undefined) begin(e);
  });
  sky.addEventListener("pointermove", (e) => {
    if (moving) seek(e.clientX);
    else if (from !== undefined && Math.abs(e.clientX - from) > 4) begin(e);
  });
  sky.addEventListener("pointerup", end);
  sky.addEventListener("pointercancel", end);
}

export function wireFind(page: Page): void {
  const { doc, view, player } = page;
  const input = doc.getElementById("find-input") as HTMLInputElement;
  input.addEventListener("input", () => {
    view.find = { query: input.value, chosen: 0 };
    player.draw();
  });
  input.addEventListener("keydown", (e) => {
    if (!e.isComposing && findKey(page, e.key)) e.preventDefault();
  });
  for (let i = 0; i < 40; i++) doc.getElementById(`jump-${i}`)?.addEventListener("click", () => jumpToRow(page, i));
}

export function wireButtons(page: Page): void {
  const { doc } = page;
  const seek = doc.getElementById("seek") as HTMLInputElement;
  for (const id of ["play", "back", "forward", "previous", "next", "find", "close", "keys"]) doc.getElementById(id)?.addEventListener("click", () => act(page, id));
  for (const agent of ["scout", "planner", "builder", "gatekeeper", "reporter"]) doc.getElementById(`card-${agent}`)?.addEventListener("click", () => act(page, agent));
  doc.getElementById("keys-close")?.addEventListener("click", () => toggleKeys(page));
  seek.addEventListener("input", () => goTo(page, Number(seek.value)));
  doc.addEventListener("keydown", (e) => onKey(page, e));
}

export function startReplay(doc: Document, win: Window): void {
  const data = JSON.parse(doc.getElementById("data")?.textContent ?? "") as ReplayData;
  const calm = win.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const view: View = {};
  const player = makePlayer(doc, win, data, view);
  const page: Page = { doc, win, data, view, player };
  const speeds = [...doc.querySelectorAll<HTMLInputElement>("[name=speed]")];
  const open = (): void => {
    const from = startFrom(data, win.location.hash);
    for (const s of speeds) s.checked = Number(s.value) === from.seconds;
    player.pause();
    player.speed(from.seconds);
    goTo(page, from.t);
    if (from.play && !calm) player.play();
  };
  for (const s of speeds) s.addEventListener("change", () => player.speed(Number(s.value)));
  wireButtons(page);
  wireMarks(page);
  wireDrag(page);
  wireFind(page);
  win.addEventListener("hashchange", open);
  win.addEventListener("resize", () => player.draw());
  // For rendering a video frame by frame: `k` from 0 to 1.
  Object.assign(win, {
    nightSeek: (k: number): void => {
      player.pause();
      goTo(page, k * data.length);
    },
  });
  open();
}

export const PAGE_FUNCTIONS = [
  countUpTo,
  valueAt,
  isIdle,
  cardAt,
  itemAt,
  phaseAt,
  stateAt,
  clockAt,
  timeOfClock,
  startFrom,
  nowText,
  spinnerAt,
  traceText,
  traceRows,
  traceAt,
  attemptAfter,
  pipelineAfter,
  pipelineAt,
  stepState,
  searchEvents,
  logRows,
  signOf,
  findCount,
  endedItems,
  nextMark,
  markText,
  setText,
  unbroken,
  setHidden,
  drawCrew,
  drawPipeline,
  drawLink,
  drawTrace,
  drawNow,
  drawRow,
  hideOverflow,
  drawLog,
  drawSky,
  drawNight,
  makePlayer,
  goTo,
  pickMark,
  filterAgent,
  openFind,
  closeFind,
  jumpToRow,
  findKey,
  toggleKeys,
  act,
  actionOf,
  isTaken,
  onKey,
  markAt,
  wireMarks,
  wireDrag,
  wireFind,
  wireButtons,
  startReplay,
];
