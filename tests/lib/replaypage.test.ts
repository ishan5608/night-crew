import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { replayData, replayHtml } from "../../src/lib/replay.js";
import {
  actionOf, clockAt, findCount, logRows, nextMark, nowText, pipelineAt, searchEvents, signOf, spinnerAt, startFrom, startReplay, stateAt, stepState, timeOfClock,
  traceAt, traceRows, traceText,
  type ReplayData, type ReplayEvent,
} from "../../src/lib/replaypage.js";
import { ITEMS, writeNight } from "../fixtures/replay.js";

const root = mkdtempSync(join(tmpdir(), "nc-page-"));
const data = replayData(writeNight(root), { items: ITEMS });
afterAll(() => rmSync(root, { recursive: true, force: true }));

const FADE = 60;
/** The state at a clock time of the night. */
const at = (clock: string) => stateAt(data, timeOfClock(data, clock) ?? Number.NaN, FADE);

describe("stateAt", () => {
  it("counts what happened up to that time", () => {
    const counts = (clock: string) => {
      const { merged, givenUp, issues, cost } = at(clock);
      return [merged, givenUp, issues, cost];
    };
    expect(counts("23:00")).toEqual([0, 0, 20, 0]);
    expect(counts("23:08")).toEqual([0, 0, 20, 0.1]);
    expect(counts("23:12")).toEqual([1, 0, 20, 0.3]);
    // NC-003 was fixed by another merge: nobody gave up on it.
    expect(counts("23:35")).toEqual([1, 1, 20, 0.3]);
    expect(counts("00:10")).toEqual([1, 1, 18, 0.3]);
  });

  it("gives the same picture in any order", () => {
    const times = Array.from({ length: 200 }, (_, i) => (i / 199) * data.length);
    const forwards = times.map((t) => stateAt(data, t, FADE));
    const backwards = [...times].reverse().map((t) => stateAt(data, t, FADE)).reverse();
    expect(backwards).toEqual(forwards);
  });

  it("lights the agent that acts and fades the one before", () => {
    const { cards } = at("23:08:15");
    expect(cards.builder).toEqual({ text: "Tirion is fixing NC-001 (try 2)", glow: 1, on: true });
    expect(cards.gatekeeper).toEqual({ text: "Sent NC-001 back to the Builder", glow: 0.75, on: false });
    expect(cards.planner).toEqual({ text: "Wrote the plan for NC-001", glow: 0, on: false });
    expect(cards.reporter).toEqual({ text: "", glow: 0, on: false });
  });

  it("marks one agent at most, also when two act in the same second and in the last picture", () => {
    const second = [0, 1].map((i) => ({ t: 100, agent: i === 0 ? ("builder" as const) : ("gatekeeper" as const), event: "x", text: "x" }));
    const on = (state: ReturnType<typeof stateAt>) => Object.entries(state.cards).flatMap(([agent, c]) => (c.on ? [agent] : []));
    expect(on(stateAt({ ...data, events: second }, 100, FADE))).toEqual(["gatekeeper"]);
    const last = stateAt(data, data.length, FADE);
    expect(on(last)).toEqual(["reporter"]);
    expect(Object.values(last.cards).filter((c) => c.glow > 0)).toHaveLength(1);
  });

  it("goes dark in an idle hour, except for the Scout's scans", () => {
    expect(Object.values(at("23:50").cards).map((c) => c.glow)).toEqual([0, 0, 0, 0, 0]);
    expect(at("23:59:30").cards.scout?.glow).toBe(0.5);
  });

  it("shows the item, its end, an idle hour and the end of the night", () => {
    const now = (clock: string) => nowText(at(clock));
    expect(now("23:01").title).toBe("The crew is getting ready.");
    expect(now("23:05")).toEqual({ id: "NC-001", title: "Remove this <b>redundant</b> return.", file: "boltons/a.py:5", result: "" });
    expect(now("23:13")).toMatchObject({ id: "NC-001", result: expect.stringContaining("● Merged: ") });
    // The Scout's look at NC-003 is not the crew's work.
    expect(now("23:35")).toMatchObject({ id: "NC-002", result: "× Given up: </script><b>not</b> this" });
    expect(now("23:45").title).toBe("Nothing left to fix. Scout keeps checking.");
    expect(now("00:30").title).toBe("The night is over: 1 merged, 1 given up.");
  });
});

