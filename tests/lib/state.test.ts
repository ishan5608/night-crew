import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ALLOWED_TRANSITIONS,
  CrewStateStore,
  InvalidTransitionError,
  ItemStore,
  UnknownItemError,
  attemptNumber,
  isAllowedTransition,
  personHasDecided,
  readJson,
  writeJsonAtomic,
} from "../../src/lib/state.js";
import type { CrewState, ItemState, WorkItem } from "../../src/lib/types.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nc-state-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function item(id: string, state: ItemState = "QUEUED", extra: Partial<WorkItem> = {}): WorkItem {
  return {
    id,
    kind: "smell",
    title: `fix ${id}`,
    sonarKeys: [`key-${id}`],
    file: "pkg/a.py",
    priority: 1,
    state,
    attempts: 0,
    tirionSessionIds: [],
    costUsd: 0,
    omegaRunIds: [],
    createdAt: "2026-12-21T01:00:00+05:30",
    updatedAt: "2026-12-21T01:00:00+05:30",
    history: [],
    ...extra,
  };
}

const ALL_STATES = Object.keys(ALLOWED_TRANSITIONS) as ItemState[];

describe("writeJsonAtomic / readJson", () => {
  it("writes, reads back and leaves no temp file", () => {
    const file = join(dir, "sub", "x.json");
    writeJsonAtomic(file, { a: 1 });
    writeJsonAtomic(file, { a: 2 });
    expect(readJson(file, null)).toEqual({ a: 2 });
    expect(readdirSync(join(dir, "sub"))).toEqual(["x.json"]);
  });

  it("ignores a stray temp file next to the real one", () => {
    const file = join(dir, "x.json");
    writeJsonAtomic(file, { good: true });
    writeFileSync(`${file}.tmp-99999`, '{"good": fal'); // half-written leftover
    expect(readJson(file, null)).toEqual({ good: true });
  });

  it("returns the fallback for a missing file and throws on other errors", () => {
    expect(readJson(join(dir, "none.json"), { x: 1 })).toEqual({ x: 1 });
    expect(() => readJson(dir, null)).toThrow();
  });

  it("never leaves a half-written target: the old content survives a failed rename", () => {
    const file = join(dir, "x.json");
    writeJsonAtomic(file, { v: 1 });
    // A directory at the temp path makes the write fail before anything touches the target.
    mkdirSync(`${file}.tmp-${process.pid}`);
    expect(() => writeJsonAtomic(file, { v: 2 })).toThrow();
    expect(readFileSync(file, "utf8")).toBe('{\n  "v": 1\n}\n');
  });

  it("removes the temp file when the rename fails", () => {
    const target = join(dir, "target");
    writeJsonAtomic(join(target, "inner.json"), {}); // target is a non-empty directory
    expect(() => writeJsonAtomic(target, { v: 1 })).toThrow();
    expect(readdirSync(dir)).toEqual(["target"]);
  });
});

describe("transitions", () => {
  const allowed: [ItemState, ItemState][] = ALL_STATES.flatMap((from) =>
    ALLOWED_TRANSITIONS[from].map((to): [ItemState, ItemState] => [from, to]),
  );

  it.each(allowed)("allows %s → %s", (from, to) => {
    const store = new ItemStore(join(dir, "items.json"), "Asia/Kolkata");
    store.upsert(item("NC-001", from));
    const moved = store.transition("NC-001", to, "why");
    expect(moved.state).toBe(to);
    expect(moved.history.at(-1)).toMatchObject({ from, to, note: "why" });
    expect(moved.history.at(-1)?.ts).toMatch(/\+05:30$/);
    expect(new ItemStore(store.path).load().get("NC-001")?.state).toBe(to);
  });

  it("covers every arrow of SPEC section 6", () => {
    const expected: [ItemState, ItemState][] = [
      ["QUEUED", "PLANNED"], ["QUEUED", "SKIPPED"],
      ["PLANNED", "BRANCHED"], ["BRANCHED", "FIXED"], ["BRANCHED", "NEEDS_PERSON"],
      ["FIXED", "TESTED"], ["TESTED", "PR_OPEN"], ["PR_OPEN", "GATE_PASSED"], ["PR_OPEN", "MERGED"],
      ["PR_OPEN", "REWORK"], ["PR_OPEN", "SKIPPED"], ["PR_OPEN", "NEEDS_PERSON"], ["REWORK", "FIXED"], ["REWORK", "SKIPPED"],
      ["GATE_PASSED", "MERGED"], ["GATE_PASSED", "REWORK"], ["GATE_PASSED", "SKIPPED"], ["MERGED", "VERIFIED"],
      // attempt rules: back to PLANNED, or SKIPPED at the cap
      ["BRANCHED", "PLANNED"], ["FIXED", "PLANNED"], ["TESTED", "PLANNED"], ["TESTED", "SKIPPED"],
    ];
    for (const [from, to] of expected) expect(isAllowedTransition(from, to), `${from}→${to}`).toBe(true);
  });

  it.each([
    ["QUEUED", "MERGED"],
    ["QUEUED", "BRANCHED"],
    ["FIXED", "PR_OPEN"],
    ["MERGED", "QUEUED"],
    ["MERGED", "SKIPPED"],
    ["VERIFIED", "MERGED"],
    ["SKIPPED", "QUEUED"],
    ["NEEDS_PERSON", "PLANNED"],
    ["REWORK", "PR_OPEN"],
    ["GATE_PASSED", "NEEDS_PERSON"],
  ] as [ItemState, ItemState][])("refuses %s → %s", (from, to) => {
    const store = new ItemStore(join(dir, "items.json"));
    store.upsert(item("NC-001", from));
    expect(() => store.transition("NC-001", to)).toThrow(InvalidTransitionError);
    expect(store.get("NC-001")?.state).toBe(from);
    expect(store.get("NC-001")?.history).toEqual([]);
  });

  it("reconcile allows forward jumps and prefixes the note", () => {
    const store = new ItemStore(join(dir, "items.json"));
    store.upsert(item("NC-001", "PLANNED"));
    store.upsert(item("NC-002", "QUEUED"));
    store.upsert(item("NC-003", "REWORK"));
    expect(store.transition("NC-001", "MERGED", "PR #7 merged", { reconcile: true }).history.at(-1)?.note).toBe(
      "reconciled: PR #7 merged",
    );
    expect(store.transition("NC-002", "PR_OPEN", undefined, { reconcile: true }).history.at(-1)?.note).toBe(
      "reconciled:",
    );
    expect(store.transition("NC-003", "MERGED", "x", { reconcile: true }).state).toBe("MERGED");
  });

  it("reconcile never moves backwards, out of MERGED (except to VERIFIED) or out of a final state", () => {
    for (const to of ALL_STATES) {
      expect(isAllowedTransition("MERGED", to, true), `MERGED→${to}`).toBe(to === "VERIFIED");
      expect(isAllowedTransition("VERIFIED", to, true)).toBe(false);
      expect(isAllowedTransition("SKIPPED", to, true)).toBe(false);
      expect(isAllowedTransition("NEEDS_PERSON", to, true)).toBe(false);
    }
    expect(isAllowedTransition("TESTED", "BRANCHED", true)).toBe(false);
    expect(isAllowedTransition("GATE_PASSED", "PR_OPEN", true)).toBe(false);

    const store = new ItemStore(join(dir, "items.json"));
    store.upsert(item("NC-001", "MERGED"));
    expect(() => store.transition("NC-001", "SKIPPED", "closed", { reconcile: true })).toThrow(InvalidTransitionError);
    expect(store.transition("NC-001", "VERIFIED", "gone", { reconcile: true }).state).toBe("VERIFIED");
  });

  it("throws for an unknown item", () => {
    const store = new ItemStore(join(dir, "items.json"));
    expect(() => store.transition("NC-404", "PLANNED")).toThrow(UnknownItemError);
  });

  it("omits the note when none is given", () => {
    const store = new ItemStore(join(dir, "items.json"));
    store.upsert(item("NC-001"));
    expect(store.transition("NC-001", "PLANNED").history[0]).not.toHaveProperty("note");
  });
});

