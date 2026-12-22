import { describe, expect, it } from "vitest";
import { mergedBefore, outagesOf } from "../../src/lib/night.js";
import type { LogEvent, WorkItem } from "../../src/lib/types.js";

const ts = (minute: number): string => `2026-12-21T01:${String(minute).padStart(2, "0")}:00+05:30`;
/** One event per minute, from 01:00 on. */
const log = (...events: (string | Partial<LogEvent>)[]): LogEvent[] =>
  events.map((e, i) => ({ ts: ts(i), run: "r", agent: "crew", event: "", msg: "m", ...(typeof e === "string" ? { event: e } : e) }));
const resume = (restart?: boolean): Partial<LogEvent> => ({ event: "resume", ...(restart === undefined ? {} : { data: { restart } }) });

describe("outagesOf", () => {
  it("finds none in a run that was never stopped, also after an error in the same process", () => {
    expect(outagesOf([])).toEqual([]);
    expect(outagesOf(log("run_start", "preflight_note", "preflight_ok", "merged", resume(false), "run_end"))).toEqual([]);
  });

  it("counts a detected restart once, from the last sign of life to the resume", () => {
    const events = log("run_start", "preflight_ok", "merged", "restart_detected", "killed_leftover_child", "preflight_ok", resume(true), "run_end");
    expect(outagesOf(events)).toEqual([{ stoppedAt: ts(2), backAt: ts(3), resumedAt: ts(6) }]);
  });

  it("counts one without restart_detected, from the first event of the new start", () => {
    const events = log("run_start", "preflight_ok", "merged", "preflight_ok", resume(true));
    expect(outagesOf(events)).toEqual([{ stoppedAt: ts(2), backAt: ts(3), resumedAt: ts(4) }]);
  });

  it("reads a log from before the restart field", () => {
    expect(outagesOf(log("preflight_ok", "restart_detected", resume()))).toHaveLength(1);
    expect(outagesOf(log("preflight_ok", "merged", resume()))).toEqual([]);
  });

  it("doesn't count another run's lock, which older logs call a restart right after run_start", () => {
    const events = log("run_start", "restart_detected", "preflight_note", "preflight_ok", "merged", "restart_detected", "preflight_ok", resume(true));
    expect(outagesOf(events)).toEqual([{ stoppedAt: ts(4), backAt: ts(5), resumedAt: ts(7) }]);
  });

  it("counts several, and a last one that never resumed", () => {
    const events = log("preflight_ok", "merged", "restart_detected", resume(true), "merged", "preflight_ok", resume(true), "merged", "restart_detected");
    expect(outagesOf(events)).toEqual([
      { stoppedAt: ts(1), backAt: ts(2), resumedAt: ts(3) },
      { stoppedAt: ts(4), backAt: ts(5), resumedAt: ts(6) },
      { stoppedAt: ts(7), backAt: ts(8) },
    ]);
  });
});

describe("mergedBefore", () => {
  const item = (patch: Partial<WorkItem>): WorkItem => ({
    id: "NC-001", kind: "smell", title: "t", sonarKeys: [], file: "a.py", priority: 1, state: "MERGED", attempts: 0,
    tirionSessionIds: [], costUsd: 0, omegaRunIds: [], createdAt: ts(0), updatedAt: ts(0), history: [], ...patch,
  });

  it("is true only for a merge with a time before the start", () => {
    expect(mergedBefore(item({ mergedAt: ts(1) }), ts(2))).toBe(true);
    expect(mergedBefore(item({ mergedAt: ts(3) }), ts(2))).toBe(false);
    expect(mergedBefore(item({}), ts(2))).toBe(false);
    expect(mergedBefore(item({ state: "QUEUED", mergedAt: ts(1) }), ts(2))).toBe(false);
    expect(mergedBefore(undefined, ts(2))).toBe(false);
  });
});