describe("the pipeline", () => {
  /** The six steps after these events, one per second; `event: text` gives an event its text. */
  const after = (...names: string[]): string => {
    const events = names.map((name, t): ReplayEvent => {
      const [event = "", text = ""] = name.split(": ");
      return { t, agent: "builder", item: "NC-009", event, text };
    });
    const other: ReplayEvent[] = [{ t: 0, agent: "scout", item: "NC-009", event: "skipped", text: "" }, { t: 0, agent: "builder", item: "NC-010", event: "merged", text: "" }];
    const p = pipelineAt({ ...data, events: [...other, ...events] }, "NC-009", names.length);
    const signs = { done: "✓", running: "~", failed: "×", waiting: "·" };
    return `${[0, 1, 2, 3, 4, 5].map((i) => signs[stepState(p, i)]).join("")}${p.attempt > 1 ? ` try ${p.attempt}` : ""}`;
  };
  const START = ["plan_written", "tirion_start", "tirion_end", "tests_pass", "pushed", "pr_opened"];

  it("goes step by step to the merge", () => {
    const names = [...START, "gate_pass", "merged"];
    expect(names.map((_, i) => after(...names.slice(0, i + 1)))).toEqual(["✓~····", "✓~····", "✓✓~···", "✓✓✓~··", "✓✓✓~··", "✓✓✓✓~·", "✓✓✓✓✓~", "✓✓✓✓✓✓"]);
    expect(after()).toBe("~·····");
  });

  it("starts again when the gate sends the item back, and pushes to the PR it has", () => {
    expect(after(...START, "gate_fail")).toBe("✓✓✓✓×·");
    expect(after(...START, "verifier_reject", "rework")).toBe("✓~···· try 2");
    const again = [...START, "verifier_reject", "rework", "retry", "tirion_start: Tirion is fixing NC-009 (try 2)", "tirion_end", "tests_pass"];
    expect(after(...again)).toBe("✓✓✓~·· try 2");
    expect(after(...again, "pushed")).toBe("✓✓✓✓~· try 2");
    expect(after(...again, "pushed", "gate_fail", "rework")).toBe("✓~···· try 3");
    expect(after(...again, "pushed", "gate_pass", "merged")).toBe("✓✓✓✓✓✓ try 2");
  });

  it("stays at the step that failed when the crew gives up", () => {
    expect(after(...START, "verifier_reject", "skipped", "pr_closed", "tests_pass")).toBe("✓✓✓✓×·");
    expect(after("plan_written", "tirion_start", "tirion_end: Tirion stopped on NC-009: timeout")).toBe("✓×····");
    expect(after("plan_written", "tirion_start", "tirion_end", "tests_fail", "needs_person")).toBe("✓✓×···");
    expect(after("plan_written", "tirion_start", "tirion_end", "skipped")).toBe("✓✓×···");
  });

  it("shows only what happened by then", () => {
    expect(pipelineAt(data, "NC-001", timeOfClock(data, "23:08") ?? 0)).toMatchObject({ done: 1, failed: false, attempt: 2 });
    expect(pipelineAt(data, "NC-001", timeOfClock(data, "23:12") ?? 0)).toMatchObject({ done: 6, attempt: 2 });
  });
});

describe("the item's trace", () => {
  const t = (clock: string): number => timeOfClock(data, clock) ?? Number.NaN;

  it("lists the item's own events up to the time, newest first, in a few words", () => {
    expect(traceAt(data, "NC-001", t("23:05"), traceRows())).toEqual(["23:05 builder Tirion finished it", "23:03 builder Tirion is fixing it", "23:02 planner wrote the plan"]);
    expect(traceAt(data, "NC-001", t("23:05"), 2)).toHaveLength(2);
    expect(traceAt(data, "NC-001", t("23:01"), traceRows())).toEqual([]);
    expect(traceAt(data, "NC-002", t("23:32"), traceRows())[0]).toBe("23:32 gatekeeper gave up on it");
  });

  it("says a look-up again in the right order and a give-up without its reason", () => {
    const e = (text: string): ReplayEvent => ({ t: 0, agent: "scout", item: "NC-009", event: "x", text });
    expect(traceText(e("Looked up NC-009 again after a merge"), "NC-009")).toBe("looked it up again after a merge");
    expect(traceText(e("Gave up on NC-009: SonarQube said no"), "NC-009")).toBe("gave up on it");
    expect(traceText(e("Opened PR #12 for NC-009, waiting for the checks"), "NC-009")).toBe("opened PR #12, waiting for the checks");
  });

  it("is drawn from the time in now, and empty when nobody works on an item", () => {
    const b = browser("#at=23:05");
    start(b);
    expect(b.text("trace-0")).toBe("23:05 builder Tirion finished it");
    expect(b.get("trace-2").hidden).toBe(false);
    expect(b.get("trace-3").hidden).toBe(true);
    b.window.nightSeek(1);
    expect(b.get("trace-0").hidden).toBe(true);
    expect(b.text("trace-0")).toBe("");
  });
});

