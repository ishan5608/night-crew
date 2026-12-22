/** A short night for the replay tests: a merge, a gate failure with rework, a skip, a restart and a broken last line. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LogEvent, MetricsSnapshot, WorkItem } from "../../src/lib/types.js";

export const REPLAY_RUN = "2026-12-20-2300";
export const PR = "https://github.com/o/r/pull/";

type Row = [time: string, agent: LogEvent["agent"], event: string, msg: string, rest?: Partial<LogEvent>];

/** `23:10` is on Dec 20, `00:10` on Dec 21. */
export const stamp = (time: string): string => `2026-12-${time.startsWith("23") ? 20 : 21}T${time.length === 5 ? `${time}:00` : time}+05:30`;

const ROWS: Row[] = [
  ["23:00", "crew", "run_start", "Run started."],
  ["23:01", "scout", "scout_scan", "Scan found 20 open issues.", { data: { issues: 20 } }],
  ["23:02", "planner", "plan_written", "Brief written for NC-001 (model).", { item: "NC-001", attempt: 1 }],
  ["23:03", "builder", "tirion_start", "Tirion started fixing python:S1 (attempt 1).", { item: "NC-001", attempt: 1 }],
  ["23:04", "reporter", "heartbeat", "Working on NC-001 at BRANCHED.", { item: "NC-001" }],
  ["23:05", "builder", "tirion_end", "Tirion ended: done (completed).", { item: "NC-001", data: { costUsd: 0.1 } }],
  ["23:06", "gatekeeper", "gate_warning", "Non-required checks failed.", { item: "NC-001" }],
  ["23:07", "gatekeeper", "gate_fail", "Gate failed: failed checks: SonarCloud Code Analysis; SonarQube quality gate failed on the PR: new_coverage 15.8 < 80, new_maintainability_rating 3 > 1", { item: "NC-001" }],
  ["23:07", "gatekeeper", "rework", "Sending NC-001 back to the Builder (attempt 2).", { item: "NC-001" }],
  ["23:08", "builder", "tirion_start", "Tirion started fixing python:S1 (attempt 2).", { item: "NC-001", attempt: 2 }],
  ["23:09", "builder", "tirion_end", "Tirion ended: done (completed).", { item: "NC-001", data: { costUsd: 0.2 } }],
  ["23:12", "gatekeeper", "merged", `Merged PR #7: ${PR}7`, { item: "NC-001", data: { url: `${PR}7` } }],
  ["23:20", "builder", "tirion_start", "Tirion started fixing python:S2 (attempt 1).", { item: "NC-002", attempt: 1 }],
  ["23:30", "crew", "restart_detected", "Restart detected. Last heartbeat 23:21:00"],
  ["23:31", "gatekeeper", "verifier_reject", "Verifier rejected the change: </script><b>not</b> this", { item: "NC-002" }],
  ["23:31", "gatekeeper", "gate_fail", "Gate failed: </script><b>not</b> this", { item: "NC-002" }],
  ["23:32", "gatekeeper", "skipped", "Skipped after 2 attempt(s): </script><b>not</b> this", { item: "NC-002" }],
  ["23:33", "scout", "skipped", "NC-003 skipped: already fixed on main", { item: "NC-003", data: { reason: "already fixed on main" } }],
  ["23:40", "crew", "queue_empty", "Queue empty."],
  ["23:59", "scout", "scout_scan", "Scan found 18 open issues.", { data: { issues: 18 } }],
  ["00:30", "crew", "run_end", "Run ended: queue empty for 50 min."],
  ["00:30:10", "reporter", "report_written", "Morning report written."],
];

export function logLine([time, agent, event, msg, rest]: Row): string {
  return JSON.stringify({ ts: stamp(time), run: REPLAY_RUN, agent, event, msg, ...rest });
}

function item(id: string, patch: Partial<WorkItem>): WorkItem {
  return {
    id, kind: "smell", title: `boltons/a.py:5 Title of ${id}`, sonarKeys: ["k"], file: "boltons/a.py", lines: [5, 6], priority: 1, state: "VERIFIED", attempts: 1,
    tirionSessionIds: [], costUsd: 0, omegaRunIds: [], createdAt: stamp("23:00"), updatedAt: stamp("23:00"), history: [], ...patch,
  };
}

export const ITEMS: WorkItem[] = [
  item("NC-001", { message: "Remove this <b>redundant</b> return.", prUrl: `${PR}7`, prNumber: 7 }),
  // Not http(s): the page must never link to it.
  item("NC-002", { state: "SKIPPED", skipReason: "</script><b>not</b> this", prUrl: "javascript:alert(1)", prNumber: 8 }),
  item("NC-003", { state: "SKIPPED", skipReason: "already fixed on main" }),
];

/** Write `runs/<run>` below `root` and return its path. */
export function writeNight(root: string, extra: Row[] = []): string {
  const runDir = join(root, "runs", REPLAY_RUN);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "run.log.jsonl"), `${[...ROWS, ...extra].map(logLine).join("\n")}\n{"ts":"2026-12-21T00:3`);
  const metrics: Partial<MetricsSnapshot>[] = [["23:01", 20], ["23:13", 20], ["23:59", 18]].map(([t, n]) => ({ ts: stamp(String(t)), openIssues: Number(n) }));
  writeFileSync(join(runDir, "metrics.jsonl"), `${metrics.map((m) => JSON.stringify(m)).join("\n")}\n{"ts"`);
  return runDir;
}
