# Fix · official run · Grouped items merge with part of their findings still open

Read `AGENTS.md` and `docs/SPEC.md` sections 4, 5.1, 5.2 and 6 first.

## What happened (run 2026-12-21-2201)
The Scout groups up to 3 findings of one rule and file into an item, but the item keeps only the first message and a
min–max line range. The Planner then wrote a `do` for one of them. NC-055 covers lines 379, 413 and 1585; its brief named
only `reseed`, and Tirion said in its notes that the others were left. 11 of the 44 merged items left 18 findings open:
NC-004, 013, 014, 055, 060, 074, 081, 086, 123, 131, 154. Their keys belong to a MERGED item, so `issueDrafts` treats
them as known and never queues them again. The crew then reported "queue empty" while merged items
still owned 26 open findings (19 items, 8 of them from earlier runs).

## Change
1. Store every finding on the item (key, line, message). The template brief and `plannerInput` list each one, and
   `PLANNER_INSTRUCTIONS` says `do` must cover all of them. `refreshItem` updates each line.
2. `src/agents/scout.ts`, `verifyMerged`: once SonarQube has analysed main at or after an item's merge, move keys that
   are still open to one new QUEUED item with `leftoverFrom: "<id>"`. Requeue a key only once, so it can't loop.
   Existing items in `state/items.json` have no per-finding data: fall back to `refreshIssue`.
3. `src/crew.ts`, `mustWaitForAnalysis` (separate small bug): `analysisWaits` is keyed by item, so when another merge to
   the same file lands, the old timer still counts. NC-133 "timed out after 20 min" 5 s after the merge it was
   waiting for; 6 such warnings tonight. Key the timer by item and merge SHA.
4. New `npm run requeue -- <id>...`: a person read the report and wants another try. For each SKIPPED or NEEDS_PERSON item
   it adds one new QUEUED item with the same findings and `retryOf: "<id>"`, because the old branch and PR are closed. It
   leaves out findings SonarQube no longer reports, and says so. It refuses an unknown id, any other state, an item that
   was already requeued and is unfinished, and a run in progress (the lock). It prints one line per id and changes nothing
   when any id is refused. The morning report and the log can then name the old item.

## Tests
A 3-finding group → all three lines in the brief; merge closes 1 of 3 → one new item with the other 2, once; a key
that survives its second try is not requeued; a new same-file merge restarts the wait. `requeue`: a skipped item, a finding
that is gone, each refusal, and a crew that then plans the new item on a new branch.
