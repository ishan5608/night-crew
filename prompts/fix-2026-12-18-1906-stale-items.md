# Fix · R1 · Stale items: Tirion is sent to code that an earlier merge already changed

Read `AGENTS.md` and `docs/SPEC.md` sections 5 and 6 first.

## What happened (run 2026-12-18-1906)
4 of 30 items (NC-039, NC-019, NC-033, and NC-022 on its rework) ended "Tirion finished without changing any file",
twice each (8 wasted Tirion calls). NC-039 started 15 s after NC-037 merged a refactor of the same file
(`boltons/funcutils.py`). The item's line 626 and "complexity 20" came from the earlier scan. Tirion said:
"`_remove_injected_args` is already small … the 20 in the brief looks like it came from an older revision."
NC-019 (after NC-017, dictutils.py) and NC-033 (after NC-032, fileutils.py) follow the same pattern.

## Change
1. `src/agents/scout.ts` / `src/lib/sonar.ts`: add `refreshIssue(sonarKey)` (api/issues/search?issues=<key>),
   returning its current status, line and message.
2. Before planning an item (`src/agents/planner.ts` or `src/crew.ts`), if any MERGED item this run touched the same
   file after the item was scanned: wait until SonarQube has analysed main at or after that merge commit (poll
   `api/project_analyses/search` or the issue's `updateDate`, max `gateWaitMinutes`), then `refreshIssue`.
   If it's closed, mark the item `skipped` with reason `already fixed on main` (no Tirion call).
   If it's open, update its line and message from SonarQube before the Planner writes the brief.
   While waiting, the crew works on another item in a different file and comes back to this one later.
3. `src/agents/builder.ts`: when Tirion ends `completed` with no changed files, don't retry right away. Refresh the
   issue as in 2. Retry only if it is still open at a different line or message; otherwise skip as `stale`.
   Log the first 300 chars of Tirion's `final_text` in the `retry`/`skipped` event's data.

## Tests
Fake SonarQube and git. Cover: item in a file merged earlier this run → waits, refreshes, line updated in the brief;
issue closed → skipped with no Tirion call; Tirion no-change + issue closed → skipped `stale` after 1 call.
