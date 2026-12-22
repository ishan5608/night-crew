# Fix · `npm run report` must not write to the run's log

Small step: only `src/agents/reporter.ts` (`reportMain`, near the end of the file, and the "waited … quota" text) and its tests.

1. `npm run report -- 2026-12-21-2201` appends a `report_written` line to `runs/<id>/run.log` and `run.log.jsonl`. The official night ended at
   05:01, so the log now "ends" at 11:33: `npm run log:check` reports a gap of 6.5 hours and fails. The log is our evidence, and only
   the crew may write it. `reportMain` must leave all log files byte for byte as they are. What it would have logged goes to the
   terminal through `out` (one line per event, only the message). The crew's own report at the end of a run still logs as today.
2. The second line of a report says "waited 0 min for the Claude plan quota" when a pause was shorter than half a minute. Leave the part
   out when it rounds to 0.

Tests: `reportMain` on a finished fixture run leaves `run.log` and `run.log.jsonl` unchanged, also when the model fails and when it runs
twice; the wait text for 0, 1 and 25 minutes. Then `npm run typecheck && npm run lint && npm test`. Don't touch `runs/`, `state/` or `docs/`.
