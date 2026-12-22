# Night Crew: technical spec

Night Crew is a five-agent Omega team that fixes SonarQube findings in a copy of a real Python project
overnight, one small PR at a time. Every code change goes through Tirion, and nothing merges until the tests
and the SonarQube quality gate pass.

Section numbers are referenced by `docs/BUILD_PLAN.md` and the prompts in `prompts/`. Values in `{{...}}`
come from the Project facts table in `docs/PROGRESS.md`.

---

## 1. Goal and how it's judged

Night Shift (WeMakeDevs, Dec 17 to 23, 2026) asks for a small team of AI agents that does a boring developer
chore overnight. To qualify we need:

1. A public GitHub repo started during the hackathon, with a README explaining the agents and how to run them.
2. A SonarQube Cloud project link with a passing quality gate on `main`.
3. A timestamped run log in `runs/` showing the agents ran unattended for at least 6 hours.
4. A demo video of 3 minutes or less: Tirion building the project with SonarQube checks, the agents working,
   and the pull-the-plug test.
5. The Tirion and Omega feedback form.

Scoring (finalists, 100 points):

| Points | Judged by | What earns them | Where in this spec |
| --- | --- | --- | --- |
| 25 | Sonar | Tirion built the project; quality gate green on main | 11.1, 11.2 |
| 25 | Future AGI | Clear agent roles, saved progress, no repeated work after restart, long run with readable log | 5, 6, 7, 8 |
| 20 | Sonar + Future AGI | Top tier: every change goes through Tirion and nothing merges until SonarQube passes | 5.3, 5.4, 11.2 |
| 20 | WeMakeDevs | A real team would leave it running | 8.3, 9, 10 |
| 10 | WeMakeDevs | Demo video | RUNBOOK |

Ties go to the higher "work together" score. Bonus prizes: best morning report (clear, useful, honest about
failures, fun), best social post (X and LinkedIn, sponsors tagged), and a draw among people who starred the
Omega repo.

**Pull-the-plug test:** judges stop the program mid-job (for example by closing the terminal), restart it, and
check the agents resume from the last saved step without redoing finished work.

---

## 2. Architecture

```text
                      +------------------- Night Crew (Omega team, your laptop) -------------------+
                      |                                                                             |
  SonarQube Cloud --->|  Scout --> Planner --> Builder --> Gatekeeper        Reporter (watches all) |
  (issues, coverage)  |    ^                     |             |                    |               |
                      |    +---- next item, after a rescan ----+                    |               |
                      +--------------------------|-------------|--------------------|---------------+
                                                 |             |                    |
                                     tirion --prompt      gh pr create /       runs/<run-id>/
                                       (edits target)     gh pr merge          logs, metrics, report
                                                 |             |
                                                 v             v
                                     target repo copy  <-->  GitHub PR: tests + SonarQube gate
                                     (local folder)          (required by branch protection)
```

Two repos:

| Repo | What it is | SonarQube's job |
| --- | --- | --- |
| `ishan5608/night-crew` | The agent code, built with Tirion during the hackathon | Its gate must pass on `main` to qualify |
| `{{TARGET_REPO}}` | A plain copy (not a GitHub fork) of `{{UPSTREAM_REPO}}`, which the agents fix | Finds the work; gates every PR |

Work happens one item at a time (no parallel branches), so branches never conflict. Each item is cut from the
latest `origin/main`.

---

## 3. Repository layout

```text
night-crew/
  CLAUDE.md  AGENTS.md  README.md
  docs/                       SPEC.md, BUILD_PLAN.md, PROGRESS.md, RUNBOOK.md, OMEGA_NOTES.md, MEASUREMENTS.md
  prompts/                    one Tirion prompt per build step
  config/crew.config.json     section 9
  .env.example                names of the environment variables (never values)
  src/
    cli.ts                    entry point: crew, scout, report subcommands
    crew.ts                   Omega team, per-item workflows, main loop (step 09)
    agents/                   scout.ts planner.ts builder.ts gatekeeper.ts verifier.ts reporter.ts
    lib/                      config.ts exec.ts state.ts lock.ts log.ts time.ts types.ts
                              sonar.ts github.ts git.ts tirion.ts coverage.ts mask.ts
  tests/                      mirrors src/; fixtures in tests/fixtures/
  scripts/                    plug-test.mjs, log-check.mjs, secret-scan.mjs
  state/                      gitignored: items.json, crew.json, crew.lock, briefs/, cov/, omega/
  runs/<run-id>/              committed: run.log, run.log.jsonl, metrics.jsonl, omega-trace.jsonl, MORNING_REPORT.md
  .github/workflows/ci.yml    typecheck, lint, tests with coverage, SonarQube scan
  sonar-project.properties
```

`.gitignore` must include: `node_modules/`, `dist/`, `coverage/`, `state/`, `.tirion/`, `.env`, `.env.*`,
and `!.env.example`.

---

## 4. Data model (`src/lib/types.ts`)

