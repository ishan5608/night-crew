/** A site for the shell tests: the replay night of `replay.ts` with its `REPLAY.html`, and a plug run with a restart. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeReplay } from "../../src/lib/replay.js";
import type { LogEvent } from "../../src/lib/types.js";
import { ITEMS, REPLAY_RUN, writeNight } from "./replay.js";

export const PLUG_RUN = "2026-12-23-0032";

type Row = [time: string, agent: LogEvent["agent"], event: string, msg: string, item?: string];

export const PLUG_ROWS: Row[] = [
  ["00:32:20", "crew", "heartbeat", "Left over from an older run."],
  ["00:32:23", "crew", "run_start", "Run 2026-12-23-0032 started."],
  ...Array.from({ length: 11 }, (_, i): Row => [`00:32:${30 + i}`, "scout", "item_added", `NC-${100 + i} queued.`, `NC-${100 + i}`]),
  ["00:33:22", "gatekeeper", "pr_opened", "Opened PR #147: <b>https://github.com/o/r/pull/147</b>", "NC-176"],
  ["00:34:29", "crew", "restart_detected", "Restart detected. Last heartbeat 00:33:34"],
  ["00:34:31", "crew", "resume", "Resuming NC-176 at PR_OPEN: continuing (attempt 1).", "NC-176"],
  ["00:34:37", "gatekeeper", "gate_fail", "Gate failed: SonarQube quality gate failed on the PR", "NC-176"],
  ["00:34:38", "builder", "tirion_start", "Tirion started fixing python:S1 (attempt 2).", "NC-176"],
  ["00:35:20", "builder", "tirion_end", "Tirion ended: done (completed).", "NC-176"],
  ["00:36:36", "gatekeeper", "gate_fail", "Gate failed: SonarQube quality gate failed on the PR", "NC-176"],
  ["00:36:40", "gatekeeper", "skipped", "Skipped after 2 attempt(s).", "NC-176"],
  ["00:36:45", "builder", "tirion_start", "Tirion started fixing python:S2 (attempt 1).", "NC-182"],
];

export function plugLine([time, agent, event, msg, item]: Row): string {
  return JSON.stringify({ ts: `2026-12-23T${time}+05:30`, run: PLUG_RUN, agent, event, msg, ...(item === undefined ? {} : { item }) });
}

export function writePlug(root: string, rows: Row[] = PLUG_ROWS, id = PLUG_RUN): string {
  const dir = join(root, "runs", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "run.log.jsonl"), `${rows.map(plugLine).join("\n")}\n`);
  return dir;
}

/** `runs/<night>` with its replay and metrics, and `runs/<plug>`. */
export function writeSite(root: string): { runDir: string; plugDir: string } {
  const runDir = writeNight(root);
  writeReplay(runDir, { items: ITEMS, timezone: "Asia/Kolkata", env: {} });
  writeFileSync(join(runDir, "metrics.jsonl"), `\n${JSON.stringify({ ts: "2026-12-21T00:30:00+05:30", openIssues: 18, qualityGate: "OK" })}\n`, { flag: "a" });
  return { runDir, plugDir: writePlug(root) };
}

export { REPLAY_RUN };