describe("the spinner", () => {
  it("comes from the time alone and goes round", () => {
    expect(Array.from({ length: 11 }, (_, i) => spinnerAt(600, i)).join("")).toBe("⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⠋");
    expect(spinnerAt(600, 3.9)).toBe("⠸");
  });
});

describe("the log and find", () => {
  const texts = (query: string): string[] => searchEvents(data, query).map((e) => e.text);

  it("lists the last events up to the time, newest first, of all agents or one", () => {
    const t = timeOfClock(data, "23:09") ?? 0;
    expect(logRows(data, t, {}, 3).map((e) => e.event)).toEqual(["tirion_end", "tirion_start", "rework"]);
    expect(logRows(data, t, { agent: "gatekeeper" }, 40).map((e) => e.event)).toEqual(["rework", "gate_fail"]);
    expect(logRows(data, t, { agent: "reporter" }, 40)).toEqual([]);
  });

  it("finds by text, item, PR and time in the whole night", () => {
    expect(texts("  morning REPORT ")).toEqual(["Wrote the morning report"]);
    expect(new Set(searchEvents(data, "nc-002").map((e) => e.item))).toEqual(new Set(["NC-002"]));
    for (const pr of ["#7", "PR #7", "pr 7", "7"]) expect(texts(pr)).toContain("Wrote the plan for NC-001");
    expect(texts("#7").join()).not.toContain("NC-002");
    expect(texts("23:12")).toEqual(["Merged PR #7 (NC-001)"]);
    expect(texts("0:30")).toHaveLength(2);
    expect(texts("no such thing")).toEqual([]);
    expect(texts("")).toHaveLength(data.events.length);
  });

  it("keeps the chosen match in the list, with the next two", () => {
    const rows = logRows(data, 0, { find: { query: "", chosen: 12 } }, 5);
    expect(rows).toEqual(data.events.slice(10, 15).reverse());
    expect([0, 1, 2].map(findCount)).toEqual(["No event matches.", "1 event matches.", "2 events match."]);
  });

  it("signs merges, refusals and give-ups, but not an item another merge had fixed", () => {
    const signs = Object.fromEntries(data.events.map((e) => [`${e.event} ${e.item ?? ""}`, signOf(data, e)]));
    expect(signs).toMatchObject({ "merged NC-001": "●", "gate_fail NC-001": "×", "verifier_reject NC-002": "×", "skipped NC-002": "×", "skipped NC-003": "", "tirion_end NC-001": "" });
    expect(signOf(data, { t: 0, agent: "builder", event: "needs_person", text: "" })).toBe("▲");
  });
});

describe("nextMark", () => {
  it("goes to the next and the previous mark, and nowhere past the ends", () => {
    const next = (t: number, step: number, pin?: string) => nextMark(data, t, step, pin)?.id;
    expect(next(0, 1)).toBe("NC-001");
    expect(next(720, 1)).toBe("NC-002");
    expect(next(data.length, 1)).toBeUndefined();
    expect(next(data.length, -1)).toBe("NC-002");
    expect(next(720, -1)).toBeUndefined();
    expect(next(0, -1)).toBeUndefined();
  });

  it("reaches both of two marks at the same second", () => {
    const twins: ReplayData = { ...data, items: ["A", "B"].map((id) => ({ id, title: "", file: "", end: { kind: "merged", t: 5, text: "" } })) };
    expect(nextMark(twins, 5, 1, "A")?.id).toBe("B");
    expect(nextMark(twins, 5, -1, "B")?.id).toBe("A");
    expect(nextMark(twins, 5, 1, "B")).toBeUndefined();
  });
});