```ts
export type ItemKind = 'security' | 'hotspot' | 'bug' | 'complexity' | 'coverage' | 'smell';

export type ItemState =
  | 'QUEUED' | 'PLANNED' | 'BRANCHED' | 'FIXED' | 'TESTED'
  | 'PR_OPEN' | 'GATE_PASSED' | 'MERGED' | 'VERIFIED'
  | 'REWORK' | 'SKIPPED' | 'NEEDS_PERSON';

export const FINAL_STATES: ItemState[] = ['VERIFIED', 'SKIPPED', 'NEEDS_PERSON'];
// MERGED is final for work purposes (never touched again) but can still become VERIFIED.

export interface WorkItem {
  id: string;                    // 'NC-014'
  kind: ItemKind;
  title: string;                 // short, human readable
  sonarKeys: string[];           // issue or hotspot keys (1 to 3); empty for coverage items
  rule?: string;                 // 'python:S3776'
  severity?: string;             // as SonarQube reports it
  message?: string;              // SonarQube's message for the first key
  file: string;                  // path relative to the target repo root
  lines?: [number, number];
  coverageBefore?: number;       // coverage items: percent at queue time
  priority: number;              // lower runs first
  state: ItemState;
  attempts: number;              // Tirion fix attempts used (section 10 caps it)
  branch?: string;               // 'nightcrew/NC-014'
  prNumber?: number;
  prUrl?: string;
  reworkBaseSha?: string;        // branch head when a gate failure sent it to REWORK
  tirionSessionIds: string[];
  costUsd: number;               // Tirion + model spend on this item
  lastFailure?: string;          // short reason, fed back to the Builder on retry
  skipReason?: string;
  needsPersonReason?: string;
  personDecides?: boolean;       // set before the Gatekeeper closes the PR (section 5.4)
  findings?: Finding[];          // { key, line?, message? } of each open finding
  leftoverFrom?: string;         // the MERGED item whose fix left these findings open
  retryOf?: string;              // the item a person requeued as this one
  omegaRunIds: string[];
  createdAt: string;
  updatedAt: string;
  history: { ts: string; from: ItemState; to: ItemState; note?: string }[];
}

export interface CrewState {
  runId: string;                 // 'YYYY-MM-DD-HHmm' of the run's start, local time
  startedAt: string;
  endedAt?: string;              // absent means the run is unfinished and must resume
  lastHeartbeat?: string;
  currentItemId?: string;
  childPid?: number;             // running Tirion or test process, so a restart can stop a leftover
  restarts: number;
  budgetSpentUsd: number;
  consecutiveFailures: number;
  nextItemNumber: number;
}

export interface Brief {
  itemId: string;
  title: string;
  rule?: string;
  ruleSummary?: string;
  file: string;
  lines?: [number, number];
  do: string;
  dont: string[];
  doneWhen: string;
  allowedFiles: string[];        // paths or globs the change may touch
  previousFailure?: string;
}

export interface LogEvent {
  ts: string;
  run: string;
  agent: 'crew' | 'scout' | 'planner' | 'builder' | 'gatekeeper' | 'reporter';
  event: string;                 // section 8.1
  item?: string;
  attempt?: number;
  msg: string;                   // one plain sentence; also used for run.log
  data?: Record<string, unknown>;
}

export interface MetricsSnapshot {
  ts: string;
  openIssues: number;
  bugs: number;
  vulnerabilities: number;
  codeSmells: number;
  hotspotsToReview: number;
  coverage: number | null;
  qualityGate: 'OK' | 'ERROR' | 'NONE';
  merged: number;
  skipped: number;
  needsPerson: number;
  queued: number;
}
```

`state/items.json` holds `{ items: WorkItem[] }`. `state/crew.json` holds the `CrewState`. Both are written
with `writeJsonAtomic`.

---

## 5. Agents

Each agent is one Omega role with a name, a one-line description and its own tools (section 11.4).

| Agent | Job | Reads | Writes | Model? | When it fails |
| --- | --- | --- | --- | --- | --- |
| Scout | Finds work, measures progress, verifies merged items | SonarQube API | Queue items, metrics | No | 3 retries with backoff, then log the outage and wait 10 min |
| Planner | Orders the queue and writes a brief per item | Queue, rule text, code excerpt | Briefs, priorities | Yes (small) | Two invalid outputs: fall back to the template brief |
| Builder | Fixes one item on its own branch with Tirion, tests it | Brief, target repo | Branch, commit, Tirion session ids, cost | Tirion | Section 5.3 |
| Gatekeeper | Opens the PR, waits for checks, verifies, merges | PR checks, SonarQube PR gate, diff | Merge, rework or skip with reason | Yes (verifier) | Section 5.4 |
| Reporter | Heartbeats, hourly metrics, morning report | Log, metrics, items | `run.log*`, `metrics.jsonl`, `MORNING_REPORT.md` | Yes (words only) | Always writes a report, even after a crash |

### 5.1 Scout

- **Issues:** `api/issues/search` (section 11.2), unresolved, for `{{SONAR_PROJECT_TARGET}}`. Kind mapping:
  rule `python:S3776` → `complexity`; security impact or type `VULNERABILITY` → `security`; reliability impact
  or type `BUG` → `bug`; everything else → `smell`.
- **Hotspots:** `api/hotspots/search` with status `TO_REVIEW` → `hotspot`.
- **Coverage:** `api/measures/component_tree` for files (not tests) with `coverage < coverage.fileThreshold`
  and `uncovered_lines >= coverage.minUncoveredLines` → `coverage`. At most `coverage.maxQueued` coverage
  items queued at once, one per file.
- **Filters:** skip `skipRules`, files matching `skipPaths`, and test files.
- **For a person:** findings of `needsPersonRules`, and S117 (rename this parameter) on a public function: the only fix
  is an API change. A file that can't be checked is queued as usual, because the rule checks still guard it.
- **Grouping:** `smell` issues with the same rule in the same file share an item, up to 3 keys. The item stores every finding
  (key, line, message), and the brief lists each one.
- **Leftovers:** once SonarQube has analysed an item's merge, findings that are still open move to one new item with
  `leftoverFrom`, through the same filters as new findings. A finding gets this second try only once.
- **Dedupe:** a SonarQube key already in any item is not added again (including SKIPPED items). A person can ask for another
  try with `npm run requeue -- <id>`: a new item with the same findings and `retryOf`, because the old branch and PR are
  closed. It refuses while a crew is running.
- **Ids:** `NC-` plus a 3-digit number from `CrewState.nextItemNumber`.
- **When:** at run start, after each merge, and every `scoutIntervalMinutes`.
- **Verify:** for each MERGED item, if none of its keys are still open (coverage items: file coverage now above
  `coverageBefore`), move it to VERIFIED. SonarQube re-analyses `main` a few minutes after a merge, so
  verification is eventual.
- **Metrics:** a `MetricsSnapshot` to `runs/<run-id>/metrics.jsonl` at start, every hour, and at the end.
- `npm run scout` runs a read-only scan and prints the top 20 queued items plus totals.

### 5.2 Planner

Ordering (pure code): kind order `security`, `hotspot`, `bug`, `complexity`, `coverage`, `smell`; then
severity (blocker or high first); then fan-in (how many target files import this module; a simple regex count,
cached per scan); then id.