describe("attempts", () => {
  it.each([
    ["under way", { attempts: 1 }, false, 2],
    ["handed over", { attempts: 2, personDecides: true }, true, 2],
    ["requeued with a leftover flag", { attempts: 0, personDecides: true }, false, 1],
    ["used up, no hand-over", { attempts: 2 }, false, 3],
  ])("numbers the attempt: %s", (_name, extra, decided, n) => {
    const it = item("NC-001", "PR_OPEN", extra);
    expect(personHasDecided(it, 2)).toBe(decided);
    expect(attemptNumber(it, 2)).toBe(n);
  });
});

describe("ItemStore", () => {
  it("loads an empty store when the file is missing", () => {
    expect(new ItemStore(join(dir, "items.json")).load().list()).toEqual([]);
  });

  it("upserts, lists with filters and persists as { items }", () => {
    const path = join(dir, "items.json");
    const store = new ItemStore(path, "Asia/Kolkata");
    store.upsert(item("NC-001", "QUEUED"));
    store.upsert(item("NC-002", "MERGED", { kind: "bug" }));
    store.upsert(item("NC-003", "SKIPPED", { kind: "bug" }));
    const updated = store.upsert(item("NC-001", "QUEUED", { title: "renamed" }));
    expect(updated.updatedAt).toMatch(/\+05:30$/);

    const reloaded = new ItemStore(path).load();
    expect(reloaded.list().map((i) => i.id)).toEqual(["NC-001", "NC-002", "NC-003"]);
    expect(reloaded.get("NC-001")?.title).toBe("renamed");
    expect(reloaded.get("NC-999")).toBeUndefined();
    expect(reloaded.list({ state: "MERGED" }).map((i) => i.id)).toEqual(["NC-002"]);
    expect(reloaded.list({ state: ["MERGED", "SKIPPED"], kind: "bug" })).toHaveLength(2);
    expect(reloaded.list({ kind: ["smell"] }).map((i) => i.id)).toEqual(["NC-001"]);
    expect(reloaded.list((i) => i.id.endsWith("3")).map((i) => i.id)).toEqual(["NC-003"]);
    expect(Object.keys(JSON.parse(readFileSync(path, "utf8")) as object)).toEqual(["items"]);
  });
});

describe("CrewStateStore", () => {
  const state: CrewState = {
    runId: "2026-12-21-0100",
    startedAt: "2026-12-21T01:00:00+05:30",
    restarts: 0,
    budgetSpentUsd: 0,
    consecutiveFailures: 0,
    nextItemNumber: 1,
  };

  it("saves, loads and updates", () => {
    const store = new CrewStateStore(join(dir, "crew.json"));
    expect(store.load()).toBeUndefined();
    expect(() => store.update({ restarts: 1 })).toThrow("no crew state");
    store.save(state);
    expect(store.update({ restarts: 1, currentItemId: "NC-001" })).toMatchObject({ restarts: 1, currentItemId: "NC-001" });
    expect(new CrewStateStore(store.path).load()).toEqual({ ...state, restarts: 1, currentItemId: "NC-001" });
  });
});
