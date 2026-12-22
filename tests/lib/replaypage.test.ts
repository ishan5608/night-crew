import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { replayData, replayHtml } from "../../src/lib/replay.js";
import { clockAt, nowText, startFrom, startReplay, stateAt, timeOfClock } from "../../src/lib/replaypage.js";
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

  it("lists the last 6 events, newest first", () => {
    expect(at("23:02").recent.map((e) => e.event)).toEqual(["plan_written", "scout_scan", "run_start"]);
    const { recent } = at("23:12");
    expect(recent).toHaveLength(6);
    expect(recent[0]?.text).toBe("Merged PR #7 (NC-001)");
  });

  it("shows the item, its end, an idle hour and the end of the night", () => {
    const now = (clock: string) => nowText(at(clock));
    expect(now("23:01").title).toBe("The crew is getting ready.");
    expect(now("23:05")).toEqual({ id: "NC-001", title: "Remove this <b>redundant</b> return.", file: "boltons/a.py:5", result: "" });
    expect(now("23:13")).toMatchObject({ id: "NC-001", result: expect.stringContaining("Merged: ") });
    // The Scout's look at NC-003 is not the crew's work.
    expect(now("23:35")).toMatchObject({ id: "NC-002", result: "Given up: </script><b>not</b> this" });
    expect(now("23:45").title).toBe("Nothing left to fix. Scout looks again every few minutes.");
    expect(now("00:30").title).toBe("The night is over: 1 merged, 1 given up.");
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
  const marks = data.items.flatMap((i) => (i.end === undefined ? [] : [Object.assign(new FakeElement(), { dataset: { t: String(i.end.t) } })]));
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
  const press = (tagName = "BODY", repeat = false): boolean => {
    let prevented = false;
    document.listeners.keydown?.({ key: " ", target: { tagName }, repeat, preventDefault: () => (prevented = true) });
    return prevented;
  };
  const text = (id: string): string => get(id).textContent;
  /** Everything drawn, to compare two pictures. */
  const picture = () => JSON.stringify([[...ids].filter(([id]) => id !== "data").sort(([a], [b]) => a.localeCompare(b)), marks.map((m) => [m.props, m.style.visibility])]);
  return { document, window, speeds, marks, frames, get, text, wait, press, picture };
}

const start = (b: ReturnType<typeof browser>): void => startReplay(b.document as unknown as Document, b.window as unknown as Window);

describe("startReplay", () => {
  let b: ReturnType<typeof browser>;
  beforeEach(() => {
    b = browser();
    start(b);
  });

  it("plays evenly, the whole night in 60 seconds, and stops at the end", () => {
    expect(b.text("play")).toBe("Pause");
    b.wait(30_000);
    expect(b.text("clock")).toMatch(/^23:45:/);
    b.wait(31_000);
    expect(b.text("clock")).toBe("00:30:10");
    expect(b.text("play")).toBe("Play");
    b.get("play").listeners.click?.({});
    expect(b.text("clock")).toBe("23:00:00");
  });

  it("doesn't jump after a pause without frames", () => {
    b.frames.shift()?.(0);
    b.frames.shift()?.(20_000);
    expect(b.text("clock")).toBe("23:00:22");
  });

  it("pauses with the space bar, but leaves a focused button alone", () => {
    expect(b.press()).toBe(true);
    expect(b.text("play")).toBe("Play");
    expect(b.press("BUTTON")).toBe(false);
    expect(b.press("BODY", true)).toBe(true);
    expect(b.text("play")).toBe("Play");
    b.press();
    expect(b.text("play")).toBe("Pause");
  });

  it("seeks, changes speed, starts again and follows the address", () => {
    b.get("seek").value = "1920";
    b.get("seek").listeners.input?.({});
    expect(b.text("clock")).toBe("23:32:00");
    expect(b.text("given-up")).toBe("1");
    b.speeds[0]?.listeners.change?.({});
    b.get("again").listeners.click?.({});
    b.wait(10_000);
    expect(b.text("clock")).toMatch(/^23:30:/);
    b.window.location.hash = "#at=23:12";
    b.window.listeners.hashchange?.({});
    expect([b.text("clock"), b.text("play"), b.text("merged")]).toEqual(["23:12:00", "Play", "1"]);
  });

  it("nightSeek pauses and draws one moment, the same one every time", () => {
    b.window.nightSeek(0.3);
    const first = b.picture();
    expect(b.text("play")).toBe("Play");
    expect(b.frames).toHaveLength(0);
    b.window.nightSeek(1);
    expect(b.text("clock")).toBe("00:30:10");
    expect(b.picture()).not.toBe(first);
    b.window.nightSeek(0.3);
    expect(b.picture()).toBe(first);
    b.window.nightSeek(Number.NaN);
    expect(b.text("clock")).toBe("23:00:00");
  });

  it("drops a mark into place at its time", () => {
    const mark = b.marks[0];
    b.window.nightSeek(700 / data.length);
    expect(mark?.style.visibility).toBe("hidden");
    b.window.nightSeek(725 / data.length);
    expect(mark?.style.visibility).toBe("visible");
    expect(Number(mark?.props["--up"])).toBeGreaterThan(0.5);
    b.window.nightSeek(1);
    expect(mark?.props["--up"]).toBe("0.000");
  });

  it("starts paused for a visitor who prefers reduced motion", () => {
    const calm = browser("#seconds=30&play", true);
    start(calm);
    expect(calm.text("play")).toBe("Play");
    expect(calm.speeds.map((s) => s.checked)).toEqual([true, false, false]);
  });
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
