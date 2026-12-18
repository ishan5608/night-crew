/**
 * The log checker (SPEC 8.4, `npm run log:check -- runs/<run-id>`): span, gaps, counts and double merges of a run's
 * `run.log.jsonl`. The logic lives here; `scripts/log-check.mjs` only wires argv, files and the exit code.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseLog } from "./plugtest.js";
import type { LogEvent } from "./types.js";

export const DEFAULT_MIN_HOURS = 6;
export const DEFAULT_MAX_GAP_MINUTES = 10;

export class LogCheckFlagError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LogCheckFlagError";
  }
}

export interface LogCheckFlags {
  runDir: string;
  minHours: number;
  /** Undefined: take `maxGapMinutes` from the config. */
  maxGapMinutes?: number;
}

function positive(flag: string, value: string | undefined): number {
  const n = Number(value);
  if (value === undefined || !Number.isFinite(n) || n <= 0) throw new LogCheckFlagError(`${flag} needs a positive number`);
  return n;
}

/** `<runDir> [--min-hours <h>] [--max-gap <m>]`. */
export function parseLogCheckFlags(argv: readonly string[]): LogCheckFlags {
  let runDir: string | undefined;
  let minHours = DEFAULT_MIN_HOURS;
  let maxGapMinutes: number | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--min-hours") minHours = positive(arg, argv[++i]);
    else if (arg === "--max-gap") maxGapMinutes = positive(arg, argv[++i]);
    else if (arg.startsWith("--")) throw new LogCheckFlagError(`unknown flag ${arg}`);
    else if (runDir === undefined) runDir = arg;
    else throw new LogCheckFlagError(`one run folder only (got ${runDir} and ${arg})`);
  }
  if (runDir === undefined) throw new LogCheckFlagError("usage: log:check <runDir> [--min-hours <h>] [--max-gap <m>]");
  return { runDir, minHours, ...(maxGapMinutes === undefined ? {} : { maxGapMinutes }) };
}

export interface Gap {
  from: string;
  to: string;
  minutes: number;
}

export interface LogCounts {
  merged: number;
  skipped: number;
  needsPerson: number;
  /** `retry` (Builder back to PLANNED), `gate_fail` (rework or skip) and the Builder's own `skipped` at the limit. */
  failedAttempts: number;
  restarts: number;
}

export interface LogReport {
  events: number;
  first?: string;
  last?: string;
  hours: number;
  longestGap?: Gap;
  /** Every gap over `maxGapMinutes`. */
  longGaps: Gap[];
  counts: LogCounts;
  /** item id → number of `merged` events, for items merged more than once. */
  doubleMerges: Record<string, number>;
  /** Why the check fails; empty when it passes. */
  problems: string[];
}

const MINUTE_MS = 60_000;

function gapsOf(events: readonly LogEvent[]): Gap[] {
  const gaps: Gap[] = [];
  for (let i = 1; i < events.length; i++) {
    const from = events[i - 1]?.ts ?? "";
    const to = events[i]?.ts ?? "";
    gaps.push({ from, to, minutes: (Date.parse(to) - Date.parse(from)) / MINUTE_MS });
  }
  return gaps;
}

function countsOf(events: readonly LogEvent[]): LogCounts {
  const n = (pred: (e: LogEvent) => boolean): number => events.filter(pred).length;
  return {
    merged: n((e) => e.event === "merged"),
    skipped: n((e) => e.event === "skipped"),
    needsPerson: n((e) => e.event === "needs_person"),
    failedAttempts: n((e) => e.event === "retry" || e.event === "gate_fail" || (e.event === "skipped" && e.agent === "builder")),
    restarts: n((e) => e.event === "restart_detected"),
  };
}

function doubleMergesOf(events: readonly LogEvent[]): Record<string, number> {
  const per = new Map<string, number>();
  for (const e of events) if (e.event === "merged" && e.item !== undefined) per.set(e.item, (per.get(e.item) ?? 0) + 1);
  return Object.fromEntries([...per].filter(([, n]) => n > 1));
}

