# Step 12 · Guardrails, preflight and the log checker

Read `AGENTS.md` and `docs/SPEC.md` sections 8.4 and 10 first.

## Build

1. Finish every guardrail row in SPEC section 10 that isn't implemented yet. Check each one in the code and list
   in your answer which were already done and which you added. In particular:
   - failure streaks: pause `pauseMinutes` after `pauseAfterFailures` in a row (`failure_pause`); stop cleanly
     after `stopAfterFailures` (`failure_stop`, then the report);
   - network backoff (1, 2, 4 minutes and so on, up to 10) for Tirion exit 75 and SonarQube or GitHub network
     errors, without using an attempt;
   - pacing with `minMinutesPerItem`;
   - masking: one test runs a whole fake run and asserts no token-like string reaches either log file.
2. **Preflight** at start, before any work: `gh auth status`; a SonarQube call with the
   token (Vortex is not used: don't run `tirion vortex status`); the model provider key is set; the target folder is on a clean `main` equal to `origin/main`; the queue
   has at least `minQueueToStart` items after a scan. If any check fails, log `preflight_fail` with the reason,
   print a clear message, and exit 1 without starting. Log `preflight_ok` otherwise. On a **resume** (an unfinished run
   after a kill) run only the gh, SonarQube and key checks: the target is expected to be dirty or on a work branch, and
   the reconciler cleans it up. A new run whose clean target is on another branch may switch to `main` and
   `pull --ff-only` first; fail only if the tree is dirty or `main` has diverged from `origin/main`.
3. `scripts/log-check.mjs` and the npm script `log:check` (`node scripts/log-check.mjs <runDir>`): prints the first
   and last timestamps, total hours, the longest gap, every gap over `maxGapMinutes`, counts (merged, skipped,
   needs a person, failed attempts, restarts), and any item merged more than once. Exit 1 if hours < 6, any gap
   > `maxGapMinutes`, or any double merge. Option `--min-hours <h>` (default 6) for rehearsals.
4. `scripts/secret-scan.mjs` and the npm script `secret-scan`: scans every file under `runs/` for the token
   patterns in SPEC section 10; prints file and line (with the match masked) and exits 1 if anything is found.

## Tests

- Each guardrail with fakes: pause then stop on failure streaks; backoff doesn't use an attempt; pacing delays.
- Preflight: each failing check stops the start with a clear reason.
- `log-check` on fixture logs: a clean 7-hour log passes; a 5-hour log fails; a 15-minute gap fails; a double
  merge fails.
- `secret-scan` finds a planted fake token and passes on a clean folder.

## Done when

Tests pass with at least 80% coverage on new code. Don't commit.