describe("the clock and the address", () => {
  it("goes past midnight and back", () => {
    expect(clockAt(data, 3600)).toBe("00:00:00");
    expect(timeOfClock(data, "00:00")).toBe(3600);
    expect(timeOfClock(data, "22:59")).toBe(0);
    expect(timeOfClock(data, "01:00")).toBe(data.length);
    for (const bad of ["", "soon", "25:00", "23:75", "23"]) expect(timeOfClock(data, bad)).toBeUndefined();
  });

  it("reads #seconds, #at and #play", () => {
    expect(startFrom(data, "")).toEqual({ seconds: 60, t: 0, play: true });
    expect(startFrom(data, "#seconds=40&play")).toEqual({ seconds: 40, t: 0, play: true });
    expect(startFrom(data, "#at=23:12")).toEqual({ seconds: 60, t: 720, play: false });
    expect(startFrom(data, "#at=23:12&play")).toMatchObject({ t: 720, play: true });
    expect(startFrom(data, "#seconds=0").seconds).toBe(60);
  });
});

// ---- the page itself, on a small stand-in for the browser ----

type Listener = (e: Record<string, unknown>) => void;

class FakeElement {
  textContent = "";
  value = "";
  checked = false;
  hidden = false;
  open = false;
  href = "";
  offsetLeft = 0;
  focused = 0;
  dataset: Record<string, string> = {};
  attributes: Record<string, string> = {};
  props: Record<string, string> = {};
  style = { visibility: "", setProperty: (k: string, v: string) => void (this.props[k] = v) };
  listeners: Record<string, Listener> = {};
  addEventListener(type: string, fn: Listener): void {
    this.listeners[type] = fn;
  }
  setAttribute(k: string, v: string): void {
    this.attributes[k] = v;
  }
  getAttribute(k: string): string | undefined {
    return k === "data-item" ? this.dataset.item : this.attributes[k];
  }
  /** Only marks are looked for. */
  closest(): FakeElement | null {
    return this.dataset.item === undefined ? null : this;
  }
  getBoundingClientRect(): { left: number; width: number } {
    return { left: 100, width: 1000 };
  }
  setPointerCapture(): void {}
  select(): void {}
  focus(): void {
    this.focused++;
  }
  showModal(): void {
    this.open = true;
  }
  close(): void {
    this.open = false;
  }
}

function browser(hash = "", calm = false) {
  const ids = new Map<string, FakeElement>();
  const get = (id: string): FakeElement => {
    const el = ids.get(id) ?? new FakeElement();
    ids.set(id, el);
    return el;
  };
  get("data").textContent = JSON.stringify(data);
  const speeds = [30, 60, 120].map((s) => Object.assign(new FakeElement(), { value: String(s) }));
  const marks = data.items.flatMap((i) => (i.end === undefined ? [] : [Object.assign(new FakeElement(), { dataset: { t: String(i.end.t), item: i.id } })]));
  const document = Object.assign(new FakeElement(), { getElementById: get, querySelectorAll: (q: string) => (q.includes("speed") ? speeds : marks) });
  const frames: ((now: number) => void)[] = [];
  const window = Object.assign(new FakeElement(), {
    location: { hash },
    matchMedia: () => ({ matches: calm }),
    requestAnimationFrame: (fn: (now: number) => void) => frames.push(fn),
    cancelAnimationFrame: () => void frames.splice(0),
    nightSeek: undefined as unknown as (k: number) => void,
  });
  let now = 0;
  /** Let `ms` pass in frames of 100 ms. */
  const wait = (ms: number): void => {
    for (const end = now + ms; now <= end; now += 100) frames.shift()?.(now);
  };
  /** Press a key; true when the page took it. */
  const press = (key = " ", tagName = "BODY", rest: Record<string, unknown> = {}): boolean => {
    let prevented = false;
    document.listeners.keydown?.({ key, target: { tagName, type: rest.type }, preventDefault: () => (prevented = true), ...rest });
    return prevented;
  };
  const fire = (id: string, type: string, e: Record<string, unknown> = {}): boolean => {
    let prevented = false;
    get(id).listeners[type]?.({ target: get(id), button: 0, preventDefault: () => (prevented = true), ...e });
    return prevented;
  };
  /** The lines of the log, from top to bottom. */
  const lines = (): string[] => Array.from({ length: 40 }, (_, i) => i).filter((i) => !get(`row-${i}`).hidden).map((i) => get(`what-${i}`).textContent).reverse();
  const text = (id: string): string => get(id).textContent;
  /** Everything drawn, to compare two pictures. */
  const picture = () => JSON.stringify([[...ids].filter(([id]) => id !== "data").sort(([a], [b]) => a.localeCompare(b)), marks.map((m) => [m.attributes, m.style.visibility])]);
  return { document, window, speeds, marks, frames, get, text, wait, press, fire, lines, picture };
}