Brief (Omega agent, model `models.planner`): input is the rule details from `api/rules/show` (HTML stripped),
the code around the lines (30 lines either side), and the template below. Output must validate against a zod
schema `{ title, do, dont[], doneWhen, allowedFiles[] }`. Two invalid outputs → use the template brief and log
`plan_fallback`. The brief is written to `state/briefs/<id>.md`. `do` covers only what SonarQube reported and never asks for
something the constraints forbid; when the rule's usual fix would change behaviour, it says so and asks for an equivalent.

Template brief:

```text
Item: NC-014 · python:S3776 (cognitive complexity 23, limit 15)
File: <package>/formatting.py, function _format_rows, lines 180-245
Rule: <rule summary from api/rules/show>
Do: split the function so its complexity is 15 or less. Keep behaviour identical.
Don't: rename or change public functions, edit or delete tests, touch other files,
       commit, push or create branches.
Done when: the test suite passes and SonarQube finds no new issues in the changed code.
Previous attempt failed because: <lastFailure, only on retries>
```

Per-kind "Do" lines:

| Kind | Do | Allowed files |
| --- | --- | --- |
| security, bug, smell | Fix finding `<rule>` (`<message>`) at `<file>:<lines>`. Keep behaviour identical. | the file |
| complexity | Reduce the cognitive complexity of `<function>` to 15 or less by extracting helpers. Keep behaviour identical. | the file |
| hotspot | Review this security hotspot. If it's a real risk, fix it with the smallest change. If it's safe as written, change nothing and start your final answer with `SAFE:` and the reason. | the file |
| coverage | Write new tests for `<file>` (coverage now X%) in `<testDir>`, matching the repo's test style. Don't change any non-test file, use the network, or sleep. | `<testDir>/**` |

### 5.3 Builder

Works on one item at a time. Every step checks reality first (section 6).

1. **Branch:** `git fetch`; if `origin/<branch>` exists with commits ahead of `origin/main`, the item is already
   FIXED. Otherwise `git checkout -B <branch> origin/main`.
2. **Fix:** if the working tree is dirty, discard it (`git reset --hard`, `git clean -fd`, only inside
   `targetDir`) and log `cleanup`. Write the brief. Run Tirion (section 11.1) with
   `TIRION_VORTEX_PROJECT={{SONAR_PROJECT_TARGET}}`. Save the session id and cost.
   - Exit 75: wait (1, 2, 4 minutes), rerun; this does not use an attempt. After 3 such reruns it counts as one.
   - Empty diff: for a hotspot whose `final_text` starts with `SAFE:`, move to NEEDS_PERSON with the reason.
     Otherwise it's a failed attempt.
3. **Rule checks:** changed lines at most `maxChangedLines`; only `allowedFiles` changed; no deleted test files;
   no removed lines matching `^-\s*def test_`; no public API change.
   - **Public API:** `scripts/public_api.py` compares the changed `.py` files outside `testDir` before and after (a rework:
     the whole branch against its merge base). It parses them with `ast` and never runs them. A public function, method,
     class, alias or parameter that is removed, renamed, reordered or newly required fails the check, and so does a check
     that can't run after one retry. New optional parameters at the end are fine.
4. **Test:** run `testCmd` in `targetDir` with `COVERAGE_FILE` pointing into `state/cov/`. Coverage items also
   run section 5.3.1.
5. **Commit:** stage only the changed allowed files (never `git add -A` in the target), commit as
   `NC-014: <title> [sonar <keys>]`.

On a failed attempt: `attempts++`, set `lastFailure`, delete the local branch, go back to PLANNED. When
`attempts == maxAttemptsPerItem`, go to SKIPPED with the reason instead.

**REWORK** (after a gate failure): stay on the existing branch, run Tirion with `previousFailure` filled,
then rule checks, tests and a new commit on top. Never force-push. When Tirion changes nothing, it stands by its fix: the
item goes on to FIXED with `rework_unchanged`, and the gate and the Verifier judge the same commit again with its new notes.
The attempt limit still ends it.

#### 5.3.1 Coverage items

- Baseline: once per run, and after each merge, run coverage on `origin/main` and cache per-file percentages in
  `state/cov/baseline.json`.
- After Tirion: `coverage run -m pytest -q` then `coverage json -o state/cov/<id>.json` (absolute path).
- Pass only if all tests pass, the file's coverage rose by at least `coverage.minGainPoints`, every changed
  file is under `testDir`, and every new test function contains `assert` or `pytest.raises`.

### 5.4 Gatekeeper

1. **Push:** `git push -u origin <branch>` (skip if the remote head already matches).
2. **PR:** find an existing PR for the branch (any state); if none, create one. Title `NC-014: <title>`; body =
   the brief, Tirion's summary, and "Opened by Night Crew".
3. **Wait:** poll every 30 seconds, up to `gateWaitMinutes`, until the required checks have finished. Read the
   SonarQube PR gate with `api/qualitygates/project_status?pullRequest=<n>`.
4. **Rule checks** again on `git diff origin/main...<branch>`.
5. **Verifier** (Omega agent, model `models.verifier`): input = four labelled parts: the finding (rule, message, lines), the
   brief, Tirion's notes (first 3000 characters) and the diff (first 400 lines); output `{ ok, reasons[] }`. It asks three
   questions: does the change resolve the finding, does the code behave the same for every caller, does it stay in scope?
   The brief's `do` is only a suggestion, its constraints are binding, and the notes are claims to check against the diff.
   Rule checks run first; the model can only reject, never override a failed rule check. `npm run verifier:eval` measures it
   on the cases in `docs/eval/`.
   - **Last attempt rejected only by the Verifier:** Tirion and the Verifier disagree about a change that is otherwise green,
     so a person decides: NEEDS_PERSON with both sides, and the PR is closed with the same text. It doesn't count towards the
     failure streak. `personDecides` is saved before the PR is touched, so a restart finishes this decision.
6. **Merge:** `gh pr merge <n> --squash --delete-branch`. If GitHub refuses (branch protection), it's a gate
   failure.

On merge: reset `consecutiveFailures`, refresh the coverage baseline if needed, ask Scout to rescan.

On gate failure: collect reasons (failed check names; up to 10 SonarQube issues on the PR from
`api/issues/search?pullRequest=<n>`; optionally `tirion ci failures`). If `attempts < maxAttemptsPerItem`, go
to REWORK with `reworkBaseSha` = branch head. Otherwise close the PR with a comment, delete the branch, SKIPPED.

