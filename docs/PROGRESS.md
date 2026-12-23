# Night Crew: progress

Claude Code reads this first in every session and updates it after every step. Tick a box only when the step's
"done when" check in `docs/BUILD_PLAN.md` has passed.

## Project facts

Fill these in tonight (P0.4). Claude Code replaces each `{{PLACEHOLDER}}` in a prompt with the value here.
Never put a token or key in this table.

| Placeholder | Value | Notes |
| --- | --- | --- |
| `{{GITHUB_USER}}` | ishan5608 | |
| `{{NIGHTCREW_REPO}}` | ishan5608/night-crew | created after 12:01 AM on Dec 17 |
| `{{UPSTREAM_REPO}}` | mahmoud/boltons | owner/repo of the original project |
| `{{UPSTREAM_NAME}}` | boltons | its name, for credits |
| `{{TARGET_REPO}}` | ishan5608/boltons-nightcrew | your copy, e.g. ishan5608/<repo>-nightcrew |
| `{{TARGET_DIR}}` | /home/mori_56/hackathon/nightshift-2026/nightcrew-target | absolute path of the local copy |
| `{{TARGET_PYTHON}}` | /home/mori_56/hackathon/nightshift-2026/nightcrew-target/.venv/bin/python | absolute path of the copy's virtualenv Python |
| `{{TARGET_PACKAGE_DIR}}` | boltons | folder that holds the library code |
| `{{TARGET_TEST_DIR}}` | tests | folder that holds the tests |
| `{{PYTHON_VERSION}}` | 3.12 | e.g. 3.11 |
| `{{SONAR_REGION}}` | eu | eu or us |
| `{{SONAR_HOST}}` | https://sonarcloud.io | change if your organization is in the US region |
| `{{SONAR_ORG}}` | ishan5608| organization key |
| `{{SONAR_PROJECT_NIGHTCREW}}` | ishan5608_night-crew | project key for night-crew (after S0) |
| `{{SONAR_PROJECT_TARGET}}` | ishan5608_boltons-nightcrew | project key for the target copy |
| `{{SONAR_CHECK_NAME}}` | SonarCloud Code Analysis | the SonarQube check's name on PRs (after Y2) |
| `{{PROVIDER}}` | google | model provider for Omega, e.g. google, openai, openrouter |
| `{{MODEL_PLANNER}}` | google:gemini-3.5-flash-lite | `vendor:model`, a cheap model |
| `{{MODEL_VERIFIER}}` | google:gemini-3.5-flash-lite | `vendor:model` |
| `{{MODEL_REPORTER}}` | google:gemini-3.5-flash | `vendor:model` |
| `{{BUDGET_USD}}` | 40 | set after M1 from `docs/MEASUREMENTS.md` |
| `{{TIMEZONE}}` | Asia/Kolkata | |
| `{{OMEGA_VERSION}}` | | filled in by Claude Code in S1 |

## Checklist

### Phase 0 · Wed Dec 16 (tonight)
- [x] P0.1 [YOU] Accounts (WeMakeDevs, `gh` login, SonarQube org `ishan5608` (EU) + user token, Gemini key, Omega starred (checked Dec 17); no Anthropic cap needed on the $0 Gemini plan; Discord not checked)
- [x] P0.2 [YOU] Installs (checked Dec 16: Node 22.23, Omega 1.3.0, Tirion 0.4.0.980, Python 3.12, git, gh, jq 1.7, Claude Code)
- [x] P0.3 [YOU, CC helps] Pick and prepare the target repo (boltons; its SonarQube import moved to S0)
- [x] P0.4 [YOU] Fill in Project facts (every row fillable before the hackathon; the rest are filled in S0, S1, Y2 and M1)

