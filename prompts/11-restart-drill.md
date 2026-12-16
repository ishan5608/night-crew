# Step 11 · Restart drill

Read `AGENTS.md` and `docs/SPEC.md` sections 6, 7 and 13 first. Judges will stop the program mid-job, restart it,
and check it resumes from the last saved step without redoing finished work. This step proves that.

## Create

1. `tests/restart.test.ts`: table-driven tests for the reconciler. For every state in SPEC section 6, fake what
   git and GitHub report (branch missing or present, commits ahead or not, tree dirty or clean, PR missing, open,
   merged or closed, leftover child pid alive or dead) and assert the resumed state, the cleanup done, and that a
   MERGED item is never touched.
2. `scripts/plug-test.mjs` and the npm script `plug-test` (cross-platform Node, no shell strings):
   - start `npm run crew -- --hours 1` as a child in its own process group (`detached: true` on POSIX) so it can
     be killed the way closing a terminal kills it;
   - kill the whole group with SIGKILL at random moments (default 3 kills over 30 minutes, at least 4 minutes
     apart; on Windows `taskkill /pid <pid> /T /F`), preferring moments when the log's last event is
     `tirion_start`, `gate_wait` or `pushed`;
   - restart the same command after each kill;
   - at the end create the `STOP` file, wait for `run_end`, delete `STOP`;
   - check the run's `run.log.jsonl`: one `run_start`; one `restart_detected` and one `resume` per kill; no item
     with more than one `merged`; no step event repeated for an item after it succeeded, except an attempt cut by
     a kill, which must show up as the next attempt;
   - print PASS or FAIL with the reasons, and exit 0 or 1.
   - Options: `--kills <n>`, `--minutes <m>`.

## Done when

`npm test` passes, including the reconciler table. The human then runs `npm run plug-test` 5 times in a row and
needs 5 PASS results (it makes real PRs in the target repo, which is fine). Don't commit.
