# Step 06 · Gatekeeper and a simple runner

Read `AGENTS.md` and `docs/SPEC.md` sections 5.4, 6, 7, 11.2 and 11.3 first.

## Create

1. `src/agents/gatekeeper.ts`, implementing the Gatekeeper rows of SPEC section 6 (TESTED, PR_OPEN,
   GATE_PASSED):
   - reality checks first: an existing PR for the branch (any state) decides the next step;
   - push (skip if the remote head already matches), then create the PR: title `NC-014: <title>`, body = brief +
     a short summary of Tirion's final text + "Opened by Night Crew";
   - wait: poll every 30 s up to `gateWaitMinutes` until the required checks finish, using
     `gh pr checks <n> --required --json name,state,bucket` (verified on gh 2.107; the target requires `tests` and
     `{{SONAR_CHECK_NAME}}`); read the SonarQube PR gate with `sonar.qualityGate({ projectKey, pullRequest })`;
     log `gate_wait` every 5 minutes. Once the decision is made, read all checks once (without `--required`) and
     log any failed non-required check (e.g. the 3.7–3.14 matrix) as `gate_warning` and in the item's history;
     it does not block the merge;
   - rule checks again on `origin/main...<branch>`;
   - verifier hook `verify(item, diff) → { ok, reasons }`, a stub returning ok for now (step 07 replaces it);
   - merge with `github.mergePr`; if GitHub refuses, treat it as a gate failure;
   - on merge: `consecutiveFailures = 0`, log `merged` with the PR url;
   - gate failure: collect failed check names and up to 10 SonarQube issues on the PR into `lastFailure`; if
     `attempts < maxAttemptsPerItem` → REWORK with `reworkBaseSha`; else close the PR with a comment, delete the
     branch, SKIPPED;
   - a gate timeout is a gate failure with the reason "timed out waiting for checks".
   - `dryRun`: no push, no PR, no merge; log what would happen and stop the item at TESTED.
2. `src/crew-simple.ts` and the npm scripts `crew` (`tsx src/cli.ts crew`) and `crew:dry`
   (`... crew --dry-run --max-items 3`): a plain sequential loop for testing, until step 09 moves it onto Omega.
   - start or resume a run exactly as SPEC section 7 says (STOP file refusal, lock, run id, leftover child,
     reconcile, resume line in bold on the terminal and in the log);
   - preflight for now = `tirion.preflight` with `config.requireVortex` (log `vortex_unavailable` once if not
     ready); the full preflight list comes in step 12;
   - Scout scan, then for each QUEUED or unfinished item in priority order: Builder, then Gatekeeper. Give the
     Builder a rule-text lookup backed by `sonar.ruleDetails(rule, organization)`, cached per rule;
   - flags `--hours`, `--max-items`, `--dry-run`, `--new-run`;
   - STOP file checked between steps; heartbeat every 60 s (a simple interval is fine here);
   - `run_end`, release the lock, exit code 0.

## Tests

Fake `exec` and fake `SonarClient`.

- Gate passes → merged, `merge` called once.
- PR already merged at start → MERGED without calling merge.
- Gate fails once → REWORK; fails again → PR closed, SKIPPED.
- Gate timeout → treated as failure.
- A failed non-required check is logged as `gate_warning` and doesn't block the merge.
- `dryRun` never calls push, create or merge.
- The runner resumes an unfinished run id, refuses to start with a STOP file, and refuses when the lock's pid is
  alive.

## Done when

Tests pass with at least 80% coverage on the new files. Then the human runs `npm run crew -- --max-items 1` and
checks on GitHub that the PR merged only after the tests and SonarQube passed. Don't commit.
