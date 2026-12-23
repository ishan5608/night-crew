import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { templateWords } from "../../src/agents/reporter.js";
import { renderHtml } from "../../src/agents/reporthtml.js";
import {
  choicesOf, commandText, countText, decidedText, firstRules, handoverEnd, handoverWords, mergedMatches, moreRulesText, nextOpen, prOf, progressBar,
  progressTail, progressTitle, progressWords, readChoices,
  reportAction, requeueIds, saveChoices, shownRows, startReport, storageKey, storageOf, type CaseRow, type Filter, type MergedRow,
} from "../../src/lib/reportpage.js";
import { caseFacts, fixtureFacts } from "../fixtures/report.js";

const CASES: CaseRow[] = [
  { id: "NC-013", kind: "api" },
  { id: "NC-006", kind: "person" },
  { id: "NC-072", kind: "saidno" },
  { id: "NC-018", kind: "dispute" },
  { id: "NC-083", kind: "dispute" },
];

describe("choices and the handover", () => {
  it("has two choices for every kind of case", () => {
    expect(choicesOf("api")).toEqual(["Put the old name back", "Release as a breaking change"]);
    expect(choicesOf("dispute")).toEqual(["Tirion is right: try again", "The Verifier is right: leave it"]);
    expect(choicesOf("saidno")).toEqual(["Try again", "I'll fix it by hand"]);
    expect(choicesOf("person")).toEqual(["Try again", "I'll look at it"]);
  });

  it("makes no command and no words before anything is decided", () => {
    expect(requeueIds(CASES, {})).toEqual([]);
    expect(commandText([])).toBe("");
    expect(handoverWords(CASES, {})).toBe("");
    expect(handoverEnd(0, 5)).toBe("Decide each row above; the command to paste shows up here.");
    expect(progressTitle(0, 5)).toBe("your turn ─ 0 of 5 decided ░░░░░░░░░░");
  });

  it("puts the tries into the command and the rest into words, with some decided", () => {
    const some = { "NC-013": 0, "NC-072": 1, "NC-018": 0 };
    expect(commandText(requeueIds(CASES, some))).toBe("npm run requeue -- NC-018");
    expect(handoverWords(CASES, some)).toBe("By hand: NC-072. Put the old name back: NC-013.");
    expect(handoverEnd(3, 5)).toBe("");
    expect(progressTitle(3, 5)).toBe("your turn ─ 3 of 5 decided ██████░░░░");
    expect(decidedText(3, 5)).toBe("3 of 5 decided");
  });

  it("says so when all are decided", () => {
    const all = { "NC-013": 1, "NC-006": 1, "NC-072": 0, "NC-018": 0, "NC-083": 1 };
    expect(commandText(requeueIds(CASES, all))).toBe("npm run requeue -- NC-072 NC-018");
    expect(handoverWords(CASES, all)).toBe("You look at it: NC-006. The Verifier is right: NC-083. Release as a breaking change: NC-013.");
    expect(handoverEnd(5, 5)).toBe("All decided. Go get a coffee.");
    expect(progressBar(5, 5, 10)).toBe("██████████");
  });

  it("has nothing to decide on a quiet night", () => {
    expect(progressTitle(0, 0)).toBe("your turn ─ nothing needs you");
    expect(progressWords(3, 5)).toBe("your turn ─ 3 of 5 decided");
    expect(progressTail(3, 5)).toBe(" ██████░░░░");
    expect(progressTail(0, 0)).toBe("");
    expect(decidedText(0, 0)).toBe("nothing to decide");
    expect(handoverEnd(0, 0)).toBe("Nothing needs you. Go get a coffee.");
    expect(nextOpen([], {}, 0)).toBe(-1);
  });

  it("finds the next row without a choice, going round", () => {
    expect(nextOpen(CASES, { "NC-006": 0 }, 0)).toBe(2);
    expect(nextOpen(CASES, { "NC-083": 0 }, 3)).toBe(0);
    expect(nextOpen(CASES, Object.fromEntries(CASES.map((c) => [c.id, 1])), 0)).toBe(-1);
  });
});

