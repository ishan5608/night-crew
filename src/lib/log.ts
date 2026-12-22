/** The run log: `run.log.jsonl` for machines and `run.log` for people (SPEC 8.1 and 8.2). */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { mask } from "./mask.js";
import { hms, localDate, minutesBetween, nowIso } from "./time.js";
import type { LogEvent, MetricsSnapshot } from "./types.js";

export type Agent = LogEvent["agent"];

export interface EventFields {
  item?: string;
  attempt?: number;
  data?: Record<string, unknown>;
}

export interface RunLogOptions {
  /** Clock, replaceable in tests. */
  now?: () => Date;
}

/** Heartbeats reach `run.log` at most this often. */
export const HEARTBEAT_HUMAN_MINUTES = 15;

const DATE_LINE = /^---- (\d{4}-\d{2}-\d{2}) ----$/;

function jsonLines(file: string): unknown[] {
  if (!existsSync(file)) return [];
  const out: unknown[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // A line cut short by a crash: skip it.
    }
  }
  return out;
}

const hasString = (v: unknown, key: string): boolean => typeof v === "object" && v !== null && typeof (v as Record<string, unknown>)[key] === "string";

export function readEvents(runDir: string): LogEvent[] {
  return jsonLines(join(runDir, "run.log.jsonl")).filter((v) => hasString(v, "ts") && hasString(v, "event")) as LogEvent[];
}

export function readMetrics(runDir: string): MetricsSnapshot[] {
  return jsonLines(join(runDir, "metrics.jsonl")).filter((v) => hasString(v, "ts")) as MetricsSnapshot[];
}

export function humanLine(ev: LogEvent): string {
  return `${hms(ev.ts)}  ${ev.agent.padEnd(10)}  ${(ev.item ?? "------").padEnd(6)}  ${ev.msg}`;
}

/** The last date line in an existing `run.log`, so a resumed run doesn't repeat it. */
function lastDateIn(file: string): string | undefined {
  if (!existsSync(file)) return undefined;
  const lines = readFileSync(file, "utf8").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = DATE_LINE.exec(lines[i] ?? "");
    if (m) return m[1];
  }
  return undefined;
}

export class RunLog {
  readonly jsonlPath: string;
  readonly humanPath: string;
  private lastDate: string | undefined;
  private lastHumanHeartbeat: string | undefined;
  private readonly now: () => Date;

  constructor(
    readonly runDir: string,
    readonly runId: string,
    readonly tz: string,
    opts: RunLogOptions = {},
  ) {
    mkdirSync(runDir, { recursive: true });
    this.jsonlPath = join(runDir, "run.log.jsonl");
    this.humanPath = join(runDir, "run.log");
    this.now = opts.now ?? (() => new Date());
    this.lastDate = lastDateIn(this.humanPath);
  }

  /** Append one masked event to both files, synchronously, and return it. */
  event(agent: Agent, event: string, msg: string, fields: EventFields = {}): LogEvent {
    const ev: LogEvent = { ts: nowIso(this.tz, this.now()), run: this.runId, agent, event, ...fields, msg };
    appendFileSync(this.jsonlPath, `${mask(JSON.stringify(ev))}\n`);
    if (this.wantsHumanLine(ev)) this.writeHuman(ev);
    return ev;
  }

  private wantsHumanLine(ev: LogEvent): boolean {
    if (ev.event !== "heartbeat") return true;
    const last = this.lastHumanHeartbeat;
    if (last !== undefined && minutesBetween(last, ev.ts) < HEARTBEAT_HUMAN_MINUTES) return false;
    this.lastHumanHeartbeat = ev.ts;
    return true;
  }

  private writeHuman(ev: LogEvent): void {
    const date = localDate(ev.ts);
    let text = "";
    if (date !== this.lastDate) {
      text += `---- ${date} ----\n`;
      this.lastDate = date;
    }
    text += `${humanLine(ev)}\n`;
    appendFileSync(this.humanPath, mask(text));
  }
}