Hotspots are never marked "safe" in SonarQube by the crew. A person decides; the report lists them.

### 5.5 Reporter

- Heartbeat event every 60 seconds with the current item and state.
- Metrics snapshot every hour (section 8.1).
- `MORNING_REPORT.md` at `run_end`, on STOP, from the crash handler (best effort), and via `npm run report`.
- Every number is computed in code, and so are the crew notes. The model (`models.reporter`, then `models.planner` when the
  first one fails) writes only "what changed" per merged item, from Tirion's own note about the fix, not from SonarQube's title.
  Any digit in its text that isn't in the facts makes the Reporter use the first sentence of Tirion's note instead.
- The report is on disk before any model is asked, so a kill or a silent model can't lose it.
- "What a person should do" is never model text. It comes from the skip reason, and for a Verifier rejection it quotes
  Tirion's own note next to the Verifier's reason.
- Optional: post the report as an issue in the target repo (`report.postIssue`).

---

## 6. Work-item state machine

Every step asks git or GitHub whether it already happened before acting. That makes every step safe to run
twice, which is what the pull-the-plug test checks.

| State | Next step (agent) | Reality check before acting | Action | Success | Failure |
| --- | --- | --- | --- | --- | --- |
| QUEUED | plan (Planner) | brief file exists → reuse it | write brief | PLANNED | SKIPPED (reason) |
| PLANNED | branch (Builder) | remote branch has commits ahead → FIXED; PR exists → jump to its state | `git checkout -B <branch> origin/main` | BRANCHED | attempt rules |
| BRANCHED | fix (Builder) | local branch has commits ahead → FIXED; tree dirty → discard first | Tirion, rule checks, commit | FIXED | attempt rules; NEEDS_PERSON for SAFE hotspots |
| FIXED | test (Builder) | none (tests are cheap; always rerun) | tests (+ coverage checks) | TESTED | attempt rules |
| TESTED | push + PR (Gatekeeper) | PR exists → PR_OPEN (or MERGED if merged) | push, create PR | PR_OPEN | network backoff, then attempt rules |
| PR_OPEN | gate (Gatekeeper) | PR merged → MERGED; PR closed → SKIPPED | wait checks + SonarQube gate, rule checks, verifier | GATE_PASSED | REWORK or SKIPPED; NEEDS_PERSON when only the Verifier rejects the last attempt |
| REWORK | rework (Builder) | branch head differs from `reworkBaseSha` → FIXED | Tirion with previous failure, rule checks, commit (or no change) | FIXED | SKIPPED |
| GATE_PASSED | merge (Gatekeeper) | PR merged → MERGED | `gh pr merge --squash --delete-branch` | MERGED | REWORK or SKIPPED |
| MERGED | verify (Scout) | none | next scans | VERIFIED | stays MERGED; report says "not verified yet" |

Allowed transitions are exactly the arrows above. The reconciler (section 7) may also move an item forward to
whatever state reality shows, logged as `reconciled`. Nothing ever moves an item out of MERGED except to
VERIFIED.

---

## 7. Runs, restart and resume

The same command, `npm run crew`, starts a new run or resumes an unfinished one.

On start:

1. **STOP file:** if `STOP` exists in the repo root, refuse to start and say "remove STOP to start".
2. **Lock:** `state/crew.lock` holds `{ pid, runId, startedAt, host }`. If that pid is alive, refuse to start
   (two crews must never run at once). If it's dead, take the lock and log `restart_detected`.
3. **Run id:** if `state/crew.json` has a run with no `endedAt`, resume it (`restarts++`). Otherwise start a
   new run `YYYY-MM-DD-HHmm`, create `runs/<run-id>/`, log `run_start`. `--new-run` ends an unfinished run
   as `abandoned` and starts fresh.
4. **Leftover child:** if `CrewState.childPid` is alive (a Tirion or test process from the dead run), kill its
   process tree and log `killed_leftover_child`.
5. **Preflight** (section 10).
6. **Reconcile** every item not in a final state and not MERGED, using the checks in section 6. Discard a
   dirty target tree. Log `reconciled` per item that moved.
7. **Resume line,** printed in bold to the terminal and logged as `resume`:
   `Resuming NC-014 at BRANCHED: discarded unfinished edits, retrying (attempt 2). Skipping 13 items already
   merged. Stopped at 03:12:58, down for 1 min.`
8. Continue the loop with the same run id, so the log reads as one night.

Omega's own recovery (section 11.4) resumes after the last saved tool turn, but it doesn't promise exactly-once.
If Omega reports an item's run as "indeterminate", start a new Omega run id for that item and log
`omega_new_run`. Our reconciler stays the source of truth for item progress.

A run ends (`run_end`, then the report, then the lock is released) when: `maxHours` passes, the STOP file
appears (checked between steps), the budget stop is hit, the failure-streak stop is hit, `--max-items` is
reached, or the queue stays empty for 60 minutes despite rescans.

All state writes use `writeJsonAtomic`: write `<file>.tmp-<pid>` in the same folder, flush, then rename over
the target. Readers ignore stray temp files.

---

## 8. Logs, metrics and the morning report

### 8.1 `runs/<run-id>/run.log.jsonl`

One `LogEvent` per line, appended and flushed immediately. Event names:

`run_start` `run_end` `restart_detected` `resume` `reconciled` `killed_leftover_child` `omega_new_run`
`preflight_ok` `preflight_fail` `heartbeat` `scout_scan` `item_added` `item_verified` `metrics` `plan_written`
`plan_fallback` `branch_created` `cleanup` `tirion_start` `tirion_end` `tirion_retryable` `rule_check_fail`
`tests_pass` `tests_fail` `coverage_check` `committed` `pushed` `pr_opened` `gate_wait` `gate_pass`
`gate_fail` `verifier_ok` `verifier_reject` `merged` `rework` `rework_unchanged` `retry` `skipped` `needs_person`
`budget_warning` `budget_stop` `failure_pause` `failure_stop` `stop_file` `report_written` `error`

`runs/<run-id>/metrics.jsonl` holds one `MetricsSnapshot` per line.

