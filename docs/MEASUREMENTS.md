# Measurements (M1, Dec 17, 2026)

From runs `2026-12-17-2322` (3 items, no help) and `2026-12-17-2333` (2 items, including the pull-the-plug test).
Times run from Tirion's start to the merge on GitHub. Tirion cost is its own estimate (`usage.turn.estimated_usd_micros`),
covered by the Claude plan, so it isn't billed money.

| Item | Rule | Total | Tirion | Gate wait | Tirion cost (est.) |
| --- | --- | --- | --- | --- | --- |
| NC-034 | python:S5779 assert in try/except | 2.5 min | 58 s | 1.3 min | $0.093 |
| NC-050 | python:S8510 loop variable shadowing | 2.7 min | 43 s | 1.8 min | $0.097 |
| NC-094 | pythonbugs:S3518 division by zero | 3.0 min | 58 s | 1.9 min | $0.127 |
| NC-001 | pythonbugs:S2583 always-true condition (killed mid-Tirion, resumed) | 2.9 min | 47 s | 1.3 min | $0.037 |
| NC-052 | python:S8500 missing comparison methods | 2.8 min | 52 s | 1.8 min | $0.103 |
| **Average** | | **2.8 min** | **52 s** | **1.6 min** | **$0.09** |

All five merged on the first attempt. Tests take about 2 s. The gate wait is GitHub Actions plus the SonarQube scan, and
covers the three required checks `tests`, `SonarCloud Code Analysis` and `3.7`. Gemini calls: 0 so far (the Planner and
Verifier come in step 07).

## Projection for a 7-hour night

- These were small bug fixes. The queue goes on to **40 complexity refactors** (S3776), which need more thought and bigger diffs.
  Expect about 5–10 min each, and some reworks.
  Then 15 coverage items (new tests) and 83 small smells (about 3 min each).
- Realistic night: **about 60–100 items**, out of 138 queued (+ 8 needing a person). The queue won't run dry in one night.
- **Tirion estimate:** about $0.09 per small item and maybe $0.3–0.6 per refactor, so **about $10–25 a night** in plan-covered estimate.
- **Gemini (from step 07):** about 2 Flash-Lite calls per item, so 120–200 a night against **500/day**, plus 1–3 Flash calls
  against 20/day. It fits.

## Risks to check in the rehearsal (R1)

1. **Claude plan usage limits** (CONFIRMED Dec 17: `quota exhausted`, Tirion exit 1; now handled as a wait, see PROGRESS). Tirion runs on the Claude plan (via Claude Code). Step 01 alone read about 600K input tokens.
   A full night may hit the plan's rolling usage limit, so watch what Tirion returns when it does (exit code, `final_text`)
   and make sure the crew pauses and retries instead of burning attempts. If needed, pace with `minMinutesPerItem`.
2. **The gate wait is most of each item** (60%). GitHub Actions queueing at night may stretch it; `gateWaitMinutes` = 20 is generous.
3. **The resume line lacks "stopped at …, down for …"** when the crash comes before the first heartbeat (seen at NC-001).
   Step 11 should fall back to the last log line's time.

## Suggested budget

`budgetUsd` = **40** (estimated Tirion dollars per run): warning at 75% ($30), stop at 90% ($36). That leaves room
above a normal night's $10–25 estimate, so the official run isn't cut short, and it still stops a runaway loop. Gemini stays
capped by `maxModelCallsPerRun` (step 09). Since Tirion runs on the Claude plan, this caps plan usage, not billed money.
