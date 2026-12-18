# Fix · R1 · Briefs miss the gate's reason, the line budget and the duplication rule

Read `AGENTS.md` and `docs/SPEC.md` sections 5 and 8 first.

## What happened (run 2026-12-18-1906)
- NC-022: PR #29's SonarQube gate failed on `new_coverage 18.2 < 80`. The rework brief only said "SonarQube quality
  gate failed on the PR", and tests are off-limits in the brief, so Tirion changed nothing and the item was skipped.
- NC-011 (222 lines) and NC-056 (184 lines on the rework) went over `maxChangedLines` 150. The brief never mentions
  the limit.
- Main's gate went Red twice (19:32–19:49 and 20:06–20:13 IST) on "Duplicated Lines (%) on New Code > 3", from
  refactors that each passed on their own PR.

## Change
1. `src/lib/sonar.ts`: `failedConditions(pullRequest)` from `api/qualitygates/project_status?pullRequest=N`, plus
   the new issues on the PR (`api/issues/search?pullRequest=N&inNewCodePeriod=true`).
2. `src/agents/gatekeeper.ts` → rework reason: the failing conditions with actual vs threshold, and each new issue
   (rule, line, message), not just "quality gate failed".
3. `src/agents/planner.ts`: every brief states "Keep the diff under {maxChangedLines} changed lines". It also says
   "Don't copy code blocks between functions: put a shared helper in one place".
4. On a `new_coverage` failure, the rework brief allows adding tests for the new helpers to the matching test file
   under `testDir` (only add, never edit or delete existing tests). The Gatekeeper's line count excludes `testDir`.

## Tests
Fake SonarQube: PR gate with new_coverage failing → rework brief contains "new_coverage 18.2 < 80" and allows
`tests/test_ecoutils.py`. Every brief contains the line budget. Line counter ignores files under `testDir`.