### 8.2 `runs/<run-id>/run.log` (for people)

```text
---- 2026-12-21 ----
03:12:40  builder     NC-014  Tirion started fixing python:S3776 (attempt 1)
03:14:05  crew        ------  Restart detected. Last heartbeat 03:12:58
03:14:06  crew        NC-014  Resuming at BRANCHED: discarded unfinished edits, retrying (attempt 2)
03:14:06  crew        ------  Skipping 13 items already merged
```

Columns: local time, agent padded to 10, item padded to 6 (or `------`), the event's `msg`. A date line is
written whenever the date changes. Heartbeats go to the JSONL file only, plus one line every 15 minutes here.

### 8.3 `runs/<run-id>/MORNING_REPORT.md` and `.html`

Judged on: clear, useful, honest about failures, fun. The order puts what a person needs first (example numbers):

```markdown
# Night Crew morning report · night of Dec 20 to 21
Ran 21:58 to 05:47 (7 h 49 min) · 1 restart at 03:12, resumed in 54 s · spent $3.10 of $5.00

## Headline
Good morning. While you slept, the crew merged 31 fixes and took SonarQube from 214 open issues to 183. The gate on main is green. It was Red for 22 min during the run.

**Your turn:** 2 merged fixes changed the public API, 1 item needs a person, and 6 items didn't make it. Start with the first table.

Of the merged fixes: 28 confirmed closed by SonarQube, 3 with findings left. 2 more were already fixed by another merge. Coverage 58.2% → 63.9%. 40 items tried.

[Watch the night](<reportBaseUrl>/<run-id>/REPLAY.html) · [Open this report as a page](<reportBaseUrl>/<run-id>/MORNING_REPORT.html)

## Crew notes
Scout: found 9 new issues at 02:00 after the big refactor.
Gatekeeper: turned away 4 changes.
Builder: longest fix 14 min (NC-030). Cheapest fix $0.02.

## Look at these first (2)
These passed every test and the SonarQube gate, and were merged. A check of the public API, run when this report was written, says they can break code that uses the library.

| Item | What changed | PR | What a person should do |
| NC-013 | In `boltons/strutils.py`: slugify removed | #30 | Put the old name back, or release it as a breaking change. |

## Hour by hour
22h █████ 5   23h ████ 4   00h █████ 5   01h ███ 3   ...

## Needs a person (1)
| Item | Why | What a person should do |

## Didn't make it (6), and why
Tirion and the Verifier disagree. One of them is wrong, and the crew didn't guess.

| Item | The Verifier says | Tirion says | PR |
| NC-018 | The diff makes `__ne__` call itself. | The method no longer calls itself. | #27 |

Read both sides in the PR and decide who is right. If it's the Verifier, there is nothing to do. If it's Tirion, take the
change by hand, or give the crew another try: `npm run requeue -- NC-018`

SonarQube or a check said no.

| Item | What went wrong | What a person should do |
| NC-022 | SonarQube said no: tests cover 73.3% of the new code, the gate needs 80%. | See PR #29. Fix it by hand, or try again: `npm run requeue -- NC-022` |

## Merged (31)

<details>
<summary>All 31 merged fixes</summary>

| Item | What changed | PR | Tries |
| NC-014 | Split _format_rows (complexity 23 → 11) | #31 | 1 |

</details>

## Up next tonight
The next 10 items in the queue.

## Small print
Known failing checks, warnings, and which models Tirion used.
```

