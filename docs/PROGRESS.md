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
| `{{SONAR_PROJECT_NIGHTCREW}}` | ishan5608_boltons-nightcrew| project key for night-crew (after S0) |
| `{{SONAR_PROJECT_TARGET}}` | ishan5608_boltons-nightcrew | project key for the target copy |
| `{{SONAR_CHECK_NAME}}` | | the SonarQube check's name on PRs (after Y2) |
| `{{PROVIDER}}` | anthropic | model provider for Omega, e.g. google, openai, openrouter |
| `{{MODEL_PLANNER}}` | anthropic:claude-sonnet-5-5 | `vendor:model`, a cheap model |
| `{{MODEL_VERIFIER}}` | anthropic:claude-sonnet-5-5 | `vendor:model` |
| `{{MODEL_REPORTER}}` | anthropic:claude-haiku-5-5 | `vendor:model` |
| `{{BUDGET_USD}}` | | set after M1 from `docs/MEASUREMENTS.md` |
| `{{TIMEZONE}}` | Asia/Kolkata | |
| `{{OMEGA_VERSION}}` | | filled in by Claude Code in S1 |

## Checklist

### Phase 0 · Wed Dec 16 (tonight)
- [x] P0.1 [YOU] Accounts (WeMakeDevs, `gh` login, SonarQube org `ishan5608` (EU) + user token, Gemini key, Omega starred (checked Dec 17); no Anthropic cap needed on the $0 Gemini plan; Discord not checked)
- [x] P0.2 [YOU] Installs (checked Dec 16: Node 22.23, Omega 1.3.0, Tirion 0.4.0.980, Python 3.12, git, gh, jq 1.7, Claude Code)
- [x] P0.3 [YOU, CC helps] Pick and prepare the target repo (boltons; its SonarQube import moved to S0)
- [x] P0.4 [YOU] Fill in Project facts (every row fillable before the hackathon; the rest are filled in S0, S1, Y2 and M1)

### Day 1 · Thu Dec 17
- [ ] S0 [YOU] Create the repo, add the kit, import **both** repos into SonarQube (night-crew + boltons-nightcrew), `/config vortex`
- [ ] S1 [CC] Verify tools, read Omega docs, write `docs/OMEGA_NOTES.md`
- [ ] 01 [TIRION] Scaffold and CI
- [ ] Y1 [YOU] night-crew: CI-based analysis, `SONAR_TOKEN` secret, gate green
- [ ] T1 [TIRION] Target repo CI with coverage
- [ ] Y2 [YOU] Target: CI-based analysis, secret, branch protection
- [ ] 02 [TIRION] State store and run log
- [ ] 03 [TIRION] SonarQube client and Scout (`npm run scout` lists 60+ items)
- [ ] H1 [YOU] Review new hotspots on night-crew

### Day 2 · Fri Dec 18
- [ ] 04 [TIRION] Tirion wrapper
- [ ] A1 [CC + YOU] Tirion access check in the target folder
- [ ] 05 [TIRION] git and GitHub helpers, Builder
- [ ] 06 [TIRION] Gatekeeper and the simple runner
- [ ] M1 [YOU + CC] First real fixes, manual restart, `docs/MEASUREMENTS.md`

### Day 3 · Sat Dec 19
- [ ] 07 [TIRION] Planner and verifier
- [ ] 08 [TIRION] Coverage items
- [ ] 09 [TIRION] The crew on Omega
- [ ] 10 [TIRION] Reporter and morning report
- [ ] R1 [YOU] Rehearsal run, 2 to 3 hours

### Day 4 · Sun Dec 20
- [ ] LR [CC] `/log-review` of the rehearsal (adds fix steps below)
- [ ] 11 [TIRION] Restart drill
- [ ] 12 [TIRION] Guardrails and log checker
- [ ] PT [YOU] `npm run plug-test` passes 5 times in a row
- [ ] OR [YOU] Official run, 7 to 8 hours

### Day 5 · Mon Dec 21
- [ ] [CC] `log:check` and `secret-scan` on the official run; commit `runs/<run-id>/`
- [ ] [CC] `/log-review` of the official run; [TIRION] fixes
- [ ] [TIRION] Morning report polish
- [ ] [CC] README draft
- [ ] [YOU] Backup run

### Day 6 · Tue Dec 22
- [ ] [FILM] Small feature built live in Tirion for the video
- [ ] [YOU] Record, edit and upload the demo video
- [ ] [CC] Finish the README
- [ ] [CC] Draft posts · [YOU] post on X and LinkedIn

### Day 7 · Wed Dec 23
- [ ] [CC] Final checks
- [ ] [YOU] Submit by 6 PM IST
- [ ] [YOU] Feedback form

## Step log

| Step | Date | Tirion session ids | Cost (USD) | Gate | Notes |
| --- | --- | --- | --- | --- | --- |

## Runs

| Run id | Hours | Merged | Skipped | Needs a person | Restarts | log:check | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |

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
- **Dec 17, 00:02 IST · Target imported into SonarQube** (`ishan5608_boltons-nightcrew`, automatic analysis, after the 00:01
  start). First scan: **22 open issues** (13 bugs, 6 vulnerabilities, 3 code smells), 0 hotspots, gate `NONE` (no new code yet).
  Cause: the org's default Python profile is **Sonar way core** (314 rules), which has none of the maintainability rules
  (S3776 complexity, S1192, S1481, S125, S1066, S1172, S117, ...). **Fix (YOU, SonarQube UI):** boltons-nightcrew →
  Administration → Quality Profiles → Python → **Sonar way comprehensive** (497 rules; Sonar way extended = 350 adds S3776, S1192
  and S5754 only). It applies from the next analysis (the next push to `main`, or T1's CI run). Then re-count: Scout needs 60+.
  This changes only the target's rule set, never night-crew's quality gate (rule 05).
  Suggested `skipRules` with comprehensive: `python:S1135` (TODO comments) and `python:S1542` (renaming public functions
  breaks boltons' API).