### Day 1 · Thu Dec 17
- [x] S0 [YOU] Create the repo, add the kit, import **both** repos into SonarQube (night-crew + boltons-nightcrew), `/config vortex` (Vortex dropped: organizers confirmed it isn't needed, Dec 17)
- [x] S1 [CC] Verify tools, read Omega docs, write `docs/OMEGA_NOTES.md` (Dec 17; plus `docs/TARGET_NOTES.md`; prompts 01, 04, 07, 09 updated)
- [x] 01 [TIRION] Scaffold and CI
- [x] Y1 [YOU] night-crew: CI-based analysis, `SONAR_TOKEN` secret, gate green (secret set 00:58 IST; automatic analysis off 17:35 IST; CI scan + gate **Passed** 17:45 IST; `.env` created and checked 19:10 IST: SonarQube token valid, Gemini key works)
- [x] T1 [TIRION] Target repo CI with coverage
- [x] Y2 [YOU] Target: CI-based analysis, secret, branch protection (secret 00:59 IST; automatic analysis off 17:55 IST; probe PR #1 registered checks `tests` + `SonarCloud Code Analysis`; main protected ~18:10 IST, admins included; PR #1 closed unmerged. The "failing test can't merge" half gets checked at M1)
- [x] 02 [TIRION] State store and run log
- [x] 03 [TIRION] SonarQube client and Scout (`npm run scout` lists 60+ items) (live: 144 queued + 8 needing a person)
- [ ] H1 [YOU] Review new hotspots on night-crew (none so far: 0 to review after step 03; recheck after each step)

### Day 2 · Fri Dec 18
- [x] 04 [TIRION] Tirion wrapper
- [x] A1 [CC + YOU] Tirion access check in the target folder (done early Dec 17: `--access auto` + `fail-on-ask` works; sandbox blocks sockets; see OMEGA_NOTES §4)
- [x] 05 [TIRION] git and GitHub helpers, Builder
- [x] 06 [TIRION] Gatekeeper and the simple runner
- [x] M1 [YOU + CC] First real fixes, manual restart, `docs/MEASUREMENTS.md` (done; budget agreed: $40 estimated Tirion spend per run, Claude-plan covered: 6 merged PRs #2–#7, no help, no item redone after a SIGKILL mid-Tirion)

### Day 3 · Sat Dec 19
- [x] 07 [TIRION] Planner and verifier
- [x] 08 [TIRION] Coverage items
- [x] 09 [TIRION] The crew on Omega
- [x] 10 [TIRION] Reporter and morning report
- [x] R1 [YOU] Rehearsal run, 2 to 3 hours (run `2026-12-18-1906`, 1 h 37 min, stopped by `--max-items 30`: 24 merged, 5 skipped, 1 left open, no crash, Sonnet 5.5 medium)

### Day 4 · Sun Dec 20
- [x] LR [CC] `/log-review` of the rehearsal (Dec 18; `log:check` doesn't exist until step 12, so the review was done by hand)
- [x] F1 [TIRION] `prompts/fix-2026-12-18-1906-gh-transient.md`: retry network blips; don't drop an item mid-flight (NC-015, PR #10) **(would stop a 6 h run)** (Dec 18: session `sess_257bcfbc277b53f4` + fix1 after review (merge-after-lost-response, createPr reuse, strict transient check, STOP in ≤60 s, 20-min clock), Opus 5.5 medium, ~$4.55 est., 394 tests, gate **Passed**, new coverage 94.6%)
- [x] F2 [TIRION] `prompts/fix-2026-12-18-1906-stale-items.md`: re-check the SonarQube issue after a same-file merge (NC-039, NC-019, NC-033; 8 wasted Tirion calls) (Dec 18: session `sess_6b7e2d9db5e25468` + fix1 after review (REWORK not refreshed, unchanged = normal failure, analysis matched by merge SHA, gh `mergedAt`, `--max-items` counts worked items). Fix1 hit the Claude plan's 5-hour quota near the end; all 5 fixes landed and passed; **missing: a test for `--max-items 1` with a held first item**. Opus 5.5 medium, ~$5.12 est., 418 tests, gate **Passed**, new coverage 94.7%)
- [x] F3 [TIRION] `prompts/fix-2026-12-18-1906-rework-briefs.md`: gate reason + line budget + no-duplication in briefs; tests allowed on a coverage failure (NC-022, NC-011, NC-056; main Red twice) (Dec 19 00:48 IST: session `sess_1684dc317016beef`, no fix round, Opus 5.5 medium, ~$1.81 est., 429 tests, gate **Passed**, new coverage 94.7%. Real SonarQube PR-gate response checked against the code. Reviewer nits, to add to step 12: write the rework brief atomically in `allowTestsInBrief`; log a warn with the item id when `prConditions`/`prIssues` fail; cap testDir lines on non-coverage items)
- [x] F4 [TIRION] `prompts/fix-2026-12-18-1906-report.md`: report main's Red periods, correct advice per skip reason (Dec 22: session `sess_14d5436489d7139d` + 1 fix round, ~$9.31 est., 784 tests. Failures now come right after the headline; the merged count says how many SonarQube confirmed; advice comes from code and quotes Tirion's note. The fix round also closed the three points of the F8 review)
- [x] 11 [TIRION] Restart drill (Dec 19 01:17 IST: session `sess_a0f6427c17d34350` + fix1 (attempt cap on cut runs, onStderr can't crash run(), plug-test cleans up on Ctrl+C and refuses a live lock, exec.ts group-kill tests), Opus 5.5 medium, ~$7.63 est., 475 tests, gate **Passed**, new coverage 94.5%, 0 hotspots. Also fixed M1's two gaps: "Stopped at" before the first heartbeat, killed Tirion session id recorded. Note: a kill during a REWORK skips the item, same as a failed rework)
- [x] 12 [TIRION] Guardrails and log checker (Dec 19 ~01:35 IST: session `sess_740e36358df6e8d4`, no fix round, Opus 5.5 medium, ~$3.96 est., 521 tests, reviewer READY. `log:check` PASS on R1 with `--min-hours 1`; `secret-scan` clean. CI first failed at checkout (GitHub 503 outage, 01:37 IST); green on the next push efdb582, gate **Passed**, new coverage 94.8%, 0 hotspots. Minor follow-ups from review: log:check should count the crew's cut-attempt `skipped` and sort by time; retry `gh auth status` in preflight; count the queue after reconcile)
- [x] PT [YOU] `npm run plug-test` passes 5 times in a row (Dec 21, Opus 5.5 medium: runs 2026-12-21-1628, -1655, -1726, -1755, -1821; all PASS, 3 kills each, every resume within ~1 min)
- [x] OR [YOU] Official run, 7 to 8 hours (run `2026-12-21-2201`, 22:01 to 05:01 IST, 7.0 h, 44 merged, no restarts, tag `run-1`)

### Day 5 · Mon Dec 21
- [x] [CC] `log:check` and `secret-scan` on the official run; commit `runs/<run-id>/` (Dec 22: PASS, clean, 8254d56)
- [x] [CC] `/log-review` of the official run (Dec 22, see "Dec 22: official run review")
- [x] F5 [TIRION, target repo] `prompts/fix-2026-12-21-2201-restore-update-params.md`: undo two public parameter renames that broke `update()` (PR #97, #122) **(do first: a real regression)** (Dec 22: session `sess_134e792bd691c629` + 2 fix rounds for the duplication gate, ~$0.99 est.; **PR #146 merged Dec 23** as `c22dd02` with the user's OK, 777 tests pass on `main`)
- [x] F6 [TIRION] `prompts/fix-2026-12-21-2201-public-api-guard.md`: block any fix that changes a public signature (Dec 22: session `sess_9bae390eb4538bc1` + 2 fix rounds, ~$6.24 est., 624 tests, gate **Passed**. Checked: the replay of 129 merges flags only #97 and #122; 490 of 490 renamed public parameters are caught, 0 false alarms on 170 private ones. CI failed once because a test used this laptop's config; `AGENTS.md` now forbids that)
- [x] F7 [TIRION] `prompts/fix-2026-12-21-2201-verifier-context.md`: the Verifier reads the finding and Tirion's notes (Dec 22: session `sess_323a6432859366cf` + 1 fix round, ~$8.96 est., 693 tests. **Measured with `npm run verifier:eval`, 29 cases × 3: 46 → 70 of 87 right, wrong rejections 22 → 3**; results in `docs/eval/`. Killed before each of 25 operations: always NEEDS_PERSON with one closed PR)
- [x] F8 [TIRION] `prompts/fix-2026-12-21-2201-partial-groups.md`: fix every finding of a group, requeue leftovers (11 items, 18 findings), new `npm run requeue` (Dec 22: session `sess_a5d29ac66579bd07`, ~$4.53 est., 725 tests. Checked on a copy of the real state with live SonarQube: 19 merged items and 26 open findings → 17 queued, 3 for a person; the 8 wrongly rejected fixes can be requeued. **The queue was empty after the official run**; with `coverage.fileThreshold` 95 it has 28 items)
- [x] F9 [TIRION] `prompts/fix-2026-12-22-waits-and-report.md`: no needless 20-minute waits after a person merges a PR, true bar heights in the report, a second model for the report's wording (Dec 22: session `sess_b7d48856789e0c1b` + 1 fix round, ~$7.14 est., 827 tests, gate **Passed**, coverage 95.7%. The fix round: "What changed" now comes from Tirion's notes. The night's report had claimed "Handled empty except clause properly" for PR #100, which removed a useless try/except)
- [x] 13 [TIRION] `prompts/13-replay.md`: a page that plays the night from the real log (Dec 22: session `sess_327788885b59e7b6` + 1 fix round, ~$10.10 est., 896 tests, gate **Passed**. The fix round closed 11 points of the review of F4 and F9: the report is on disk before any model is asked, and it counts restarts right)
- [x] F10 [TIRION] `prompts/fix-2026-12-22-report-keeps-log.md`: `npm run report` no longer writes to the run's log (Dec 22: session `sess_9affce5e840140a5`, ~$0.74 est., 902 tests. Found when I wrote the official report again: `log:check` then saw a 6.5-hour gap. The log was restored from git and is unchanged)
- [x] F11 [TIRION] `prompts/fix-2026-12-23-report-handover.md`: the morning report as a real handover: a greeting with "Your turn", merged fixes that changed the public API first, disagreements in one table, merged fixes folded (Dec 23: session `sess_3008de25ca580298`, ~$3.72 est., 929 tests). The official report was written again from the same log; the original is kept
- [x] F12 [TIRION] `prompts/fix-2026-12-23-pages.md`: front page and links for GitHub Pages, https://ishan5608.github.io/night-crew/ (Dec 23: session `sess_4507aa7fc9e59dee`, ~$0.40 est.; Pages turned on with the user's OK)
- [x] UI [TIRION] `docs/DESIGN.md`, `prompts/ui-1-replay.md` to `ui-5-gate.md`: the public pages as one terminal (Dec 23, PR #1, 1,087 tests). Sessions: replay `sess_3839a6abb352f172` ~$3.72, report `sess_ea75dd316bf2818a` ~$6.05, shell `sess_b2794fbe8749dd79` ~$6.71, polish `sess_63b6010cc497ae88` ~$5.30, gate and phone `sess_b07c47afd06965c6` ~$0.69 (est.). Asked for Opus 5.6 each time; it answered only the first, the service answered the others with 5.5 (the commit messages say 5.6). SonarQube stopped the PR once (S7727), then passed
- [x] [TIRION] Morning report polish (F4)
- [x] [CC] README draft
- [ ] [YOU] Backup run

### Day 6 · Tue Dec 22
- [x] [FILM] Small feature built live in Tirion for the video (Dec 23, 00:38 IST: "What it fixed, by rule" in the morning report, session `sess_5505d2893385dcfb`, ~$0.81 est., Tirion 0.6.0.998; commit `41b7648`, gate passed)
- [x] [YOU] Record, edit and upload the demo video (Dec 23: https://youtu.be/CKRPV4Kg9EE, unlisted, 2:56, with the new pages; the first version was https://youtu.be/DqeYinEVyM8)
- [x] [CC] Finish the README (Dec 22)
- [x] [CC] Draft posts (`docs/SOCIAL_POSTS.md`) · posted on X and LinkedIn on Dec 23 with the user's OK

### Day 7 · Wed Dec 23
- [ ] [CC] Final checks
- [x] [YOU] Submit by 6 PM IST (Dec 23, 03:11 IST; edited since, editable until 23:59)
- [x] [YOU] Feedback form (part of the submission)

## Step log

| Step | Date | Tirion session ids | Cost (USD) | Gate | Notes |
| --- | --- | --- | --- | --- | --- |
| S1 | Dec 17 | probe `sess_cbe2d53a2d7f27ea` (A1) | 0 (Claude plan, estimate only) | n/a (docs only) | Omega 1.4.2 verified, OMEGA_NOTES + TARGET_NOTES written, prompts 01/04/07/09 updated |
| 01 | Dec 17 | `sess_d4a08f91ee155330` (+ fix1 CI action versions, fix2 SonarQube S4036) | 2.13 (Claude plan, estimate) | **Passed** (new code: coverage 92.6%, 0 issues) | Vortex unavailable (free plan). SonarQube found S4036 in exec.ts; Tirion fixed it in the same session |
| T1 | Dec 17 | `sess_c91252264c3aba68` | 0.32 (Claude plan, estimate) | target main **OK** (coverage 75.4% imported) | target commit `7986291`: ci.yml (tests + coverage + scan), sonar.python.version 3.7–3.14, publish.yml disabled, tests.yaml kept. 621 tests pass outside Tirion's sandbox |
| 02 | Dec 17 | `sess_c6ee1c6deca4ada1` | 1.16 (Claude plan, estimate) | **Passed** first try (new code: coverage 95.1%, 0 issues, 0 hotspots) | commit `c5a90d0`, no fix rounds. Reviewed: SPEC 6 transitions incl. reality-check arrows, fsync+rename atomic write, sync masked log appends |
| 03 | Dec 17 | `sess_5dea5074353b65eb` (+ fix1 SPEC 5.2 kind order and CLI output, fix2 four S8786 regexes) | 2.95 (Claude plan, estimate) | **Passed**, 0 issues after fix2 (new coverage 93.8%) | Live scout of the target, read-only: 144 queued (83 smell, 40 complexity, 15 coverage, 5 bug, 1 security) + 8 NEEDS_PERSON. Token optional (anonymous reads work on public projects) |
| 04 | Dec 17 | `sess_a5f759c014bdfd16` (+ fix1 S8786 trimEnd) | 0.87 (Claude plan, estimate) | **Passed**, 0 issues (new coverage 93.9%) | Prompt updated first with Tirion's real result JSON (outcome object, usage.turn.estimated_usd_micros). 148 tests, tirion.ts 100% lines |
| 05 | Dec 17 | `sess_d91a293ffb7a6655` (+ fix1 reuse the Planner's brief, fix2 S8786) | 3.88 (Claude plan, estimate) | **Passed**, 0 issues (new coverage 94.6%) | Prompt tightened first: briefConstraints in config, untracked files in rule checks and staging, absolute brief path. 212 tests. Checked: --repo on every gh call, upstream refused, cleanup only in targetDir; `gh pr checks --json name,state,bucket` works on gh 2.107. AGENTS.md now bans S8786-style regexes |
| 06 | Dec 17 | `sess_bbb707d5a13225d4` | 3.29 (Claude plan, estimate) | **Passed** first try, 0 issues (new coverage 94.3%) | Prompt tightened first: `gh pr checks --required` (verified on gh 2.107), gate_warning for non-required checks such as the 3.7–3.14 matrix, rule text via sonar.ruleDetails, minimal preflight. Merge only when required checks pass and the SonarQube gate is OK; 257 tests |
| 07 | Dec 17 | `sess_e40fab1aac662e96` | 3.10 (Claude plan, estimate) | **Passed** first try, 0 issues (new coverage 94.5%) | Before Tirion: live Gemini call through Omega's runAgent verified the pattern (zod output, promptCaching false, usage tokens). After: the live Planner wrote NC-011's brief with Gemini in 8 s, no fallback, naming the function. 288 tests. budgetSpentUsd gap fixed |
| 08 | Dec 17 | `sess_bfc146445c09d257` (+ fix1 .gitignore anchoring) | 2.44 (Claude plan, estimate) | **Passed**, 0 issues (new coverage 94.6%) | Review caught `coverage/` in .gitignore hiding tests/fixtures/coverage/ (CI would have failed). 314 tests. Live baseline on the target: 30 files in 3.7 s, matches SonarQube per file (excutils 42.2, fileutils 59.3, urlutils 61.2, mboxutils 0, setutils 72.8), branch restored |
| 09 | Dec 17–18 | `sess_6db296fe8d1141d0` (Part A, Part B, B2 after quota) | 8.22 (Claude plan, estimate) | **Passed**, 0 issues (new coverage 94.7%) | All 30 Omega APIs checked in 1.4.2 first; prompt split into A/B with an M1 parity list. Live dry runs: Gemini brief, Tirion refactor of NC-037 (3 private helpers), checkpoint finished at superstep 9, omega-trace.jsonl written. Part B hit the Claude plan quota; added `quota` handling. Fixed: failed attempts didn't retry within a run. 343 tests |
| 10 | Dec 18 | `sess_79becc80ee1effa2` (+ fix1 reporter timeout and per-item words) | 6.45 (Claude plan, estimate) | **Passed**, 0 issues (new coverage 94.5%) | Prompt first: one batched Flash call, quota/dry-run/omega facts, the 3.8/3.9 note once, an HTML dashboard, an optional Discord summary (off). Live report for run 2026-12-17-2333 first fell back to template text (thinking model > 60 s idle limit); fixed with reasoningEffort low + 240 s, then real model text in 16 s. 377 tests |

## Runs

| Run id | Hours | Merged | Skipped | Needs a person | Restarts | log:check | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-12-18-1906 (R1) | 1.6 | 24 (#8–#34) | 5 | 0 | 0 | n/a (step 12) | Sonnet 5.5 medium, ~$2.62 est., ~3 min/item. NC-015 PR #10 passed the gate but is still open (gh network error). Main gate Red twice on duplication, Green at the end |
| 2026-12-21-2201 (official) | 7.0 | 44 (#95–#145) | 14 (8 tried, 6 already fixed by another merge) | 0 | 0 | PASS, longest gap 1.0 min | Open issues 260 → 187, coverage 88.8%, gate OK. $7.02 est. Fixing took 6.0 h, then 1.0 h idle rescanning. Opus 5.5 medium requested; the plan served Opus 5.6 from 01:25 |

## Notes and decisions

- **Dec 16 · Target repo: boltons** (mahmoud/boltons, BSD-3-Clause). Picked from 7 measured candidates
  (`../../candidates-results/COMPARISON.md`): 621 tests in ~5 s, 75% coverage, about 590 estimated findings. Local copy at
  `{{TARGET_DIR}}` with full history, no `origin` remote to upstream, default branch renamed `master` → `main`,
  and a credit line added to the README (commit `39d8f89`). Pushed Dec 16 to https://github.com/ishan5608/boltons-nightcrew (public, not a fork, default branch `main`, no tags).
- Target constraints for prompts: boltons declares `requires-python >=3.7`, so fixes must stay 3.7-compatible (no walrus,
  no `match`, no 3.9+ generics). About 230 of the estimated findings are TODO comments, which the Planner should skip.
- The copy's existing `.github/workflows/tests.yaml` triggers on pushes to `master` (now `main`), and `publish.yml` runs on
  version tags (PyPI). Step T1 replaces the CI; never push tags to the target.
- **Dec 16 · SonarQube:** org `ishan5608`, EU host (checked on sonarcloud.io). The target's SonarQube import moved from
  P0.3 to S0, so both SonarQube projects are created after 12:01 AM on Dec 17 (rule 02). `{{SONAR_PROJECT_TARGET}}` is
  needed from step 01 on, so fill it in during S0.
- **Dec 16 · Omega models (restored Dec 17):** the user chose the **Gemini free tier** ($0) for Omega; Tirion stays on
  the Claude plan. Planner and Verifier use `google:gemini-3.5-flash-lite` (15 requests/min, 500/day); Reporter uses
  `google:gemini-3.5-flash`, which is served by 3.6 Flash (5 requests/min, **20/day**), so only 1–3 batched calls a
  night. Both returned 200 on the user's key; the 2.5 models return 404. Details, the `prompt_cache_key` bug,
  `GEMINI_API_KEY` and the call caps: `docs/OMEGA_NOTES.md` section 3. (These rows and notes were lost on Dec 17 when
  an older copy of this file overwrote the newer one, and were restored from OMEGA_NOTES and the decision log.)
- **Dec 17, 00:02 IST · Target imported into SonarQube** (`ishan5608_boltons-nightcrew`, automatic analysis, after the 00:01
  start). First scan: **22 open issues** (13 bugs, 6 vulnerabilities, 3 code smells), 0 hotspots, gate `NONE` (no new code yet).
  Cause: the org's default Python profile is **Sonar way core** (314 rules), which has none of the maintainability rules
  (S3776 complexity, S1192, S1481, S125, S1066, S1172, S117, ...). **Fix (YOU, SonarQube UI):** boltons-nightcrew →
  Administration → Quality Profiles → Python → **Sonar way comprehensive** (497 rules; Sonar way extended = 350 adds S3776, S1192
  and S5754 only). It applies from the next analysis (the next push to `main`, or T1's CI run). Then re-count: Scout needs 60+.
  This changes only the target's rule set, never night-crew's quality gate (rule 05).
  Suggested `skipRules` with comprehensive: `python:S1135` (TODO comments) and `python:S1542` (renaming public functions
  breaks boltons' API).
- **Dec 17 · S0 progress:** repo `ishan5608/night-crew` created 00:09:49 IST with the kit (commit `316cabf`). SonarQube imported it
  automatically as `ishan5608_night-crew` (first analysis 00:10 IST, docs only, gate `NONE`). Its TypeScript rules stay on the
  org default (Sonar way core); the quality gate is the default "Sonar way" and is never changed (rule 05).
- **Dec 17 · Target rules:** the free plan only allows the org default per project, so the **org's Python default** was set to
  **Sonar way comprehensive** (00:21 IST). It also applies to the user's other Python projects (Billbo, staleguard,
  Course_Forge, ecosort) at their next scan; issues from new rules are backdated, so their new-code gates aren't affected.
  Re-scan triggered with an empty commit `ba6e14f` on boltons-nightcrew.
- **Dec 17, 00:22 IST · Target re-scan with Sonar way comprehensive:** **339 open issues** (320 smells, 13 bugs,
  6 vulnerabilities), 0 hotspots. Top rules: S1135 TODO 77 · S3626 redundant jump 58 · S3776 cognitive complexity 41 ·
  S1172 unused parameter 12 · S9073 11 · S3415 10 · S117 local naming 10 · S125 commented-out code 9 · S1481 unused local 9 ·
  S1192 duplicated string 8 · S1940 inverted boolean 8 · S4144 duplicate function 7. After skips that's ~250 workable items,
  several nights of work. Suggested `skipRules`: `python:S1135` (TODOs aren't safe to "fix"), `python:S1172` (removing parameters
  changes boltons' public API), `python:S1542` (renaming public functions). S3776 refactors are the most demo-worthy Tirion work.
- **Dec 17, 00:25 IST · Vortex blocked:** Tirion `/config vortex` signed in and saved the connection (org `ishan5608`), then
  stopped with "Vortex is not enabled for organization 'ishan5608'". Sonar's docs: Vortex needs **a separate subscription on
  an Enterprise or annual Team plan**; it's "Not available" on Free, and the only path is Sonar sales (no toggle; the org's AI
  capabilities page only has Hunter Agent). The hackathon page assumes it works on a free org, so **ask the organizers (WeMakeDevs
  Discord, Tirion channel) whether participants' orgs get Vortex**. Until then, Tirion runs without it ("prompts go ahead
  without it"). The crew's SonarQube gate is unaffected: CI analysis + PR gate via the Web API don't need Vortex. Note that
  CLAUDE.md's `tirion vortex status` rule would stop step 01; S1 (research only) can go ahead now.
- **Dec 17, 00:42 IST · Vortex answer:** the Tirion team (AbbasNS, https://github.com/tirioncode/tirion/discussions/4, Dec 15) says
  **Vortex won't be available for the hackathon** without a paid subscription; "Tirion works normally without it". The suggested
  free-plan route is the **hosted SonarQube MCP server** in Tirion, e.g. `tirion mcp add sonarqube_ci --user --transport http --url
  <hosted MCP URL for the org's region> --bearer-token-env-var SONARQUBE_TOKEN --http-header SONARQUBE_ORG=ishan5608 --enabled-tool
  get_project_quality_gate_status --enabled-tool search_sonar_issues_in_projects --required`, plus one `allow` rule per tool,
  `MCP(mcp__sonarqube_ci__<tool>)`, so headless `fail-on-ask` runs work. (The thread's example URL is the US one; check the EU URL.)
  Reply posted (by Claude, with the user's OK) in WeMakeDevs Discord → Night Shift → #questions thread "Night Shift: quality gate,
  Vortex on free plan, spec origin", asking the organizers to confirm Tirion + SonarQube MCP + CI analysis on a free org is OK and
  which gate is "the event's gate". **To do:** replace CLAUDE.md's `tirion vortex status` precondition with the MCP check.
- **Dec 17 · Decision:** wait for the organizers' reply in the Discord thread before setting up the SonarQube MCP server or
  changing CLAUDE.md's Vortex precondition. Meanwhile S1 (research and `docs/OMEGA_NOTES.md`, no Tirion) can go ahead. Step 01
  waits for this decision.

### Dec 18: Claude plan budget and the new schedule

- Tirion runs on the user's Claude **Pro** plan, shared with Claude Code. 19% of the weekly limit was left on Dec 18;
  it resets **Mon Dec 21, 08:30 IST**.
- Until the reset, Tirion uses **Sonnet 5.5 at medium effort** (`config/crew.config.json` → `tirion.command`) for the
  rehearsal (R1) and the build steps 11 and 12. Claude Code works at medium effort, not max.
- The **official run (OR) moves to the night of Dec 21–22**, after the reset, with **Opus 5.5** as the driver: set
  `tirion.command` to `["tirion","--build-base-model","claude-opus-5-5","--reasoning-effort","medium"]` before it.
  Dec 22–23 is for the README, video and submission (deadline Dec 23, 18:00 IST).
- Google AI Plus can't power Tirion (no Google subscription sign-in), and Copilot is the Free tier (200 chat
  requests, 0 premium), so neither is a backup.

### Dec 19: resume plan for "continue" (after the weekly reset, Mon Dec 21 08:30 IST)

- User's decision (Dec 19, ~01:55 IST): **every remaining Tirion task runs on Opus 5.5 at medium effort**, including PT
  and the official run. When the user types "continue": (1) set `config/crew.config.json` `tirion.command` to
  `["tirion","--build-base-model","claude-opus-5-5","--reasoning-effort","medium"]` and commit; (2) any build or fix
  steps also use `--build-base-model claude-opus-5-5 --reasoning-effort medium`; (3) run PT (`npm run plug-test` 5 times,
  stop at the first FAIL); (4) then prepare the OR checklist.
- PT attempt 1 was stopped by the user on Dec 19 at 01:48 IST (low usage left): run `2026-12-19-0147` is unfinished
  (NC-062 cut in Tirion attempt 1), and `state/crew.lock` names a dead pid. Plug-test's `--new-run` closes the run.
- Optional before OR: F4 (morning report) and the step-12 review follow-ups.

- **Dec 21 · Ollama checked as a Gemini replacement: not used.** Omega supports Ollama (`createOllamaChatProvider` or
  `chatCompletionsModel` with a `baseUrl`). WSL has no GPU (12 cores, 11 GB RAM). `qwen3.5:9b` returned valid brief JSON,
  but took 126 s cold (55 s load, 34 s prompt, 36 s output at 3.8 tok/s), so about 70 s warm per call versus about 8 s
  on Gemini. R1 made 64 model calls for 30 items, which would add roughly an hour a night. `glm-5.3-flash:cloud` needs
  paid Ollama credits. Gemini stays; qwen3.5:9b could be a fallback provider later (needs a Tirion step).

## Vortex switch-back list (resolved Dec 17: Vortex not needed, nothing to switch back)

Decided Dec 17 (user): build without Vortex rather than wait for the organizers. Nothing built in the meantime
needs redoing: CI analysis and the quality gate check the whole codebase on every push, and Vortex or MCP only adds
checks inside Tirion. When the organizers reply:

- **If they say the hosted SonarQube MCP server is fine:**
  1. `tirion mcp add sonarqube_ci --user --transport http --url <EU hosted MCP URL> --bearer-token-env-var
     SONARQUBE_TOKEN --http-header SONARQUBE_ORG=ishan5608 --enabled-tool get_project_quality_gate_status
     --enabled-tool search_sonar_issues_in_projects --required`, plus one `allow` rule per tool,
     `MCP(mcp__sonarqube_ci__<tool>)` (discussion #4). Confirm the EU URL first.
  2. prompts/05 Builder brief: "before finishing, check the target's issues and quality gate with the sonarqube_ci tools".
  3. BUILD_PLAN Day 6 [FILM] and RUNBOOK lines 21, 63, 77: say "SonarQube MCP checks" instead of "Vortex checks".
- **If they give the org Vortex access:** rerun `/config vortex` (the connection is already saved, choose "Retry
  Vortex setup"); set `requireVortex: true` in `config/crew.config.json`; change CLAUDE.md's `vortex status` line
  back to "stop and tell the human"; restore `.claude/commands/next-step.md` step 4 and prompts 04 and 12's
  preflight wording.
- **Either way:** the README ("How Tirion and SonarQube are used") states exactly what was used and when.
- **Dec 17 · Target `main` is protected** (Y2): PR required (0 approvals), required checks `tests` and
  `SonarCloud Code Analysis`, up-to-date not required, **admins included**, no force push or deletion. Direct pushes
  to the target's `main` no longer work for anyone, this account included, so any later target change (CI tweaks
  too) goes through a PR. The probe PR #1 showed `mergeStateStatus: CLEAN` once both checks passed.
- **Dec 17, 18:58 IST · Organizers' answer** (Kunal Kushwaha, @everyone in the WeMakeDevs Discord): Vortex isn't needed.
  Requirement: a public GitHub repo imported into SonarQube Cloud, with the quality gate passing on `main`; submit the
  SonarQube project link. We already meet it, so CLAUDE.md, BUILD_PLAN's [FILM] step and RUNBOOK no longer mention
  Vortex. `requireVortex` stays false; the SonarQube MCP server isn't needed.
- **Dec 17 · Decide at M1:** whether the target's `3.7` job (tests.yaml matrix) becomes a required check. Watch it on the first real PR.
- **Dec 17, 23:11–23:17 IST · M1, first real fix:** dry run `2026-12-17-2311`: Scout queued 152 items (143 + 8
  NEEDS_PERSON + NC-021), Tirion fixed NC-021 (`os.umask(2)` → `os.umask(0o002)`, same value) in 41 s, session
  `sess_6e9753ffd380e21d`, ~$0.09, full tests passed, stopped at TESTED, nothing pushed. Real run `2026-12-17-2315`: pushed,
  opened **PR #2**, required checks green at 17:46:23/27Z, SonarQube PR gate OK, **merged 17:46:47Z** (20 s after both checks),
  squash `934ca96`, branch deleted. SonarQube on target main: S7448 issue **CLOSED/FIXED**, open issues 315 → 314, gate OK.
  Matrix on the PR: 3.7, 3.10–3.14, Windows, PyPy3 passed; **3.8 and 3.9 fail at `actions/setup-python`** (the current
  ubuntu runner can't install those EOL versions), which is infrastructure, not our change, and fails on every PR; Mac was still queued.
  Known gap: Tirion cost isn't added to `CrewState.budgetSpentUsd` yet (step 09). `runs/` isn't gitignored by design:
  commit run folders only after `log:check`, and never `git add -A` while runs exist.
- **Dec 17 · `3.7` is now a required check** on the target's `main` (user's decision after PR #2), so a fix can't merge if it breaks Python 3.7. Details in `docs/TARGET_NOTES.md`.
- **Dec 17, 23:22–23:39 IST · M1 done (except the budget):** run `2026-12-17-2322` merged 3 items with no help (PRs #3–#5).
  **Pull-the-plug test:** run `2026-12-17-2333` was **SIGKILLed** at 23:33:49 while Tirion fixed NC-001 (Tirion left running as an
  orphan). The restart detected it, stopped leftover child 90278, discarded the edits, kept the **same run id** (`restarts: 1`),
  printed "Resuming NC-001 at BRANCHED … Skipping 4 items already merged", then merged NC-001 (#6) and NC-052 (#7). No item
  redone. Gaps for step 11: no "stopped at / down for" before the first heartbeat; the killed Tirion session id isn't recorded.
  Reviewed diffs #3–#5: behaviour kept (even NaN/ZeroDivisionError edge cases). Averages: 2.8 min/item, Tirion 52 s, gate
  1.6 min, ~$0.09 est. See `docs/MEASUREMENTS.md`. Suggested `budgetUsd` 40 (waiting for the user).
- **Dec 17, 23:12 UTC · Claude plan quota hit live** (during step 09 Part B): Tirion exited 1 with
  `error: quota exhausted; resets in 4h 7m (2026-12-18 03:20)`. That day's Tirion work (steps 04–09 plus M1, about 15
  build runs and ~10 crew fixes) used the plan's 5-hour allowance. The crew now treats it as status `quota`: it waits
  until the reset (attempts unchanged, STOP checked every minute) or ends the run with reason `quota` if the reset falls
  past `maxHours`. **For the official run:** start it with a fresh allowance (no heavy Tirion building that afternoon),
  and expect the plan limit, not the $40 budget, to cap a night.
- Dec 21: PT done. Two earlier PT attempts failed on harness counting, fixed by Tirion:
  fix2 0fed0cb (wait for resume before the next kill or STOP), fix3 dc664cf (stale lock on a new run logs
  `stale_lock_cleared`, plugtest counts only this run's restarts). Then 5/5 PASS (16:28-18:52 IST).
  About 85 items merged into the target so far (R1 + PT runs).
- Dec 21 OR prep: Scout finds 57 eligible items (260 open; skipped by design: 71 S1135 TODOs, 50 in tests/,
  11 other skip rules). At PT pace (~14/h) that empties in ~4 h, so `minMinutesPerItem` = 7 (≈6.7 h of work).
  crew:dry (run 2026-12-21-2007, Opus 5.5 medium): 2 items fixed and tested, Tirion $0.09-0.21 and 1-2 min per
  item, 7-min pacing seen. Stopped by a 15-min cap mid-item 3; the next start resumes NC-036/NC-038 (TESTED) and
  NC-040. Model stays Opus. Tagged run-1.

### Dec 22: official run review (run 2026-12-21-2201)

None of these would stop a 6-hour run. They lower the quality of the result.

- **Regression merged (F5, F6).** NC-013 (PR #97) and NC-004 (PR #122) renamed a public parameter. `update({}, other=1)`
  on OrderedMultiDict and QueryParamDict, and `update({}, other_map=1)` on LRI, now raise TypeError. The 765 tests pass,
  so nothing caught it. Tirion warned in both PRs. They are the only public signature changes in all 129 crew merges.
- **8 of the Verifier's 10 rejections were wrong (F7).** Official run: NC-018, NC-036, NC-072, NC-083, NC-098. Drill runs:
  NC-076, NC-097, NC-116. In most of them the brief was wrong, Tirion said so, and the Verifier never saw its explanation.
  Checked by applying the briefs to scratch copies. All ten are in `docs/eval/` as a test set.
- **3 rejections were right:** NC-016 and NC-128 changed what `update_extend` does; NC-122 failed the gate on duplication.
  They point at a real boltons bug: `update_extend({}, a=1)` ignores its keyword arguments.
- **11 of 44 merged items are partial (F8):** 33 were confirmed closed by SonarQube, 11 left 18 grouped findings open.
- **Morning report advice (F4):** following it for NC-018, NC-036, NC-083 or NC-098 would break the code. Don't quote it.
- **Six waits "timed out after 20 min" wrongly (F8, item 3).** No item was lost.
- **Models:** Opus 5.5 ran 33 Tirion calls ($3.92), Opus 5.6 ran 24 ($3.10). Merged: 22 on 5.6, 21 on 5.5, and NC-038 came
  from the dry run. The README must name both.
- **Backup run:** not needed, this one passes. A new run would also find too little work for 6 hours.
