/** What the morning report and the replay must read the same way from a run's log. */
import { mergedAtOf } from "../agents/scout.js";
import type { LogEvent, WorkItem } from "./types.js";

/** The crew was down: killed or crashed, then started again with the same run. */
export interface Outage {
  /** The last sign of life before it. */
  stoppedAt: string;
  /** The first event of the start that followed. */
  backAt: string;
  /** When the work went on; absent when the crew died again before that and nobody restarted it. */
  resumedAt?: string;
}

/** What a start logs before it resumes the work. In a run whose first preflight has passed, only a restart writes these. */
const STARTING: ReadonlySet<string> = new Set(["killed_leftover_child", "preflight_note", "preflight_ok", "preflight_fail"]);

const isStarting = (e: LogEvent): boolean => STARTING.has(e.event) || (e.agent === "crew" && e.event === "skipped");

/**
 * One outage per `resume` of a restart. `restart_detected` alone isn't enough: a crash releases the lock, so the next
 * start doesn't log it, and after a kill in the middle of a line it is glued to that line and lost. It still counts when
 * no `resume` followed. A resume after an error in the same process (`restart: false`) is no restart, and neither is a
 * `restart_detected` right after `run_start`: older logs have it when a new run cleared the lock of another, dead run.
 */
export function outagesOf(events: readonly LogEvent[]): Outage[] {
  const out: Outage[] = [];
  let started = false;
  let detected = false;
  let first = -1;
  const close = (resumedAt?: string): void => {
    const backAt = events[first]?.ts ?? "";
    out.push({ stoppedAt: events[first - 1]?.ts ?? backAt, backAt, ...(resumedAt === undefined ? {} : { resumedAt }) });
    first = -1;
    detected = false;
  };
  events.forEach((e, i) => {
    detected ||= e.event === "restart_detected" && events[i - 1]?.event !== "run_start";
    // Logs from before the `restart` field have only the event before it to tell.
    const resumes = e.event === "resume" && (e.data?.restart === true || (detected && e.data?.restart === undefined));
    if (first === -1 && (resumes || detected || (started && isStarting(e)))) first = i;
    started ||= e.event === "preflight_ok";
    if (resumes) close(e.ts);
  });
  if (detected) close();
  return out;
}

/** A person merged the item's PR before the run began, and the crew only found out: not this run's work. */
export function mergedBefore(item: WorkItem | undefined, start: string): boolean {
  const mergedAt = item === undefined ? undefined : mergedAtOf(item);
  return mergedAt !== undefined && Date.parse(mergedAt) < Date.parse(start);
}