- The greeting is written by code from the facts. "Your turn" names only the counts above zero (public API changes, needs a
  person, didn't make it, still in flight); with all of them zero it says "Nothing needs you. Go get a coffee." The line
  under it leaves out parts that are zero or didn't change. The HTML row of numbers leaves out "need a person" and
  "still in flight" when they are 0. The
  Discord summary and the GitHub issue start with the same greeting.
- "Look at these first" is there only when it has rows: when the report is written, `publicApiProblems` runs for every
  merge of the run, from the parent of its `mergeSha` to `mergeSha`, read-only in the target repo. The whole check stops
  after 60 s; merges it couldn't check (commit not in the local repo, a failed check, no time left) are counted in the
  small print. Those items stay in Merged, and the counts don't change.
- "Merged" sits in a `<details>`, open for 10 merges or fewer (in the HTML report only without JavaScript).
- With `reportBaseUrl` set, the Markdown links to the run's `REPLAY.html` and `MORNING_REPORT.html` there; without it the
  replay link is relative. The HTML report always links relatively.
- Every attempted item appears exactly once outside "Look at these first" (merged, didn't make it, needs a person, or still in flight). Before saving,
  check `merged + skipped + needsPerson + open == attempted`; if not, save anyway with a warning line at the top.
- The merged count is split unless SonarQube confirmed every one: confirmed closed, findings left, not verified yet.
- A merge that a later run made isn't this run's merge: the item was still in flight.
- A report written again later says so in its second line. It uses the same log.

**The HTML report.** `MORNING_REPORT.html` (`src/agents/reporthtml.ts`, its script in `src/lib/reportpage.ts`) has the
look of `docs/DESIGN.md` and the facts of the Markdown report, and is a handover to work through:

- At the top: `night-crew report · night of Dec 21 to 22`, the run line, the greeting (its first sentence large) and one
  row of numbers: merged, didn't make it, need a person and still in flight when not 0, open issues, coverage, cost.
- `your turn ─ 3 of 10 decided` and a bar of blocks: one row per item of "Look at these first", "Needs a person" and
  "Didn't make it", in that order, with its mark (`!` public API, `▲`, `×`), id, a short sentence and the PR. A row opens
  to its case (what changed and why it matters; both sides of a disagreement; the reason; the reason and the advice) and
  two choices as radio buttons: put the old name back or release as a breaking change; Tirion is right: try again, or
  the Verifier is right; try again or fix it by hand; try again or look at it. A choice marks the row `✓` and opens the
  next one; Undo takes it back. Choices are kept in `localStorage` under `night-crew:report:<run-id>`; without storage
  the page still works. The handover under the rows has `npm run requeue -- <ids>` for every "try again" with a
  `Copy command` button (it selects the command when copying isn't allowed), what else was decided in words, and "All
  decided. Go get a coffee." at the end. With nothing to decide it says `your turn ─ nothing needs you`.
- Crew notes as `scout ›` lines; hour by hour as bars of `█` that filter the merged list, with a link to the replay at
  that hour; still in flight; Merged with a filter (`/`) by text, id and PR, buttons for the rules of "What it fixed, by
  rule" (with plain words for known rules and the didn't-make-it count) and the hours, a count like `12 of 44`, Clear,
  and the first 10 rows until `Show all`; up next and the small print.
- The status bar of the replay, with `3:report` current and `3 of 10 decided` at the right. Keys: `j`/`k` or arrows,
  Enter, `1` to `6`, `/`, `c`, `?`.
- Without JavaScript every row is open, the choices, filter and handover are hidden, and all merges are in a
  `<details>`. The same Content-Security-Policy as the replay; texts go in with `textContent`.

**Replay.** `runs/<run-id>/REPLAY.html` plays the night from the same log: the five agents, the item being worked on, four
counters and a timeline with every merge and every item given up. One file, no external requests. The Reporter writes it with
the morning report, and `npm run replay -- <run-id>` writes it for an older run. `#at=02:20` opens it at that time, and
`#seconds=40&play` plays the whole night in 40 seconds.

**Front page.** `npm run site -- <run-id> --plug <run-id>` writes `index.html`: a terminal session about the night, with
its sky, commands such as `show NC-018`, `agents`, `log` and `mistakes`, and "pull the plug", which replays the restart
from the plug run's log. It reads the items from the replay data in `runs/<run-id>/REPLAY.html` and fails with a clear
message when a run folder, the replay or the plug run's restart is missing.

### 8.4 Log checker (`npm run log:check -- runs/<run-id>`)

Prints the first and last timestamps, total hours, the longest gap, every gap over `maxGapMinutes`, counts
(merged, skipped, needs a person, failed attempts, restarts), and any item with more than one `merged` event.
Exits 1 if total hours < 6, any gap > `maxGapMinutes`, or any item merged twice.

---

## 9. Configuration and environment

`config/crew.config.json`, validated with zod at start (clear error per bad field). Example values:

```json
{
  "timezone": "Asia/Kolkata",
  "targetRepo": "{{TARGET_REPO}}",
  "upstreamRepo": "{{UPSTREAM_REPO}}",
  "targetDir": "{{TARGET_DIR}}",
  "testDir": "{{TARGET_TEST_DIR}}",
  "branchPrefix": "nightcrew/",
  "pythonCmd": ["{{TARGET_PYTHON}}"],
  "testCmd": ["{{TARGET_PYTHON}}", "-m", "pytest", "-q", "-p", "no:cacheprovider"],
  "testTimeoutSec": 600,
  "sonar": {
    "baseUrl": "https://sonarcloud.io",
    "organization": "{{SONAR_ORG}}",
    "targetProjectKey": "{{SONAR_PROJECT_TARGET}}"
  },
  "tirion": { "command": ["tirion"], "timeoutSec": 900 },
  "models": {
    "planner": "{{MODEL_PLANNER}}",
    "verifier": "{{MODEL_VERIFIER}}",
    "reporter": "{{MODEL_REPORTER}}"
  },
  "maxHours": 8,
  "maxAttemptsPerItem": 2,
  "gateWaitMinutes": 20,
  "maxChangedLines": 150,
  "budgetUsd": 5,
  "budgetStopFraction": 0.9,
  "pauseAfterFailures": 5,
  "pauseMinutes": 15,
  "stopAfterFailures": 10,
  "scoutIntervalMinutes": 30,
  "minMinutesPerItem": 0,
  "minQueueToStart": 5,
  "maxGapMinutes": 10,
  "skipRules": [],
  "skipPaths": ["docs/**", "examples/**"],
  "flakyTests": [],
  "coverage": { "fileThreshold": 95, "minUncoveredLines": 10, "minGainPoints": 1, "maxQueued": 15 },
  "report": { "postIssue": false },
  "reportBaseUrl": ""
}
```

`budgetUsd` is a placeholder: set it from the Day 2 measurement (`docs/MEASUREMENTS.md`).

`.env.example` (names only; real values go in the gitignored `.env`):

```bash
SONAR_TOKEN=                 # SonarQube Cloud user token with access to both projects
TIRION_VORTEX_TOKEN=         # can be the same SonarQube token
TIRION_VORTEX_CLOUD=eu       # eu or us
TIRION_VORTEX_ORGANIZATION=  # SonarQube organization key
# TIRION_VORTEX_PROJECT is set per call by the Builder
<PROVIDER>_API_KEY=          # the key Omega's model provider needs, e.g. GEMINI_API_KEY or OPENAI_API_KEY
```

The GitHub CLI uses its own stored login (`gh auth login`). Tirion's model provider is set in Tirion's own
settings (`$TIRION_HOME/config/user-settings.toml`).

---

## 10. Guardrails

| Guardrail | Setting | Implementation |
| --- | --- | --- |
| Never ask a person | Tirion `--prompt-permission-mode fail-on-ask`; Omega fail-closed approval policy; no human-in-the-loop anywhere | A refused approval is a failed attempt, logged with its reason |
| Time limits | Tirion `tirion.timeoutSec` (900); tests `testTimeoutSec`; gate `gateWaitMinutes` | `exec.ts` kills the process tree at timeout + 60 s |
| Attempts | `maxAttemptsPerItem` (2), then SKIPPED with reason | Section 5.3 |
| Size of change | ≤ `maxChangedLines`, only `allowedFiles`, no deleted tests | Rule checks in Builder and again in Gatekeeper |
| Public API | No public name or parameter removed, renamed or reordered | `scripts/public_api.py`, in Builder and again in Gatekeeper; fails closed |
| Where it can push | Only `targetRepo`, always `--repo`, never `main`, never `upstreamRepo` | `github.ts` throws if `targetRepo` is missing or equals `upstreamRepo` |
| Destructive git | `reset --hard` and `clean -fd` only in `targetDir` | `git.ts` asserts the resolved cwd equals `targetDir` |
| Spending | Omega shared budget `budgetUsd`; stop new items at `budgetStopFraction`; provider-side cap too | `budget_warning` at 75%, `budget_stop` at 90% |
| Failure streaks | `pauseAfterFailures` → pause `pauseMinutes`; `stopAfterFailures` → clean stop + report | Reset on each merge |
| Kill switch | `STOP` file in repo root: finish the current step, report, exit | Checked between steps |
| Network drops | Tirion exit 75, SonarQube/GitHub network errors: wait 1, 2, 4... up to 10 min | Doesn't use an attempt |
| Secrets | Tokens only in env; masked in every log line | `mask.ts`: exact values of env vars named `*TOKEN*`, `*KEY*`, `*SECRET*`, plus patterns `sq[pua]_[A-Za-z0-9]{20,}`, `gh[pousr]_[A-Za-z0-9]{20,}`, `sk-[A-Za-z0-9_-]{20,}`, `AIza[0-9A-Za-z_-]{30,}` |
| Pacing | `minMinutesPerItem` (0 = off) | For provider rate limits |
| Preflight | Refuse to start unless all pass | `gh auth status`; `tirion vortex status` (warning only, unless `requireVortex`: Vortex isn't on the Free plan); SonarQube token works; provider key present; the public API check runs; target on clean, current `main`; queue ≥ `minQueueToStart` |

---

## 11. Integrations

### 11.1 Tirion (Sonar's coding agent)

Verified from https://www.tirioncode.com/docs/automation/ and https://www.tirioncode.com/docs/vortex/:

- `tirion --prompt "..."` runs one prompt with no interface. `--prompt @path` sends a file. Repeat `-p` to queue
  prompts in one session. `-o <file>` writes the final answer to a file.
- `--cd <dir>` runs as if started in that folder. `--timeout <sec>` caps the run (near the deadline the agent
  is told to wrap up). `--allow-network` is required for anything that uses the network.
- `--prompt-permission-mode fail-on-ask` refuses any request that would ask. By default a request that would ask
  is allowed once and printed as a `permission:` line.
- `--format result-json` prints one JSON object at the end with `final_text`, `outcome`, `session_id` and
  `usage`. `--format jsonl` streams events. Stdout carries only the answer; activity and cost go to stderr.
- `--resume <session id>` continues an earlier session. `--mode ask` answers without changing anything.
  `--access <level>` sets the access level (values: see open question 2).
- Exit codes: `0` completed; `1` stopped short or failed (also a refused approval under fail-on-ask); `2`
  malformed command; `3` named thing (e.g. session id) doesn't exist; `75` provider connection lost, rerun is
  safe; `130`/`143` cancelled by a signal (a `--timeout` expiry exits 143).
- On macOS, files under `/tmp` or `/var` count as outside the workspace; with fail-on-ask that ends the run with
  `permission_fail`. Keep briefs and outputs inside `night-crew/state/`.
- Vortex (SonarQube checks inside Tirion): Guide (before and while writing), Verify (SonarQube analyses changed
  files when the task completes), Solve (fixes issues its change introduced, then re-analyses). Issues that
  existed before are treated as context. Headless runs read `TIRION_VORTEX_TOKEN`, `TIRION_VORTEX_CLOUD`,
  `TIRION_VORTEX_ORGANIZATION`, `TIRION_VORTEX_PROJECT`. `tirion vortex status` exits 1 when Vortex isn't
  ready: run it before spending a model request. `tirion vortex setup --cloud eu --organization <org>
  --project <key>` (token on stdin) saves a setup on the machine.
- `tirion doctor --json` prints `{ schema, command, data | error }`.
- Read-only CI helpers: `tirion ci status`, `tirion ci failures`, `tirion pr watch` (uses `gh`).
- The provider key comes from Tirion's settings file; if none is configured the run ends with
  `error: no provider is configured`.

Night-time call made by `src/lib/tirion.ts`:

```text
tirion --prompt @state/briefs/NC-014.md --cd <targetDir> --prompt-permission-mode fail-on-ask \
       --timeout <tirion.timeoutSec> --format result-json [--resume <session id>]
env: TIRION_VORTEX_PROJECT=<sonar.targetProjectKey> (+ the other TIRION_VORTEX_* from the environment)
```

The command prefix is `config.tirion.command` so tests can point it at a fake (`node tests/fixtures/fake-tirion.mjs`).

### 11.2 SonarQube Cloud

- Base URL `https://sonarcloud.io` (EU). A US-region organization uses a different host: use the one in your
  organization's URL. Auth header: `Authorization: Bearer <SONAR_TOKEN>`.
- Endpoints (check parameters at https://sonarcloud.io/web_api):

```text
GET /api/issues/search?componentKeys=<key>&resolved=false&ps=500&p=<page>
GET /api/issues/search?componentKeys=<key>&pullRequest=<n>&resolved=false&ps=100
GET /api/hotspots/search?projectKey=<key>&status=TO_REVIEW&ps=500&p=<page>
GET /api/measures/component?component=<key>&metricKeys=bugs,vulnerabilities,code_smells,coverage,security_hotspots
GET /api/measures/component_tree?component=<key>&metricKeys=coverage,uncovered_lines&qualifiers=FIL&ps=500&p=<page>
GET /api/qualitygates/project_status?projectKey=<key>&pullRequest=<n>     (omit pullRequest for main)
GET /api/rules/show?key=<rule>&organization=<org>
```

- Paging: `p` and `ps` (max 500), stop when `p * ps >= paging.total`. Component keys look like
  `<projectKey>:<path/to/file.py>`: strip everything up to the first `:` for the file path. Issues carry
  `key`, `rule`, `severity`, `message`, `component`, `textRange.startLine/endLine`, and `type` and/or
  `impacts` (software qualities SECURITY, RELIABILITY, MAINTAINABILITY): handle both.
- **Coverage needs CI-based analysis.** Automatic analysis can't import coverage, so both projects switch to
  CI-based analysis (Administration → Analysis Method → automatic off) with a GitHub Actions scan step.
  Python: `sonar.python.coverage.reportPaths=coverage.xml`. TypeScript: `sonar.javascript.lcov.reportPaths=
  coverage/lcov.info`.
- **Quality gate:** the default "Sonar way" gate checks new code, including at least 80% coverage, little
  duplication, A ratings, and all security hotspots reviewed. Hotspots are reviewed by a person in the UI.
- **Branch protection** on the target's `main`: require a PR, require the `tests` job and the SonarQube check.
  The SonarQube check name appears in GitHub's list after the first analysed PR.
- `night-crew`'s `sonar-project.properties`: `sonar.sources=src`, `sonar.tests=tests`,
  `sonar.exclusions=runs/**,prompts/**,docs/**`.

### 11.3 GitHub CLI

Every call passes `--repo {{TARGET_REPO}}`. Check exact flags with `gh <cmd> --help` for the installed version.

```text
gh pr list   --repo R --head <branch> --state all --json number,state,url
gh pr create --repo R --base main --head <branch> --title "<title>" --body-file <file>
gh pr checks <n> --repo R                      (poll; parse the output or --json if available)
gh pr merge  <n> --repo R --squash --delete-branch
gh pr close  <n> --repo R --comment "<reason>" --delete-branch
gh auth status
```

### 11.4 Omega (Future AGI's agent framework)

Node.js ≥ 22.18. CLI: `npm i -g @future-agi/omega` (`omega --version`, `omega doctor --json`). Libraries:
`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`; agent harness
`@future-agi/omega-agent-harness`. Models are `vendor:model` strings (e.g. `google:<model>`,
`openai:<model>`), keys from env or `omega login <vendor> --api-key --key <key>`. Versions move fast (docs say
1.0.1, npm showed 1.4.0 on Dec 16): **pin exact versions** in `package.json`.

| Need | Omega piece | Read |
| --- | --- | --- |
| Five roles in one team | crews/societies (`createOmega`, `defineCrew`, tasks with `context`) | `docs/public-docs/orchestration/society.md`; recipes 45 to 51, especially 46 (planner, solver, verifier) |
| Crash-safe steps per item | durable runs: `DurableRunController`, `FileDurableRunStore`, `DurableRunWorker`, or `omega run --durable --queued` + `omega worker` | `concepts/durability.md`, `orchestration/durable-runs.md`; recipes 39 (crash-safe workflow, SIGKILL drill), 40 |
| Retries and a skip list | fair work queue: leases, priorities, retries, dead-letter | recipe 43 |
| Tirion as a supervised process | `CommandSubagentRunner`, `SubagentSupervisor`, `omega workers` | recipes 52 (supervise CLI subagents), 53 |
| Spending limit | shared USD budget across a team | `production/cost-and-budgets.md` |
| Never ask a person | fail-closed approval policies | `components/approvals-and-hitl.md` |
| Tests without real models | testing stand-ins, keyless scripted provider | getting-started tutorial, README |
| Trace for judges | `OMEGA_TRACE_FILE=runs/<run-id>/omega-trace.jsonl`; local Studio `omega dev` on 127.0.0.1:4191 for the demo | getting-started tutorial; recipe 57 |

Durability caveats from the docs: a run is saved after tool turns; a stale run is recovered after
`recoverStaleAfterMs` and continues after the latest saved tool turn; recovery resends the in-flight model turn,
so a remote effect in that turn can repeat; a journaled call recorded as started but not succeeded is not re-run
and fails the run as "indeterminate" (check the effect, then continue under a new run id); a checkpoint holds at
most 1 MiB of JSON; the runtime does not resume agent processes by itself. Hence section 7.

---

## 12. CLI and npm scripts

| Script | Does |
| --- | --- |
| `npm run typecheck` / `lint` / `test` | tsc --noEmit / ESLint / vitest with coverage |
| `npm run scout` | read-only scan; prints top 20 queued items and totals |
| `npm run crew -- [--hours N] [--max-items N] [--dry-run] [--new-run]` | start or resume a run |
| `npm run crew:dry` | `crew --dry-run --max-items 3`: everything except push, PR and merge |
| `npm run report -- [run-id]` | (re)write the morning report |
| `npm run log:check -- runs/<run-id>` | section 8.4 |
| `npm run plug-test -- [--kills 3] [--minutes 30]` | restart drill (step 11); makes real PRs |
| `npm run replay -- <run-id>` | write `REPLAY.html`, the night as a page that plays the log (section 8.3) |
| `npm run site -- <run-id> --plug <run-id>` | write `index.html`, the front page as a terminal session, from `runs/<run-id>/REPLAY.html` and the plug run's log (section 8.3); never reads `state/` |
| `npm run secret-scan` | fail if `runs/` contains anything token-like |
| `npm run requeue -- <id>...` | another try for SKIPPED or NEEDS_PERSON items (section 5.1); all ids or none |
| `npm run verifier:eval -- [--repeat n] [--group name] [--rpm n] [--json file]` | score the real Verifier model on `docs/eval/verifier-cases.json` (costs model calls, nothing else) |

---

## 13. Testing strategy

- Unit tests with fakes for `exec` (git, gh, tirion, python), HTTP (SonarQube) and models (Omega stand-ins).
- Reconciler table tests: for every state in section 6, fake what git and GitHub report and assert the resumed
  step; merged items are never touched.
- `crew:dry` against the real target as the integration test.
- `plug-test` against the real crew: kills the whole process group at random moments, restarts, and checks the
  log (no double merges, no repeated successful steps).
- Coverage of new code ≥ 80% (the quality gate checks it).

---

## 14. Open questions for step S1

Claude Code resolves these on Day 1 and writes the answers to `docs/OMEGA_NOTES.md`:

1. Exact Omega package names, versions to pin, and API names for: team/roles, durable per-item workflow with a
   file store, work queue, supervised CLI worker, budget, approval policy, tracing, testing stand-ins.
   (Clone https://github.com/future-agi/omega to `../omega-src` and read the cookbook recipes in section 11.4.)
2. Tirion `--access` level and saved permission rules so that, in the target folder, Tirion can edit files and
   run `pytest` without asking (https://www.tirioncode.com/docs/access/). Test with a harmless brief.
3. `gh pr checks` flags available in the installed `gh` (`--json`, `--watch`, `--required`).
4. The SonarQube check's name on PRs (for branch protection).
5. The model provider and model ids for the Planner, verifier and Reporter, and cost per call.
6. The SonarQube Cloud host for your organization's region.
