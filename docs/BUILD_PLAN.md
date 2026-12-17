# Night Crew: build plan

Every step from tonight to submission, in order. Claude Code works through it with `/next-step` and keeps
`docs/PROGRESS.md` up to date.

**Owner tags**

- **[YOU]**: only the human can do it (sign-ins, secrets, settings in web UIs, starting overnight runs, video,
  submission). Claude Code gives numbered instructions and waits.
- **[CC]**: Claude Code does it itself: research, docs, reviews, measurements. Never code.
- **[TIRION]**: Claude Code fills the prompt and runs Tirion headless, then reviews, tests and commits.
- **[FILM]**: like [TIRION], but the human runs Tirion interactively so it can be recorded for the demo.

The official 6-hour run is on the night of Dec 20 to 21. Two spare nights follow it.

---

## Phase 0 · Tonight, Wed Dec 16 (before 12:01 AM IST)

Don't create the `night-crew` repo or commit anything to it before 12:01 AM: the rules say the repo must be
started during the hackathon. The target repo is separate and can be prepared tonight.

### P0.1 · [YOU] Accounts

- [ ] Register for Night Shift on WeMakeDevs (every team member, if you team up).
- [ ] `gh auth login`, then `gh auth status`.
- [ ] Sign in to SonarQube Cloud with GitHub; create an organization linked to your GitHub account (public repos
      are free). Note the organization key.
- [ ] Create a SonarQube user token (My Account → Security). Keep it in a password manager, not in chat.
- [ ] Pick one model provider for Tirion and Omega (both support OpenAI, Anthropic, Google Gemini, Groq,
      OpenRouter, DeepSeek, Mistral). Tirion is free; the provider bills you. Set a spending cap there.
- [ ] Star https://github.com/future-agi/omega (enters the draw). Join the WeMakeDevs Discord.

### P0.2 · [YOU] Installs

- [ ] Node.js 22.18+ (`node --version`).
- [ ] Omega CLI: `npm i -g @future-agi/omega`, then `omega --version` and `omega doctor --json`.
- [ ] Tirion: macOS/Linux `curl -fsSL https://raw.githubusercontent.com/tirioncode/tirion/main/install.sh | sh`;
      Windows: the `install.ps1` command from https://www.tirioncode.com/. Then `tirion doctor` and set up your
      provider in Tirion.
- [ ] Python 3.11+, git, GitHub CLI, `jq`, Claude Code.
- [ ] Windows: consider doing everything inside WSL2 (Ubuntu) so paths and scripts match the docs.

### P0.3 · [YOU, CC helps] Pick the target repo

| Check | Want |
| --- | --- |
| License | MIT, BSD or Apache-2.0 |
| Language | Python |
| Size | about 2,000 to 15,000 lines outside tests |
| Tests | `pytest`, offline, under 2 minutes |
| Coverage | about 40% to 75% |
| SonarQube findings | 60 or more open issues after the first scan |

