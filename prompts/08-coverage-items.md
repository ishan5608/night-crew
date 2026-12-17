# Step 08 · Coverage items

Read `AGENTS.md` and `docs/SPEC.md` sections 5.1, 5.2 (coverage row) and 5.3.1 first.

## Create `src/lib/coverage.ts` and wire it into the Builder

1. `baseline(config)`: on a clean checkout of `origin/main` in `targetDir`, run
   `<python> -m coverage run -m pytest -q -p no:cacheprovider`, then
   `<python> -m coverage json -o <night-crew>/state/cov/baseline.json` (absolute path), with `COVERAGE_FILE` set
   inside `state/cov/`. Parse per-file `percent_covered`. Cache it; refresh after each merge and once per run.
   Only measure the baseline between items, when the target tree is clean (never in the middle of an item), and
   check out the branch that was checked out before once it's done. Coverage keys look like `boltons/x.py` because
   the target's `pyproject.toml` sets `relative_files = true`.
2. `checkCoverageItem(item, branchResultPath)`: after Tirion, run the same commands on the branch, writing
   `state/cov/<id>.json`. Pass only if:
   - all tests pass;
   - the item's file coverage rose by at least `config.coverage.minGainPoints` over the baseline;
   - every changed file is under `config.testDir`;
   - every new or changed test function contains `assert` or `pytest.raises` (simple text check on the added
     lines of each `def test_` block).
   Return a clear reason on failure; it becomes `lastFailure`.
3. In the Builder: for `kind === 'coverage'`, run `checkCoverageItem` instead of the plain test run, and log
   `coverage_check` with before, after and gain.
4. Nothing in the target repo is ever written outside the files Tirion changed: coverage data and JSON go to
   `state/cov/` only.

## Tests

Fixture coverage JSON files in `tests/fixtures/coverage/`; fake `exec`.

- Gain above the threshold passes; below fails with a reason naming both numbers.
- A changed non-test file fails.
- A new test with no `assert` fails.
- Baseline is reused within a run and refreshed after a merge.

## Done when

Tests pass with at least 80% coverage on the new code. Don't commit.
