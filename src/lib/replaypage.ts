/**
 * The replay page's own script (step 13). `replayHtml` copies the source of every function in `PAGE_FUNCTIONS` into the
 * page, so the page and the tests run the same code. That is why each one is a plain function declaration that uses only
 * its arguments and the other functions here: no imports, no module constants.
 *
 * The picture is always computed from the time, never from the picture before it, so seeking back equals playing to there.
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
  /** Newest first. */
  recent: ReplayEvent[];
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

/** The whole picture at `t`. `fade`: how many seconds of the night a card takes to go dark. */
export function stateAt(data: ReplayData, t: number, fade: number): NightState {
  const ended = data.items.filter((i) => i.end !== undefined && i.end.t <= t).map((i) => i.end?.kind);
  const seen = countUpTo(data.events, t, (e) => e.t);
  const item = itemAt(data, t);
  const end = item?.end !== undefined && item.end.t <= t ? item.end : undefined;
  const cards: Record<string, CardState> = {};
  for (const agent of ["scout", "planner", "builder", "gatekeeper", "reporter"]) cards[agent] = cardAt(data, agent, t, fade);
  return {
    merged: ended.filter((k) => k === "merged").length,
    givenUp: ended.filter((k) => k === "skipped" || k === "person").length,
    issues: valueAt(data.issues, t, data.issues[0]?.[1] ?? null),
    cost: valueAt(data.costs, t, 0) ?? 0,
    phase: phaseAt(data, t, item),
    ...(item === undefined ? {} : { item }),
    ...(end === undefined ? {} : { end }),
    cards,
    recent: data.events.slice(Math.max(0, seen - 6), seen).reverse(),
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

/** The large text in the middle. */
export function nowText(state: NightState): NowText {
  const { item, end, phase } = state;
  if (phase === "over") return { id: "Good morning", title: `The night is over: ${state.merged} merged, ${state.givenUp} given up.`, file: "", result: "" };
  if (phase === "idle") return { id: "All quiet", title: "Nothing left to fix. Scout looks again every few minutes.", file: "", result: "" };
  if (item === undefined) return { id: "Good evening", title: "The crew is getting ready.", file: "", result: "" };
  const words = { merged: "Merged", skipped: "Given up", person: "Needs a person", fixed: "Already fixed" };
  return { id: item.id, title: item.title, file: item.file, result: end === undefined ? "" : `${words[end.kind]}: ${end.text}` };
}

// ---- drawing ----

export function setText(doc: Document, id: string, text: string): void {
  const el = doc.getElementById(id);
  if (el !== null && el.textContent !== text) el.textContent = text;
}

export function drawCards(doc: Document, state: NightState): void {
  for (const [agent, card] of Object.entries(state.cards)) {
    const el = doc.getElementById(`card-${agent}`);
    // Squared, so that the agent that acts stands out from the ones that just stopped.
    el?.style.setProperty("--glow", (card.glow * card.glow).toFixed(3));
    el?.setAttribute("data-on", card.on ? "yes" : "no");
    // With a hyphen that doesn't break, NC-018 stays on one line.
    setText(doc, `does-${agent}`, card.text.replace(/-(?=\d)/g, "\u2011"));
  }
}

export function drawRecent(doc: Document, data: ReplayData, state: NightState): void {
  for (let i = 0; i < 6; i++) {
    const e = state.recent[i];
    setText(doc, `when-${i}`, e === undefined ? "" : clockAt(data, e.t).slice(0, 5));
    setText(doc, `who-${i}`, e?.agent ?? "");
    setText(doc, `what-${i}`, e?.text ?? "");
  }
}

/** Marks appear at their time and drop into place within `drop` seconds of the night. */
export function drawMarks(doc: Document, t: number, drop: number): void {
  for (const el of doc.querySelectorAll<HTMLElement>("[data-t]")) {
    const age = t - Number(el.dataset.t);
    const placed = drop > 0 ? Math.min(1, Math.max(0, age / drop)) : 1;
    el.style.visibility = age < 0 ? "hidden" : "visible";
    el.style.setProperty("--up", (1 - placed).toFixed(3));
  }
}

export function drawNight(doc: Document, data: ReplayData, t: number, fade: number, drop: number): void {
  const state = stateAt(data, t, fade);
  const now = nowText(state);
  setText(doc, "clock", clockAt(data, t));
  setText(doc, "now-id", now.id);
  setText(doc, "now-title", now.title);
  setText(doc, "now-file", now.file);
  setText(doc, "now-result", now.result);
  doc.getElementById("now")?.setAttribute("data-end", state.phase === "work" ? (state.end?.kind ?? "") : "");
  setText(doc, "merged", String(state.merged));
  setText(doc, "issues", state.issues === null ? "n/a" : String(state.issues));
  setText(doc, "given-up", String(state.givenUp));
  setText(doc, "cost", `$${state.cost.toFixed(2)}`);
  drawCards(doc, state);
  drawRecent(doc, data, state);
  drawMarks(doc, t, drop);
  const seek = doc.getElementById("seek") as HTMLInputElement;
  seek.value = String(t);
  seek.setAttribute("aria-valuetext", clockAt(data, t).slice(0, 5));
}

// ---- playing ----

export interface Player {
  play(): void;
  pause(): void;
  toggle(): void;
  seek(t: number): void;
  speed(seconds: number): void;
}

/** Moves the time along, evenly: `length / seconds` seconds of the night per real second. */
export function makePlayer(doc: Document, win: Window, data: ReplayData, calm: boolean): Player {
  let t = 0;
  let seconds = 60;
  let playing = false;
  let last: number | undefined;
  let frame = 0;
  const draw = (): void => {
    const half = (data.length / seconds) * 0.5;
    drawNight(doc, data, t, half, calm ? 0 : half);
    setText(doc, "play", playing ? "Pause" : "Play");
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
  const pause = (): void => {
    win.cancelAnimationFrame(frame);
    playing = false;
    draw();
  };
  const play = (): void => {
    win.cancelAnimationFrame(frame);
    if (t >= data.length) t = 0;
    playing = true;
    last = undefined;
    draw();
    frame = win.requestAnimationFrame(tick);
  };
  return {
    play,
    pause,
    toggle: () => (playing ? pause() : play()),
    seek: (to) => {
      t = Math.min(data.length, Math.max(0, to || 0));
      draw();
    },
    speed: (s) => {
      seconds = s;
      draw();
    },
  };
}

export function startReplay(doc: Document, win: Window): void {
  const data = JSON.parse(doc.getElementById("data")?.textContent ?? "") as ReplayData;
  const calm = win.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const player = makePlayer(doc, win, data, calm);
  const speeds = [...doc.querySelectorAll<HTMLInputElement>("[name=speed]")];
  const seek = doc.getElementById("seek") as HTMLInputElement;
  const open = (): void => {
    const from = startFrom(data, win.location.hash);
    for (const s of speeds) s.checked = Number(s.value) === from.seconds;
    player.pause();
    player.speed(from.seconds);
    player.seek(from.t);
    if (from.play && !calm) player.play();
  };
  doc.getElementById("play")?.addEventListener("click", () => player.toggle());
  doc.getElementById("again")?.addEventListener("click", () => {
    player.seek(0);
    player.play();
  });
  for (const s of speeds) s.addEventListener("change", () => player.speed(Number(s.value)));
  seek.addEventListener("input", () => player.seek(Number(seek.value)));
  doc.addEventListener("keydown", (e) => {
    // On a button the space bar already presses that button.
    if (e.key !== " " || (e.target as Element | null)?.tagName === "BUTTON") return;
    e.preventDefault();
    if (!e.repeat) player.toggle();
  });
  win.addEventListener("hashchange", open);
  // For rendering a video frame by frame: `k` from 0 to 1.
  Object.assign(win, {
    nightSeek: (k: number): void => {
      player.pause();
      player.seek(k * data.length);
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
  setText,
  drawCards,
  drawRecent,
  drawMarks,
  drawNight,
  makePlayer,
  startReplay,
];