- [ ] Shortlist 3 libraries (ones you use, or from https://goodfirstissue.dev/language/python). Slightly older or
      quieter projects have more findings than very polished ones.
- [ ] Ask Claude Code to compare them (prompt in `START-HERE.md`).
- [ ] Make a plain copy of the winner, not a GitHub fork, so PRs can never default to the real project:

```bash
git clone https://github.com/<owner>/<repo>.git nightcrew-target
cd nightcrew-target
gh repo create ishan5608/<repo>-nightcrew --public --source=. --push
python -m venv .venv && .venv/bin/pip install -e ".[test]"   # or the project's own test setup
```

- [ ] Keep the original LICENSE file. Add a line at the top of the copy's README crediting the original project.
- [ ] Import the copy into SonarQube Cloud: **moved to S0** (after 12:01 AM), so every SonarQube project is created
      during the hackathon (rule 02).

### P0.4 · [YOU] Fill in Project facts

- [ ] Fill every row of the Project facts table in `docs/PROGRESS.md`. Claude Code can't fill prompts without it.

---

## Day 1 · Thu Dec 17: foundations

Goal: both repos scanned by SonarQube with green gates, verified Omega notes, and a Scout that lists real work.

### S0 · [YOU] Create the repo and add this kit (after 12:01 AM)

```bash
gh repo create ishan5608/night-crew --public --clone && cd night-crew
cp -r ../night-crew-kit/. .
git add -A && git commit -m "Planning kit: spec, build plan, Tirion prompts" && git push -u origin main
```

- [x] Import `night-crew` into SonarQube Cloud. Note its project key in Project facts. (Done: `ishan5608_night-crew`, auto-imported 00:10 IST Dec 17.)
- [x] (Done Dec 17, 00:02 IST: `ishan5608_boltons-nightcrew`, 22 issues on Sonar way core; switch it to Sonar way comprehensive, see PROGRESS notes) Import the target copy `boltons-nightcrew` too (moved here from P0.3; automatic analysis is fine for now). Note
      its project key as `{{SONAR_PROJECT_TARGET}}` (SonarQube's default is `<org>_<repo>`, so probably
      `ishan5608_boltons-nightcrew`; check it) and the open-issue count. Step 01's prompt already needs this key.
- [ ] In the repo, run `tirion`, then `/config vortex`: SonarQube Cloud, your organization, the `night-crew`
      project. Quit, then check `tirion vortex status` exits 0.
- [ ] Watch the kickoff stream; note anything the judges stress in `docs/PROGRESS.md`.

### S1 · [CC] Verify tools and read the Omega docs

- [ ] Check versions: `node --version` (≥ 22.18), `omega --version`, `omega doctor --json`, `tirion doctor --json`,
      `tirion vortex status`, `gh auth status`, `python --version`.
- [ ] `git clone --depth 1 https://github.com/future-agi/omega ../omega-src` and read: the README,
      `docs/public-docs/concepts/durability.md`, `orchestration/durable-runs.md`, `orchestration/society.md`,
      `components/approvals-and-hitl.md`, `production/cost-and-budgets.md`, and cookbook recipes 39, 40, 43, 46,
      52, 53 and 57.
- [ ] Read https://www.tirioncode.com/docs/access/ for open question 2.
- [ ] Write `docs/OMEGA_NOTES.md`: exact package names and versions to pin, and a short verified code sketch for
      each row of the SPEC 11.4 table. Answer SPEC section 14's open questions where you can.
- [ ] Update `prompts/01`, `07` and `09` to use the verified API names. Commit.

Done when `docs/OMEGA_NOTES.md` exists and every open question is answered or listed for the human.

### 01 · [TIRION] Scaffold and CI

- Read: SPEC 3, 9, 12; AGENTS.md; OMEGA_NOTES.md. Prompt: `prompts/01-scaffold-and-ci.md`.
- Done when: `npm ci && npm run typecheck && npm run lint && npm test` pass locally, coverage ≥ 80% on `src/lib`.

### Y1 · [YOU] Switch night-crew to CI-based analysis

- [ ] SonarQube Cloud → night-crew → Administration → Analysis Method → turn automatic analysis off.
- [ ] `gh secret set SONAR_TOKEN --repo ishan5608/night-crew` and paste the token when asked.
- [ ] Copy `.env.example` to `.env` and fill in the values yourself (Claude Code is blocked from reading `.env`).
- [ ] Tell Claude Code to push; it watches CI. Done when the CI run is green and the quality gate on `main`
      shows Passed. If SonarQube lists security hotspots, review each one in the UI (mark Safe with a reason
      only if you agree it's safe).

### T1 · [TIRION] CI with coverage for the target repo

- Read: SPEC 11.2. Prompt: `prompts/T1-target-ci.md` (runs with `--cd {{TARGET_DIR}}`).
- Claude Code commits and pushes in the target folder after review.

### Y2 · [YOU] Target repo: SonarQube and branch protection

- [ ] Target project → Analysis Method → automatic analysis off.
- [ ] `gh secret set SONAR_TOKEN --repo {{TARGET_REPO}}`.
- [ ] After the first green CI run, open one tiny test PR (Claude Code can prepare it) so the SonarQube check
      appears on a PR. Note its exact check name in Project facts.
- [ ] Protect `main` on the target: GitHub → Settings → Branches (or Rules) → require a pull request, require the
      `tests` check and the SonarQube check to pass. Claude Code can show you the equivalent `gh api` command;
      you run it.

Done when a PR with a failing test can't be merged, and one with passing tests and gate can.

### 02 · [TIRION] State store and run log

- Read: SPEC 4, 6, 7, 8.1, 8.2. Prompt: `prompts/02-state-and-log.md`.

### 03 · [TIRION] SonarQube client and Scout

- Read: SPEC 5.1, 11.2. Prompt: `prompts/03-scout.md`.
- Done when `npm run scout` lists at least 60 items from the target (you need `.env` filled in for this).

### H1 · [YOU] Review new hotspots on night-crew (repeat whenever Claude Code lists some)

---

## Day 2 · Fri Dec 18: one fix, start to finish

Goal: one SonarQube finding fixed by Tirion, tested, put through a PR, gated by SonarQube and merged, with no
help from you.

### 04 · [TIRION] Tirion wrapper

- Read: SPEC 5.3, 11.1. Prompt: `prompts/04-tirion-wrapper.md`.

### A1 · [CC + YOU] Tirion access check

- [ ] Claude Code writes a harmless brief ("add a comment line to README, then run pytest") and runs the wrapper's
      exact command in the target folder. If Tirion refuses to edit or to run tests under fail-on-ask, set the
      access level or saved rules from open question 2 (you may need to do this in Tirion's settings).
- [ ] Claude Code discards the change afterwards (`git checkout -- .` in the target).

### 05 · [TIRION] git and GitHub helpers, Builder

- Read: SPEC 5.3, 6, 10, 11.3. Prompt: `prompts/05-builder.md`.

### 06 · [TIRION] Gatekeeper and the simple runner

- Read: SPEC 5.4, 6, 7, 11.2, 11.3. Prompt: `prompts/06-gatekeeper.md`.

### M1 · [YOU + CC] First real fixes

- [ ] You run `npm run crew -- --max-items 1` and watch. On GitHub, confirm the PR shows the tests and SonarQube
      checks and merged only after both passed.
- [ ] Then `npm run crew -- --max-items 3` without touching anything.
- [ ] Manual pull-the-plug: start `npm run crew -- --max-items 2`, close the terminal while Tirion is working,
      reopen, run it again. Read the resume line.
- [ ] [CC] Write `docs/MEASUREMENTS.md`: minutes per item, Tirion cost per item (from `usage`), model cost per
      item, items possible in 7 hours, total cost for 7 hours versus your cap. Suggest `budgetUsd`.
- [ ] [YOU] Agree a budget. [CC] Write it to `budgetUsd` in `config/crew.config.json` and `{{BUDGET_USD}}` in
      Project facts.

Done when three items in a row merge with no help and the restart doesn't redo a merged item.

---

## Day 3 · Sat Dec 19: the full crew

Goal: all five agents running as one Omega team, and a first unattended run tonight.

### 07 · [TIRION] Planner and verifier

- Read: SPEC 5.2, 5.4, 11.4; OMEGA_NOTES.md. Prompt: `prompts/07-planner.md`.

### 08 · [TIRION] Coverage items

- Read: SPEC 5.1, 5.3.1. Prompt: `prompts/08-coverage-items.md`.

### 09 · [TIRION] The crew on Omega

- Read: SPEC 2, 5, 7, 10, 11.4; OMEGA_NOTES.md. Prompt: `prompts/09-crew-wiring.md`.
- This is the biggest step. If Tirion times out, Claude Code splits the prompt (roles and loop first, durable
  workflow second, budget and approvals third).

### 10 · [TIRION] Reporter and morning report

- Read: SPEC 5.5, 8. Prompt: `prompts/10-reporter.md`.

### R1 · [YOU] Rehearsal run (2 to 3 hours, tonight)

- [ ] Follow the "Before you start" list in `docs/RUNBOOK.md`, then `npm run crew -- --hours 3`. Leave it alone.

Done when the rehearsal ran without crashing, or you know exactly why it crashed.

---

## Day 4 · Sun Dec 20: harden it, then the official run

### LR · [CC] Review the rehearsal

- [ ] Run `/log-review <run-id>`. It adds a fix step per cause to `docs/PROGRESS.md`.
- [ ] [TIRION] Run those fix steps with `/next-step`, most serious first.

### 11 · [TIRION] Restart drill

- Read: SPEC 7, 13. Prompt: `prompts/11-restart-drill.md`.

### 12 · [TIRION] Guardrails and log checker

- Read: SPEC 8.4, 10. Prompt: `prompts/12-guardrails-and-log-checker.md`.

### PT · [YOU] Restart drill, 5 times

- [ ] `npm run plug-test` five times in a row; all five must print PASS. It makes real PRs, which is fine.

### OR · [YOU] Official run (night of Dec 20 to 21)

- [ ] Follow `docs/RUNBOOK.md` exactly. Target 7 to 8 hours: `npm run crew -- --hours 8`.

---

## Day 5 · Mon Dec 21: review and backup run

- [ ] [CC] `npm run log:check -- runs/<run-id>` and `npm run secret-scan`; if both pass, commit the run folder.
- [ ] [CC] `/log-review <run-id>`; [TIRION] fix what matters.
- [ ] [TIRION] Polish the morning report if the review found gaps (clear, useful, honest, fun).
- [ ] [CC] Draft `README.md` using the outline in `docs/RUNBOOK.md`. List Claude Code under "Other AI tools used".
- [ ] [YOU] Backup run tonight. Keep both logs; the README points to the stronger one.

---

## Day 6 · Tue Dec 22: demo video and README

- [ ] [FILM] One small, real improvement built live in Tirion showing SonarQube's CI check and the green quality gate on the result (no Vortex: not needed, organizers Dec 17), for example "add a
      per-rule summary table to the morning report". Claude Code writes the prompt; you run `tirion` and record.
- [ ] [YOU] Record and edit the demo video (script in `docs/RUNBOOK.md`). Upload as unlisted on YouTube.
- [ ] [CC] Finish the README with the video link, results and screenshots.
- [ ] [CC] Draft one X post and one LinkedIn post from the morning report. [YOU] Check the sponsor handles on the
      event page, add a 20 to 30 second clip, and post both.

## Day 7 · Wed Dec 23: submit by 6 PM IST

- [ ] [CC] Final checks: repo public (`gh repo view --json visibility`), gate on `main` passing (Web API), the best
      run passes `log:check`, every README link works, `secret-scan` passes.
- [ ] [YOU] Submission checklist in `docs/RUNBOOK.md`. Submit by 6 PM, about 6 hours before the deadline.
- [ ] [YOU] Fill in the Tirion and Omega feedback form.