const start = (b: ReturnType<typeof browser>): void => startReplay(b.document as unknown as Document, b.window as unknown as Window);

describe("startReplay", () => {
  let b: ReturnType<typeof browser>;
  beforeEach(() => {
    b = browser();
    start(b);
  });

  it("plays evenly, the whole night in 60 seconds, and stops at the end", () => {
    expect(b.text("play-text")).toBe("Pause");
    b.wait(30_000);
    expect(b.text("clock")).toMatch(/^23:45:/);
    b.wait(31_000);
    expect(b.text("clock")).toBe("00:30:10");
    expect(b.text("play-text")).toBe("Play");
    b.fire("play", "click");
    expect(b.text("clock")).toBe("23:00:00");
  });

  it("doesn't jump after a pause without frames", () => {
    b.frames.shift()?.(0);
    b.frames.shift()?.(20_000);
    expect(b.text("clock")).toBe("23:00:22");
  });

  it("pauses with the space bar, but leaves a focused button alone", () => {
    expect(b.press()).toBe(true);
    expect(b.text("play-text")).toBe("Play");
    expect(b.press(" ", "BUTTON")).toBe(false);
    expect(b.press(" ", "BODY", { repeat: true })).toBe(true);
    expect(b.text("play-text")).toBe("Play");
    b.press();
    expect(b.text("play-text")).toBe("Pause");
  });

  it("ignores its keys while someone types, with a modifier, on a choice, and behind the list of keys", () => {
    b.window.nightSeek(0);
    b.get("keys-box");
    const before = b.picture();
    for (const key of [" ", "n", "3", "/", "?", "ArrowRight"]) {
      expect(b.press(key, "INPUT", { type: "text" })).toBe(false);
      expect(b.press(key, "BODY", { ctrlKey: true })).toBe(false);
    }
    expect(b.press("ArrowRight", "INPUT", { type: "radio" })).toBe(false);
    expect(b.press("x")).toBe(false);
    b.get("keys-box").open = true;
    expect(b.press("n")).toBe(false);
    b.get("keys-box").open = false;
    expect(b.picture()).toBe(before);
    expect(b.press("ArrowRight", "INPUT", { type: "range" })).toBe(true);
    expect(b.text("clock")).toBe("23:01:00");
  });

  it("opens and closes the list of keys", () => {
    b.press("?");
    expect(b.get("keys-box").open).toBe(true);
    b.fire("keys-close", "click");
    expect(b.get("keys-box").open).toBe(false);
    expect(actionOf("5")).toBe("reporter");
  });

  it("goes a minute back and on, and from mark to mark", () => {
    b.window.location.hash = "#at=23:10";
    b.window.listeners.hashchange?.({});
    b.press("ArrowLeft");
    expect(b.text("clock")).toBe("23:09:00");
    b.fire("forward", "click");
    expect(b.text("clock")).toBe("23:10:00");
    b.press("n");
    expect([b.text("clock"), b.text("now-id"), b.text("now-link"), b.get("now-link").href]).toEqual(["23:12:00", "NC-001", "Open PR #7", "https://github.com/o/r/pull/7"]);
    b.press("n");
    b.press("n");
    expect([b.text("clock"), b.text("now-id"), b.get("now-link").hidden]).toEqual(["23:32:00", "NC-002", true]);
    b.fire("previous", "click");
    b.press("p");
    expect(b.text("clock")).toBe("23:12:00");
  });

  it("draws the pipeline and the spinner of the agent that acts", () => {
    b.window.nightSeek(490 / data.length);
    const frame = spinnerAt(data.length, 490);
    expect([0, 1, 2, 3, 4, 5].map((i) => b.text(`sign-${i}`))).toEqual(["✓", frame, "·", "·", "·", "·"]);
    expect([b.text("try"), b.text("spin-builder"), b.text("spin-planner")]).toEqual(["try 2", frame, ""]);
    b.window.nightSeek(1);
    expect(b.get("pipeline").attributes["data-show"]).toBe("no");
    expect(b.text("spin-reporter")).toBe("");
  });

  it("filters the log by agent with a click or a key, and again shows all", () => {
    b.window.nightSeek(560 / data.length);
    const all = b.lines();
    b.press("4");
    expect(b.lines()).toEqual([expect.stringContaining("SonarQube said no"), "Sent NC\u2011001 back to the Builder"]);
    expect([b.text("log-title"), b.get("card-gatekeeper").attributes["aria-pressed"]]).toEqual(["log · only gatekeeper", "true"]);
    b.fire("card-gatekeeper", "click");
    expect(b.lines()).toEqual(all);
  });

  it("jumps to a line of the log and pauses; lines that don't fit are out of reach", () => {
    b.wait(20_000);
    b.get("row-3").offsetLeft = 400;
    b.press("2");
    b.fire("jump-0", "click");
    expect([b.text("clock"), b.text("play-text")]).toEqual(["23:02:00", "Play"]);
    b.press("2");
    b.window.nightSeek(1);
    expect([b.get("row-2").style.visibility, b.get("row-3").style.visibility]).toEqual(["visible", "hidden"]);
    b.window.nightSeek(0);
    b.fire("jump-9", "click");
    expect(b.text("clock")).toBe("23:00:00");
  });

  it("finds: choose with up and down, jump with Enter, close with Escape", () => {
    const type = (query: string): void => {
      b.get("find-input").value = query;
      b.fire("find-input", "input");
    };
    b.press("/");
    expect([b.get("find-box").hidden, b.get("find-input").focused]).toEqual([false, 1]);
    type("nc-001");
    expect(b.text("find-count")).toBe("8 events match.");
    for (const key of ["ArrowUp", "ArrowDown", "ArrowDown"]) expect(b.fire("find-input", "keydown", { key })).toBe(true);
    expect(b.get("row-5").attributes["data-chosen"]).toBe("yes");
    b.fire("find-input", "keydown", { key: "Enter" });
    expect([b.text("clock"), b.text("play-text")]).toEqual(["23:05:00", "Play"]);
    b.fire("jump-0", "click");
    expect([b.text("clock"), b.get("row-0").attributes["data-chosen"]]).toEqual(["23:12:00", "yes"]);
    expect(b.fire("find-input", "keydown", { key: "a" })).toBe(false);
    type("nothing like it");
    b.fire("find-input", "keydown", { key: "ArrowDown" });
    b.fire("find-input", "keydown", { key: "Enter" });
    expect([b.text("find-count"), b.lines(), b.text("clock")]).toEqual(["No event matches.", [], "23:12:00"]);
    b.fire("find-input", "keydown", { key: "Escape" });
    expect([b.get("find-box").hidden, b.get("find").focused, b.text("log-title")]).toEqual([true, 1, "log"]);
    b.press("Escape");
    expect(b.get("find").focused).toBe(1);
  });

  it("tells about the mark pointed at, and a click pauses there and shows its item", () => {
    b.window.nightSeek(1);
    const [target] = b.marks;
    b.fire("field", "pointerover", { target });
    expect(b.text("sky-info")).toMatch(/^23:12 · PR #7 · NC-001 · /);
    b.fire("field", "pointerout", { target });
    expect([b.get("sky-info").hidden, b.get("legend").hidden]).toEqual([true, false]);
    b.press();
    expect(b.fire("field", "click", { target, ctrlKey: true })).toBe(false);
    expect(b.text("play-text")).toBe("Pause");
    expect(b.fire("field", "click", { target })).toBe(true);
    expect([b.text("clock"), b.text("play-text"), b.text("now-id"), target?.attributes["data-pin"]]).toEqual(["23:12:00", "Play", "NC-001", "yes"]);
    expect(b.text("sky-info")).toContain("NC-001");
    b.press("ArrowRight");
    expect(target?.attributes["data-pin"]).toBe("no");
    expect(b.fire("field", "click")).toBe(false);
  });

  it("seeks by clicking and dragging in the sky, and plays on afterwards", () => {
    b.fire("sky", "pointerdown", { clientX: 600 });
    expect([b.text("clock"), b.text("play-text")]).toEqual(["23:45:05", "Play"]);
    b.fire("sky", "pointermove", { clientX: 5000 });
    expect(b.text("clock")).toBe("00:30:10");
    b.fire("sky", "pointermove", { clientX: 100 });
    b.fire("sky", "pointerup");
    expect([b.text("clock"), b.text("play-text")]).toEqual(["23:00:00", "Pause"]);
    b.press();
    b.fire("sky", "pointermove", { clientX: 600 });
    b.fire("sky", "pointerdown", { clientX: 600, button: 2 });
    // On a mark a small movement is still a click.
    b.fire("sky", "pointerdown", { clientX: 600, target: b.marks[0] });
    b.fire("sky", "pointermove", { clientX: 603 });
    expect(b.text("clock")).toBe("23:00:00");
    b.fire("sky", "pointermove", { clientX: 610 });
    b.fire("sky", "pointerup");
    expect([b.text("clock"), b.text("play-text")]).toEqual(["23:45:59", "Play"]);
  });

  it("seeks, changes speed and follows the address", () => {
    b.get("seek").value = "1920";
    b.get("seek").listeners.input?.({});
    expect(b.text("clock")).toBe("23:32:00");
    expect(b.text("given-up")).toBe("1");
    b.speeds[0]?.listeners.change?.({});
    b.window.nightSeek(0);
    b.press();
    b.wait(10_000);
    expect(b.text("clock")).toMatch(/^23:30:/);
    b.window.location.hash = "#at=23:12";
    b.window.listeners.hashchange?.({});
    expect([b.text("clock"), b.text("play-text"), b.text("merged")]).toEqual(["23:12:00", "Play", "1"]);
  });

  it("nightSeek pauses and draws one moment, the same one every time", () => {
    b.window.nightSeek(0.3);
    const first = b.picture();
    expect(b.text("play-text")).toBe("Play");
    expect(b.frames).toHaveLength(0);
    b.window.nightSeek(1);
    expect(b.text("clock")).toBe("00:30:10");
    expect(b.picture()).not.toBe(first);
    b.window.nightSeek(0.3);
    expect(b.picture()).toBe(first);
    b.window.nightSeek(Number.NaN);
    expect(b.text("clock")).toBe("23:00:00");
  });

  it("shows a mark from its time on", () => {
    const mark = b.marks[0];
    b.window.nightSeek(700 / data.length);
    expect(mark?.style.visibility).toBe("hidden");
    b.window.nightSeek(725 / data.length);
    expect(mark?.style.visibility).toBe("visible");
    expect(b.get("playhead").props.left).toBe(`${((725 / data.length) * 100).toFixed(3)}%`);
  });

  it("starts paused for a visitor who prefers reduced motion", () => {
    const calm = browser("#seconds=30&play", true);
    start(calm);
    expect(calm.text("play-text")).toBe("Play");
    expect(calm.speeds.map((s) => s.checked)).toEqual([true, false, false]);
  });
});

it("puts the log's texts in with textContent, never as markup", () => {
  const b = browser("#at=23:32");
  start(b);
  expect(b.text("now-result")).toBe("× Given up: </script><b>not</b> this");
  expect(b.lines().at(-1)).toBe("Gave up on NC\u2011002: </script><b>not</b> this");
  expect(replayHtml(data)).not.toMatch(/innerHTML|insertAdjacentHTML|document\.write/);
});

it("the script in the written page runs by itself and draws the same picture", () => {
  const script = replayHtml(data).split("<script>")[1]?.split("</script>")[0] ?? "";
  const inPage = browser("#at=23:32");
  runInNewContext(script, { document: inPage.document, window: inPage.window, URLSearchParams });
  const direct = browser("#at=23:32");
  start(direct);
  expect(inPage.text("now-id")).toBe("NC-002");
  expect(inPage.picture()).toBe(direct.picture());
});
