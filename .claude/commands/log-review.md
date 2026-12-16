---
description: Review a crew run log, group every failure by cause, and write a Tirion prompt for each cause
argument-hint: "<run-id>"
---

Review the crew run `runs/$ARGUMENTS/`.

1. Run `npm run log:check -- runs/$ARGUMENTS` and include its summary.
2. Read `run.log.jsonl`, `metrics.jsonl` and `MORNING_REPORT.md`. List every error, retry, skip, restart,
   and any gap longer than 10 minutes, with timestamps and item ids.
3. Group them by cause. For each cause give: how many items it hit, one example log line, and the likely
   root cause in the code (name the file).
4. For each cause, write one Tirion prompt in `prompts/fix-<run-id>-<short-name>.md`, with how to test the
   fix. Add each one to `docs/PROGRESS.md` as a new unchecked step under the current day.
5. Say which causes would stop a 6-hour run (fix first) and which only lower the score.

Don't edit code. Don't start a run.
