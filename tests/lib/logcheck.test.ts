import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkLog,
  DEFAULT_MAX_GAP_MINUTES,
  formatLogReport,
  LogCheckFlagError,
  maxGapFromConfig,
  parseLogCheckFlags,
  runLogCheck,
} from "../../src/lib/logcheck.js";
import type { LogEvent } from "../../src/lib/types.js";

const START = Date.parse("2026-12-20T22:00:00+05:30");
const MIN = 60_000;

/** An ISO timestamp with the +05:30 offset, `minutes` after 22:00. */
function at(minutes: number): string {
  const d = new Date(START + minutes * MIN + 5.5 * 60 * MIN);
  return `${d.toISOString().slice(0, 19)}+05:30`;
}

function ev(minutes: number, event = "heartbeat", extra: Partial<LogEvent> = {}): LogEvent {
  return { ts: at(minutes), run: "r", agent: "crew", event, msg: "", ...extra };
}

/** A heartbeat every `step` minutes for `hours`, plus the given extra events. */
function night(hours: number, extra: LogEvent[] = [], step = 1): LogEvent[] {
  const out: LogEvent[] = [];
  for (let m = 0; m <= hours * 60; m += step) out.push(ev(m));
  return [...out, ...extra].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}

const OPTS = { minHours: 6, maxGapMinutes: 10 };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nc-logcheck-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeRun(events: LogEvent[], tail = ""): string {
  const runDir = join(dir, "runs", "r");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "run.log.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n" + tail);
  return runDir;
}

describe("checkLog", () => {
  it("passes a clean 7-hour log and counts its events", () => {
    const extra = [
      ev(10, "merged", { item: "NC-001" }),
      ev(20, "merged", { item: "NC-002" }),
      ev(30, "skipped", { item: "NC-003", agent: "builder" }),
      ev(31, "skipped", { item: "NC-004", agent: "scout" }),
      ev(40, "needs_person", { item: "NC-005" }),
      ev(50, "retry", { item: "NC-006" }),
      ev(60, "gate_fail", { item: "NC-007" }),
      ev(70, "restart_detected"),
    ];
    const r = checkLog(night(7, extra), OPTS);
    expect(r.problems).toEqual([]);
    expect(r.hours).toBe(7);
    expect(r.first).toBe("2026-12-20T22:00:00+05:30");
    expect(r.last).toBe("2026-12-21T05:00:00+05:30");
    expect(r.counts).toEqual({ merged: 2, skipped: 2, needsPerson: 1, failedAttempts: 3, restarts: 1 });
    expect(r.longestGap?.minutes).toBe(1);
    expect(formatLogReport(r, 10).at(-1)).toBe("PASS");
  });

  it("fails a 5-hour log", () => {
    const r = checkLog(night(5), OPTS);
    expect(r.problems).toEqual(["ran 5.00 h, less than 6 h"]);
    expect(checkLog(night(5), { ...OPTS, minHours: 4 }).problems).toEqual([]);
  });

  it("fails a 15-minute gap and lists it", () => {
    const events = night(7).filter((e) => {
      const m = (Date.parse(e.ts) - START) / MIN;
      return m <= 100 || m >= 115;
    });
    const r = checkLog(events, OPTS);
    expect(r.longGaps).toEqual([{ from: at(100), to: at(115), minutes: 15 }]);
    expect(r.longestGap).toEqual({ from: at(100), to: at(115), minutes: 15 });
    expect(r.problems).toEqual(["1 gap(s) over 10 min"]);
    expect(formatLogReport(r, 10)).toContain(`  15.0 min (${at(100)} → ${at(115)})`);
  });

  it("fails a double merge", () => {
    const r = checkLog(night(7, [ev(10, "merged", { item: "NC-001" }), ev(200, "merged", { item: "NC-001" })]), OPTS);
    expect(r.doubleMerges).toEqual({ "NC-001": 2 });
    expect(r.problems).toEqual(["merged more than once: NC-001"]);
    expect(formatLogReport(r, 10)).toContain("Merged more than once: NC-001 (2×)");
  });

  it("fails an empty log and ignores lines without a valid ts", () => {
    const r = checkLog([{ ...ev(0), ts: "nope" }], OPTS);
    expect(r.events).toBe(0);
    expect(r.problems).toContain("no events");
    expect(formatLogReport(r, 10)).toContain("Longest gap:  -");
  });
});

describe("log:check wiring", () => {
  it("parses flags", () => {
    expect(parseLogCheckFlags(["runs/x"])).toEqual({ runDir: "runs/x", minHours: 6 });
    expect(parseLogCheckFlags(["--min-hours", "0.5", "runs/x", "--max-gap", "15"])).toEqual({ runDir: "runs/x", minHours: 0.5, maxGapMinutes: 15 });
    expect(() => parseLogCheckFlags([])).toThrow(LogCheckFlagError);
    expect(() => parseLogCheckFlags(["a", "b"])).toThrow("one run folder only");
    expect(() => parseLogCheckFlags(["a", "--min-hours", "0"])).toThrow("positive number");
    expect(() => parseLogCheckFlags(["a", "--x"])).toThrow("unknown flag");
  });

  it("reads maxGapMinutes from the config, with a default", () => {
    const file = join(dir, "c.json");
    expect(maxGapFromConfig(file)).toBe(DEFAULT_MAX_GAP_MINUTES);
    writeFileSync(file, JSON.stringify({ maxGapMinutes: 20 }));
    expect(maxGapFromConfig(file)).toBe(20);
    writeFileSync(file, "{bad");
    expect(maxGapFromConfig(file)).toBe(DEFAULT_MAX_GAP_MINUTES);
    writeFileSync(file, JSON.stringify({ maxGapMinutes: "x" }));
    expect(maxGapFromConfig(file)).toBe(DEFAULT_MAX_GAP_MINUTES);
  });

  it("returns 0 for a clean run file and 1 for a failing one, skipping a cut last line", () => {
    const lines: string[] = [];
    const runDir = writeRun(night(7, [], 5), '{"ts":"2026-12-21T05:0');
    expect(runLogCheck({ runDir, minHours: 6 }, join(dir, "none.json"), (l) => lines.push(l))).toBe(0);
    expect(lines).toContain("Total hours:  7.00");
    expect(lines.at(-1)).toBe("PASS");

    const config = join(dir, "c.json");
    writeFileSync(config, JSON.stringify({ maxGapMinutes: 4 }));
    const out: string[] = [];
    expect(runLogCheck({ runDir, minHours: 6 }, config, (l) => out.push(l))).toBe(1);
    expect(out.at(-1)).toMatch(/^FAIL: \d+ gap\(s\) over 4 min$/);
    expect(runLogCheck({ runDir, minHours: 6, maxGapMinutes: 5 }, config, () => undefined)).toBe(0);
  });

  it("returns 1 when the run has no log", () => {
    const out: string[] = [];
    expect(runLogCheck({ runDir: join(dir, "missing"), minHours: 6 }, "", (l) => out.push(l))).toBe(1);
    expect(out[0]).toMatch(/^log:check: no .*run\.log\.jsonl$/);
  });
});
