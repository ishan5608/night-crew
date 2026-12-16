# Step 05 · git and GitHub helpers, and the Builder

Read `AGENTS.md` and `docs/SPEC.md` sections 5.2 (template brief), 5.3, 6, 10 and 11.3 first.

## Create

1. `src/lib/git.ts` (everything through `exec.ts`, cwd = `config.targetDir`):
   `fetch()`, `remoteBranchExists(b)`, `commitsAhead(b, base = 'origin/main')` (`git rev-list --count`),
   `checkoutFresh(b)` (`git checkout -B <b> origin/main`), `headSha()`, `isDirty()`,
   `discardChanges()` (`git reset --hard` then `git clean -fd`), `diffStat(base, head)` returning changed line
   counts and files, `deletedFiles(base, head)`, `removedTestDefs(base, head)` (removed lines matching
   `^-\s*def test_`), `stageFiles(paths)`, `commit(message)`, `push(b)` (`git push -u origin <b>`),
   `deleteLocalBranch(b)`. Before `discardChanges`, assert the resolved cwd equals the resolved
   `config.targetDir`; otherwise throw.
2. `src/lib/github.ts` (through `exec.ts`, every call with `--repo config.targetRepo`): `findPr(branch)`
   (`gh pr list --head <branch> --state all --json number,state,url`), `createPr({ branch, title, bodyFile })`,
   `prChecks(n)`, `mergePr(n)` (`--squash --delete-branch`), `closePr(n, comment)`. Throw at construction if
   `targetRepo` is empty or equals `config.upstreamRepo`.
3. `src/agents/builder.ts`, implementing the Builder rows of SPEC section 6 (PLANNED, BRANCHED, FIXED, REWORK):
   - each step runs its reality check first and logs what it found;
   - `briefFromTemplate(item, ruleText)` per the SPEC 5.2 template and per-kind table (the Planner replaces it
     in step 07), written to `state/briefs/<id>.md`, always ending with
     "Do not commit, push, or create branches.";
   - Tirion via `tirion.runFix` with `vortexProject = config.sonar.targetProjectKey`; store session id and cost
     on the item; save the child pid into `CrewState.childPid` through `onSpawn` and clear it after;
   - exit status `retryable`: wait 1, 2, 4 minutes and rerun without using an attempt; after 3 reruns it counts;
   - empty diff: hotspot + `finalText` starting with `SAFE:` → NEEDS_PERSON with the reason; otherwise a failed
     attempt;
   - rule checks: changed lines ≤ `maxChangedLines`, only `allowedFiles` changed, no deleted test files, no
     removed `def test_` lines;
   - tests: `config.testCmd` in `targetDir` with `COVERAGE_FILE` set inside `state/cov/`, timeout
     `testTimeoutSec`;
   - commit only the changed allowed files, message `NC-014: <title> [sonar <keys>]`;
   - failed attempt: `attempts++`, `lastFailure`, delete local branch, back to PLANNED; at the limit → SKIPPED
     with the reason;
   - REWORK: same branch, brief gets `previousFailure`, new commit on top, never force.
   - `dryRun` option: everything runs except `push`.

## Tests

Use a fake `exec` that answers git, gh, tirion and pytest calls from a table.

- Already branched with commits ahead → goes straight to FIXED, Tirion not called.
- Dirty tree at BRANCHED → `discardChanges` before Tirion.
- `discardChanges` with a cwd other than `targetDir` throws.
- `github.ts` throws when `targetRepo` equals `upstreamRepo`.
- Each rule check failing → failed attempt with a clear `lastFailure`; second failure → SKIPPED.
- Hotspot `SAFE:` with empty diff → NEEDS_PERSON.
- Retryable exit reruns without using an attempt.
- REWORK adds a commit without resetting the branch.

## Done when

Tests pass with at least 80% coverage on the new files. Don't commit.