describe("storage", () => {
  const data = { runId: "2026-12-21-2201", cases: CASES };
  const store = (value: string | null) => ({ getItem: (key: string) => (key === storageKey(data.runId) ? value : null) });

  it("reads this run's choices, only for its own rows and only 0 or 1", () => {
    expect(readChoices(store(JSON.stringify({ "NC-013": 1, "NC-006": 2, "NC-999": 0, "NC-072": "0" })), data)).toEqual({ "NC-013": 1 });
    expect(storageKey("2026-12-21-2201")).toBe("night-crew:report:2026-12-21-2201");
  });

  it("starts empty when storage is missing or broken", () => {
    expect(readChoices(null, data)).toEqual({});
    expect(readChoices(store(null), data)).toEqual({});
    expect(readChoices(store("{not json"), data)).toEqual({});
    expect(readChoices(store("null"), data)).toEqual({});
    expect(readChoices(store("[1]"), data)).toEqual({});
    const throwing = { getItem: (): string => { throw new Error("denied"); } };
    expect(readChoices(throwing, data)).toEqual({});
  });

  it("saves when it may, and goes on when it may not", () => {
    const saved: Record<string, string> = {};
    expect(saveChoices({ setItem: (k, v) => void (saved[k] = v) }, "r", { "NC-1": 0 })).toBe(true);
    expect(saved).toEqual({ "night-crew:report:r": '{"NC-1":0}' });
    expect(saveChoices(null, "r", {})).toBe(false);
    expect(saveChoices({ setItem: () => { throw new Error("full"); } }, "r", {})).toBe(false);
    const locked = Object.defineProperty({}, "localStorage", { get: () => { throw new Error("SecurityError"); } }) as Window;
    expect(storageOf(locked)).toBeNull();
    expect(storageOf({} as Window)).toBeNull();
  });
});

