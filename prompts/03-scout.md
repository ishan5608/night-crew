# Step 03 · SonarQube client and Scout

Read `AGENTS.md` and `docs/SPEC.md` sections 4, 5.1, 8.1 and 11.2 first.

## Create

1. `src/lib/sonar.ts`: `SonarClient(baseUrl, token)` using `fetch` with `Authorization: Bearer <token>`.
   - `searchIssues({ projectKey, pullRequest? })` with paging (`ps=500`, `p=1..` until `p * ps >= paging.total`).
   - `searchHotspots(projectKey)` (status `TO_REVIEW`, paged).
   - `fileCoverage(projectKey)` via `measures/component_tree` (metrics `coverage,uncovered_lines`, qualifier
     `FIL`, paged) returning `{ path, coverage, uncoveredLines }[]`.
   - `projectMeasures(projectKey)`, `qualityGate({ projectKey, pullRequest? })`, `ruleDetails(key, org)`
     (strip HTML to plain text).
   - File paths: strip everything up to the first `:` of the component key.
   - Handle both `type` and `impacts` on issues.
   - Retries: 3 tries with 2, 4 and 8 seconds wait on network errors, 5xx and 429; then throw `SonarUnavailableError`.
   - Token optional: when `SONAR_TOKEN` is empty, send no `Authorization` header (public projects allow
     anonymous reads) and log one warning.
2. `src/agents/scout.ts`: `scan({ config, sonar, items, crew, log?, runDir? })`:
   - turns issues, hotspots and low-coverage files into `WorkItem`s exactly by the SPEC 5.1 rules (kind mapping,
     filters, grouping up to 3 keys, dedupe including SKIPPED items, coverage limits, `NC-###` ids from
     `crew.nextItemNumber`);
   - issues whose rule is in `config.needsPersonRules` are created directly in state `NEEDS_PERSON` (created, not
     transitioned; never queued) with `needsPersonReason` `"rule needs a person: <rule>"`. Add
     `needsPersonRules: string[]` (default `[]`) to the config schema, and set it in `config/crew.config.json` to
     `python:S4790`, `python:S2612`, `pythonsecurity:S8707`, `python:S1244` (see `docs/TARGET_NOTES.md`);
   - marks MERGED items VERIFIED when their keys are gone (coverage items: coverage above `coverageBefore`);
   - when `runDir` is given, appends a `MetricsSnapshot` to `metrics.jsonl` and logs `scout_scan`, `item_added`,
     `item_verified`, `metrics`.
3. `src/cli.ts` with a `scout` subcommand, and the npm script `scout` (`tsx src/cli.ts scout`): loads config and
   `.env`, runs a read-only scan without saving, and prints the top 20 items (id, kind, rule, file, title) and
   totals per kind, plus the number of NEEDS_PERSON items.

## Tests

Use small hand-made JSON fixtures in `tests/fixtures/sonar/` and a fake `fetch`. Never call the real API.

- Paging joins two pages.
- Kind mapping, including `python:S3776` → complexity and an issue that only has `impacts`.
- Grouping of 4 same-rule smells in one file → one item with 3 keys plus one more item.
- Dedupe against existing items, including SKIPPED ones.
- Coverage thresholds and `maxQueued`; test files are excluded.
- Verification of a MERGED item.
- Retry then `SonarUnavailableError`.
- A `needsPersonRules` issue becomes a NEEDS_PERSON item and is never queued; no token → no `Authorization` header.

## Done when

Tests pass with at least 80% coverage on the new files. The human will run `npm run scout` against the real
target and expect 60 or more items. Don't commit.