/** Check parsed events (in file order; lines without a valid `ts` are ignored). */
export function checkLog(all: readonly LogEvent[], opts: { minHours: number; maxGapMinutes: number }): LogReport {
  const events = all.filter((e) => typeof e.ts === "string" && Number.isFinite(Date.parse(e.ts)));
  const first = events[0]?.ts;
  const last = events.at(-1)?.ts;
  const hours = first !== undefined && last !== undefined ? (Date.parse(last) - Date.parse(first)) / 3_600_000 : 0;
  const gaps = gapsOf(events);
  const longestGap = gaps.reduce<Gap | undefined>((best, g) => (best === undefined || g.minutes > best.minutes ? g : best), undefined);
  const longGaps = gaps.filter((g) => g.minutes > opts.maxGapMinutes);
  const doubleMerges = doubleMergesOf(events);
  const problems: string[] = [];
  if (events.length === 0) problems.push("no events");
  if (hours < opts.minHours) problems.push(`ran ${hours.toFixed(2)} h, less than ${opts.minHours} h`);
  if (longGaps.length > 0) problems.push(`${longGaps.length} gap(s) over ${opts.maxGapMinutes} min`);
  const doubled = Object.keys(doubleMerges);
  if (doubled.length > 0) problems.push(`merged more than once: ${doubled.join(", ")}`);
  return {
    events: events.length,
    ...(first === undefined ? {} : { first }),
    ...(last === undefined ? {} : { last }),
    hours,
    ...(longestGap === undefined ? {} : { longestGap }),
    longGaps,
    counts: countsOf(events),
    doubleMerges,
    problems,
  };
}

function gapText(g: Gap): string {
  return `${g.minutes.toFixed(1)} min (${g.from} → ${g.to})`;
}

/** The report as lines for the terminal. */
export function formatLogReport(r: LogReport, maxGapMinutes: number): string[] {
  const c = r.counts;
  const out = [
    `Events:       ${r.events}`,
    `First:        ${r.first ?? "-"}`,
    `Last:         ${r.last ?? "-"}`,
    `Total hours:  ${r.hours.toFixed(2)}`,
    `Longest gap:  ${r.longestGap ? gapText(r.longestGap) : "-"}`,
    `Gaps over ${maxGapMinutes} min: ${r.longGaps.length === 0 ? "none" : ""}`,
    ...r.longGaps.map((g) => `  ${gapText(g)}`),
    `Merged ${c.merged} · skipped ${c.skipped} · needs a person ${c.needsPerson} · failed attempts ${c.failedAttempts} · restarts ${c.restarts}`,
  ];
  const doubled = Object.entries(r.doubleMerges);
  out.push(`Merged more than once: ${doubled.length === 0 ? "none" : doubled.map(([id, n]) => `${id} (${n}×)`).join(", ")}`);
  out.push(r.problems.length === 0 ? "PASS" : `FAIL: ${r.problems.join("; ")}`);
  return out;
}

/** `maxGapMinutes` from a config file, or the default when the file is missing or unreadable. */
export function maxGapFromConfig(file: string): number {
  if (!existsSync(file)) return DEFAULT_MAX_GAP_MINUTES;
  try {
    const value = (JSON.parse(readFileSync(file, "utf8")) as { maxGapMinutes?: unknown }).maxGapMinutes;
    return typeof value === "number" && value > 0 ? value : DEFAULT_MAX_GAP_MINUTES;
  } catch {
    return DEFAULT_MAX_GAP_MINUTES;
  }
}

/** Read `<runDir>/run.log.jsonl`, print the report, and return the exit code (1 on any problem). */
export function runLogCheck(flags: LogCheckFlags, configFile: string, out: (line: string) => void): number {
  const file = join(flags.runDir, "run.log.jsonl");
  if (!existsSync(file)) {
    out(`log:check: no ${file}`);
    return 1;
  }
  const maxGapMinutes = flags.maxGapMinutes ?? maxGapFromConfig(configFile);
  const report = checkLog(parseLog(readFileSync(file, "utf8")), { minHours: flags.minHours, maxGapMinutes });
  for (const line of formatLogReport(report, maxGapMinutes)) out(line);
  return report.problems.length === 0 ? 0 : 1;
}