describe("filtering the merged list", () => {
  const rows: MergedRow[] = Array.from({ length: 12 }, (_, i) => ({
    id: `NC-${100 + i}`,
    text: i === 3 ? "Removed a redundant return" : `Fix ${i}`,
    rule: i % 2 === 0 ? "python:S3626" : "python:S117",
    pr: i === 11 ? null : 90 + i,
    time: `0${i % 3}:10`,
    hour: `0${i % 3}`,
  }));
  const f = (patch: Partial<Filter> = {}): Filter => ({ text: "", all: false, ...patch });

  it("filters by text, id, PR, rule and hour, each alone", () => {
    expect(shownRows(rows, f({ text: "REDUNDANT" }))).toEqual([3]);
    expect(shownRows(rows, f({ text: "nc-105" }))).toEqual([5]);
    expect(shownRows(rows, f({ text: "#97" }))).toEqual([7]);
    expect(shownRows(rows, f({ text: "PR 97" }))).toEqual([7]);
    expect(shownRows(rows, f({ rule: "python:S117" }))).toEqual([1, 3, 5, 7, 9, 11]);
    expect(shownRows(rows, f({ hour: "02" }))).toEqual([2, 5, 8, 11]);
    expect(shownRows(rows, f({ text: "s117" }))).toEqual([1, 3, 5, 7, 9, 11]);
  });

  it("filters by all of them together", () => {
    expect(shownRows(rows, f({ rule: "python:S117", hour: "02" }))).toEqual([5, 11]);
    expect(shownRows(rows, f({ rule: "python:S117", hour: "02", text: "fix 11" }))).toEqual([11]);
    expect(shownRows(rows, f({ rule: "python:S3626", text: "redundant" }))).toEqual([]);
  });

  it("shows the first 10 without a filter, and all after Show all", () => {
    expect(shownRows(rows, f())).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(shownRows(rows, f({ all: true }))).toHaveLength(12);
    expect(shownRows(rows, f({ text: "   " }))).toHaveLength(10);
  });

  it("counts only while a filter is on", () => {
    expect(countText(12, 44, true)).toBe("12 of 44");
    expect(countText(44, 44, false)).toBe("");
  });

  it("reads a PR number in the ways people write it", () => {
    expect([prOf("97"), prOf("#97"), prOf("pr 97"), prOf("PR #97"), prOf("pr#97")]).toEqual([97, 97, 97, 97, 97]);
    expect([prOf(""), prOf("#"), prOf("9a"), prOf("pr")]).toEqual([undefined, undefined, undefined, undefined]);
    expect(mergedMatches(rows[11] as MergedRow, f({ text: "#101" }))).toBe(false);
  });

  it("knows its keys", () => {
    expect(["j", "ArrowDown", "k", "ArrowUp", "/", "c", "?", "1", "6", "7", "x", "F1"].map(reportAction)).toEqual([
      "down", "down", "up", "up", "find", "copy", "keys", "window 1", "window 6", undefined, undefined, undefined,
    ]);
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
  clicks = 0;
  attributes: Record<string, string> = {};
  listeners: Record<string, Listener[]> = {};
  constructor(
    readonly id: string,
    private readonly owner: { activeElement: FakeElement | null },
  ) {}
  addEventListener(type: string, fn: Listener): void {
    (this.listeners[type] ??= []).push(fn);
  }
  setAttribute(k: string, v: string): void {
    this.attributes[k] = v;
  }
  getAttribute(k: string): string | null {
    return this.attributes[k] ?? null;
  }
  focus(): void {
    this.owner.activeElement = this;
  }
  click(): void {
    this.clicks++;
  }
  showModal(): void {
    this.open = true;
  }
  close(): void {
    this.open = false;
  }
}

interface BrowserOptions {
  storage?: "none" | "locked" | Record<string, string>;
  clipboard?: "allowed" | "refused" | "none";
}

/** A stand-in for the browser, built from the written page: its rows' marks, status bar links and data. */
function browser(html: string, opts: BrowserOptions = {}) {
  const ids = new Map<string, FakeElement>();
  const owner = { activeElement: null as FakeElement | null };
  const get = (id: string): FakeElement => {
    const el = ids.get(id) ?? new FakeElement(id, owner);
    ids.set(id, el);
    return el;
  };
  get("data").textContent = html.split('<script type="application/json" id="data">')[1]?.split("</script>")[0] ?? "";
  for (const m of html.matchAll(/<li class="case" id="(case-\d+)" data-kind="[a-z]+" data-mark="([^"]+)"/g)) get(m[1] ?? "").setAttribute("data-mark", m[2] ?? "");
  const links = [...html.matchAll(/<a href="[^"]*"[^>]*>(\d:\w+\*?)<\/a>/g)].map((m) => Object.assign(new FakeElement(`link ${m[1]}`, owner), { textContent: m[1] ?? "" }));
  const statusText = new FakeElement("status-text", owner);
  const root = new FakeElement("html", owner);
  const documentListeners: Record<string, Listener[]> = {};
  const document = {
    get activeElement() {
      return owner.activeElement;
    },
    documentElement: root,
    getElementById: (id: string) => get(id),
    querySelector: (sel: string) => (sel === ".status-text" ? statusText : null),
    querySelectorAll: (sel: string) => (sel === ".status a" ? links : []),
    addEventListener: (type: string, fn: Listener) => void (documentListeners[type] ??= []).push(fn),
  };
  const saved: Record<string, string> = typeof opts.storage === "object" ? opts.storage : {};
  const storage = { getItem: (k: string) => saved[k] ?? null, setItem: (k: string, v: string) => void (saved[k] = v) };
  const copied: string[] = [];
  const timers: [() => void, number][] = [];
  const selected: FakeElement[] = [];
  const clipboard = {
    writeText: (text: string) => (opts.clipboard === "refused" ? Promise.reject(new Error("NotAllowedError")) : (copied.push(text), Promise.resolve())),
  };
  const window: Record<string, unknown> = {
    navigator: opts.clipboard === "none" ? {} : { clipboard },
    setTimeout: (fn: () => void, ms: number) => timers.push([fn, ms]),
    getSelection: () => ({ selectAllChildren: (el: FakeElement) => selected.push(el) }),
  };
  if (opts.storage === "locked") Object.defineProperty(window, "localStorage", { get: () => { throw new Error("SecurityError"); } });
  else if (opts.storage !== "none") window.localStorage = storage;
  /** Press a key on `target`; true when the page took it. */
  const press = (key: string, target: Record<string, unknown> = { tagName: "BODY" }, rest: Record<string, unknown> = {}): boolean => {
    let prevented = false;
    for (const fn of documentListeners.keydown ?? []) fn({ key, target, preventDefault: () => (prevented = true), ...rest });
    return prevented;
  };
  const fire = (id: string, type: string, e: Record<string, unknown> = {}): void => {
    for (const fn of get(id).listeners[type] ?? []) fn({ target: get(id), ...e });
  };
  /** Choose choice `n` of row `i`, as a click on its radio button does. */
  const choose = (i: number, n: number): void => {
    get(`choice-${i}-${n}`).checked = true;
    fire(`choice-${i}-${n}`, "change");
  };
  const text = (id: string): string => get(id).textContent;
  /** The panel's title: its words, then the bar that a phone leaves out. */
  const title = (): string => text("turn-words") + text("turn-bar");
  const open = (): number[] => [...ids].filter(([id, el]) => id.startsWith("case-body-") && !el.hidden).map(([id]) => Number(id.slice(10)));
  const shown = (): number[] => [...ids].filter(([id, el]) => /^m-\d+$/.test(id) && !el.hidden).map(([id]) => Number(id.slice(2)));
  const start = (): void => startReport(document as unknown as Document, window as unknown as Window);
  return { document, window, root, get, text, title, press, fire, choose, open, shown, start, saved, copied, timers, selected, links, statusText, owner };
}

const caseHtml = (): string => {
  const f = caseFacts();
  return renderHtml(f, templateWords(f), { replay: true, links: { home: "https://h.example/", video: "https://v.example/", code: "https://c.example/" } });
};

/** A started page with the four rows: NC-100 api, NC-006 person, NC-005 saidno, NC-021 dispute. */
function started(opts: BrowserOptions = {}) {
  const b = browser(caseHtml(), opts);
  b.start();
  return b;
}

describe("startReport", () => {
  it("opens the first row, shows the progress and turns on what needs JavaScript", () => {
    const b = started();
    expect(b.open()).toEqual([0]);
    expect(b.get("case-head-1").attributes["aria-expanded"]).toBe("false");
    expect(b.title()).toBe("your turn ─ 0 of 4 decided ░░░░░░░░░░");
    expect(b.statusText.textContent).toBe("0 of 4 decided");
    expect(b.root.attributes["data-js"]).toBe("yes");
    expect(b.get("merged-all").open).toBe(true);
    expect(b.get("handover-cmd").hidden).toBe(true);
    expect(b.text("handover-end")).toBe("Decide each row above; the command to paste shows up here.");
  });

  it("marks a chosen row ✓, moves the focus to the next open row, and keeps the choice for this run", () => {
    const b = started();
    b.choose(0, 0);
    expect(b.text("case-mark-0")).toBe("✓");
    expect(b.get("case-0").attributes["data-decided"]).toBe("yes");
    expect(b.open()).toEqual([1]);
    expect(b.owner.activeElement?.id).toBe("case-head-1");
    expect(b.get("undo-0").hidden).toBe(false);
    expect(b.title()).toBe("your turn ─ 1 of 4 decided ███░░░░░░░");
    expect(b.statusText.textContent).toBe("1 of 4 decided");
    expect(b.text("handover-words")).toBe("Put the old name back: NC-100.");
    expect(b.get("handover-cmd").hidden).toBe(true);
    expect(JSON.parse(b.saved["night-crew:report:2026-12-20-2158"] ?? "")).toEqual({ "NC-100": 0 });
  });

  it("makes the command from the choices, and says when all are decided", () => {
    const b = started();
    b.choose(0, 1);
    b.choose(1, 0);
    b.choose(2, 1);
    expect(b.text("cmd")).toBe("npm run requeue -- NC-006");
    expect(b.get("handover-cmd").hidden).toBe(false);
    b.choose(3, 0);
    expect(b.text("cmd")).toBe("npm run requeue -- NC-006 NC-021");
    expect(b.text("handover-words")).toBe("By hand: NC-005. Release as a breaking change: NC-100.");
    expect(b.text("handover-end")).toBe("All decided. Go get a coffee.");
    expect(b.owner.activeElement?.id).toBe("handover");
    expect(b.title()).toBe("your turn ─ 4 of 4 decided ██████████");
  });

  it("takes a choice back with Undo", () => {
    const b = started();
    b.choose(1, 0);
    b.fire("undo-1", "click");
    expect(b.text("case-mark-1")).toBe("▲");
    expect(b.get("choice-1-0").checked).toBe(false);
    expect(b.get("undo-1").hidden).toBe(true);
    expect(b.text("cmd")).toBe("");
    expect(b.owner.activeElement?.id).toBe("choice-1-0");
    expect(JSON.parse(b.saved["night-crew:report:2026-12-20-2158"] ?? "")).toEqual({});
  });

  it("comes back with the choices kept, and opens the first row without one", () => {
    const b = started({ storage: { "night-crew:report:2026-12-20-2158": '{"NC-100":1,"NC-006":0}' } });
    expect(b.open()).toEqual([2]);
    expect(b.get("choice-0-1").checked).toBe(true);
    expect([b.text("case-mark-0"), b.text("case-mark-2"), b.text("case-mark-3")]).toEqual(["✓", "×", "×"]);
    expect(b.text("cmd")).toBe("npm run requeue -- NC-006");
  });

  it.each<[string, BrowserOptions["storage"]]>([
    ["missing", "none"],
    ["locked", "locked"],
    ["broken", { "night-crew:report:2026-12-20-2158": "{oops" }],
  ])("works when storage is %s", (_name, storage) => {
    const b = started({ storage });
    expect(b.open()).toEqual([0]);
    b.choose(0, 0);
    expect(b.text("case-mark-0")).toBe("✓");
    expect(b.title()).toBe("your turn ─ 1 of 4 decided ███░░░░░░░");
  });

  it("opens and closes a row on click", () => {
    const b = started();
    b.fire("case-head-2", "click");
    expect(b.open()).toEqual([0, 2]);
    b.fire("case-head-0", "click");
    expect(b.open()).toEqual([2]);
    expect(b.get("case-head-0").attributes["aria-expanded"]).toBe("false");
  });
});

describe("copying the command", () => {
  const ready = (clipboard: BrowserOptions["clipboard"]) => {
    const b = started({ clipboard });
    b.choose(1, 0);
    return b;
  };
  const settle = (): Promise<void> => new Promise((done) => setTimeout(done, 0));

  it("copies, says Copied for two seconds, and also with the key c", async () => {
    const b = ready("allowed");
    b.fire("copy", "click");
    await settle();
    expect(b.copied).toEqual(["npm run requeue -- NC-006"]);
    expect(b.text("copy-text")).toBe("Copied");
    expect(b.timers.map(([, ms]) => ms)).toEqual([2000]);
    b.timers[0]?.[0]();
    expect(b.text("copy-text")).toBe("Copy command");
    expect(b.press("c")).toBe(true);
    await settle();
    expect(b.copied).toHaveLength(2);
  });

  it("selects the command when copying is refused or not there", async () => {
    for (const clipboard of ["refused", "none"] as const) {
      const b = ready(clipboard);
      b.fire("copy", "click");
      await settle();
      expect(b.selected.map((el) => el.id)).toEqual(["cmd"]);
      expect(b.text("copy-note")).toBe("Copying isn't allowed here. The command is selected: press Ctrl+C.");
      expect(b.copied).toEqual([]);
    }
  });

  it("does nothing without a command", async () => {
    const b = started();
    b.fire("copy", "click");
    await settle();
    expect([b.copied, b.selected]).toEqual([[], []]);
  });
});

describe("the merged list on the page", () => {
  it("shows the first 10, then all with Show all", () => {
    const b = started();
    expect(b.shown()).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(b.get("show-all").hidden).toBe(false);
    expect(b.get("clear").hidden).toBe(true);
    expect(b.text("merged-count")).toBe("");
    b.fire("show-all", "click");
    expect(b.shown()).toHaveLength(12);
    expect(b.get("show-all").hidden).toBe(true);
  });

  it("filters by text, by a rule and by an hour, alone and together, and Clear removes them all", () => {
    const b = started();
    b.get("filter-input").value = "NC-108";
    b.fire("filter-input", "input");
    expect(b.shown()).toEqual([8]);
    expect(b.text("merged-count")).toBe("1 of 12");
    b.get("filter-input").value = "";
    b.fire("filter-input", "input");
    b.fire("rule-0", "click");
    expect(b.get("rule-0").attributes["aria-pressed"]).toBe("true");
    expect(b.shown()).toEqual([1, 3, 5, 7, 9, 11]);
    b.fire("hour-2", "click");
    expect(b.get("hour-2").attributes["aria-pressed"]).toBe("true");
    expect(b.shown()).toEqual([9, 11]);
    expect(b.text("merged-count")).toBe("2 of 12");
    expect(b.get("clear").hidden).toBe(false);
    b.fire("hour-2", "click");
    expect(b.shown()).toEqual([1, 3, 5, 7, 9, 11]);
    b.fire("hour-0", "click");
    b.get("filter-input").value = "#91";
    b.fire("filter-input", "input");
    expect(b.shown()).toEqual([1]);
    b.fire("clear", "click");
    expect(b.get("filter-input").value).toBe("");
    expect(b.shown()).toHaveLength(10);
    expect(b.get("rule-0").attributes["aria-pressed"]).toBe("false");
    expect(b.get("hour-0").attributes["aria-pressed"]).toBe("false");
  });

  it("says so when nothing matches, and Escape in the filter clears it", () => {
    const b = started();
    b.get("filter-input").value = "nothing like this";
    b.fire("filter-input", "input");
    expect(b.shown()).toEqual([]);
    expect(b.get("merged-empty").hidden).toBe(false);
    expect(b.text("merged-count")).toBe("0 of 12");
    b.fire("filter-input", "keydown", { key: "Escape" });
    expect(b.get("merged-empty").hidden).toBe(true);
    expect(b.shown()).toHaveLength(10);
  });
});

describe("keys", () => {
  it("moves between the rows with j, k and the arrows, but takes arrows only from a row", () => {
    const b = started();
    expect(b.press("j")).toBe(true);
    expect(b.owner.activeElement?.id).toBe("case-head-0");
    b.press("j");
    b.press("ArrowDown", { tagName: "BUTTON", id: "case-head-1" });
    expect(b.owner.activeElement?.id).toBe("case-head-2");
    b.press("k");
    expect(b.owner.activeElement?.id).toBe("case-head-1");
    expect(b.press("ArrowUp", { tagName: "BODY" })).toBe(false);
    b.owner.activeElement = null;
    b.press("k");
    expect((b.owner.activeElement as FakeElement | null)?.id).toBe("case-head-3");
  });

  it("opens the windows with digits, the filter with /, and the list of keys with ?", () => {
    const b = started();
    b.press("4");
    expect(b.links.find((l) => l.textContent === "4:log")?.clicks).toBe(1);
    b.press("6");
    expect(b.links.find((l) => l.textContent === "6:code")?.clicks).toBe(1);
    b.press("/");
    expect(b.owner.activeElement?.id).toBe("filter-input");
    b.press("?");
    expect(b.get("keys-box").open).toBe(true);
    // Behind the list, nothing moves.
    expect(b.press("j")).toBe(false);
    b.fire("keys-close", "click");
    expect(b.get("keys-box").open).toBe(false);
    b.fire("keys", "click");
    expect(b.get("keys-box").open).toBe(true);
  });

  it("leaves keys alone while someone types, or with a modifier", () => {
    const b = started();
    for (const key of ["j", "/", "c", "1", "?"]) {
      expect(b.press(key, { tagName: "INPUT", type: "search" })).toBe(false);
      expect(b.press(key, { tagName: "BODY" }, { ctrlKey: true })).toBe(false);
    }
    expect(b.press("x")).toBe(false);
  });
});

describe("the rule chips", () => {
  it("shows the first 6 and a button for the rest", () => {
    expect(firstRules()).toBe(6);
    expect(moreRulesText(12)).toBe("+6 more");
    expect(moreRulesText(7)).toBe("+1 more");
    expect(moreRulesText(6)).toBe("");
  });

  it("shows every chip on +N more, hides the button and moves the focus to the first chip that was hidden", () => {
    const b = started();
    b.fire("rules-more", "click");
    expect(b.get("rules").attributes["data-all"]).toBe("yes");
    expect(b.get("rules-more").hidden).toBe(true);
    expect(b.owner.activeElement?.id).toBe("rule-6");
  });
});

describe("the page with nothing to decide, and the page in the file", () => {
  it("draws a quiet night without rows", () => {
    const f = { ...fixtureFacts(), skipped: [], needsPerson: [], open: [] };
    const b = browser(renderHtml(f, templateWords(f)));
    b.start();
    expect(b.title()).toBe("your turn ─ nothing needs you");
    expect(b.statusText.textContent).toBe("nothing to decide");
    expect(b.press("j")).toBe(true);
    expect(b.owner.activeElement).toBeNull();
  });

  it("puts every text in with textContent, never as markup", () => {
    const b = started();
    b.choose(0, 0);
    b.choose(1, 0);
    expect(caseHtml()).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|document\.write/);
    expect(b.text("cmd")).toBe("npm run requeue -- NC-006");
  });

  it("runs the script written into the page by itself and draws the same", () => {
    const html = caseHtml();
    const script = html.split("<script>")[1]?.split("</script>")[0] ?? "";
    const inPage = browser(html);
    runInNewContext(script, { document: inPage.document, window: inPage.window, JSON });
    const direct = started();
    expect(inPage.open()).toEqual(direct.open());
    expect(inPage.title()).toBe(direct.title());
    inPage.choose(0, 1);
    expect(inPage.text("handover-words")).toBe("Release as a breaking change: NC-100.");
  });
});
