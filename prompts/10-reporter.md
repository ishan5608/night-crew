# Step 10 · Reporter and the morning report

Read `AGENTS.md` and `docs/SPEC.md` sections 5.5 and 8 first. The report competes for the Best Morning Report
prize: clear, useful, honest about failures, and fun.

## Create `src/agents/reporter.ts`

1. Heartbeat (every 60 s, current item and state) and hourly metrics (uses Scout's metrics snapshot), as an Omega
   role named `reporter`.
2. `buildFacts(runDir, items)`: computes every number from `run.log.jsonl`, `metrics.jsonl` and `items.json`:
   start, end, duration, restarts (with times and how long each took to resume), spend versus budget, merged,
   skipped, needs a person, still open, open issues first → last snapshot, coverage first → last, gate status on
   main, items merged per hour, longest fix, cheapest fix, Gatekeeper rejections.
   Also: time spent waiting for the Claude plan quota (`tirion_quota`, shown honestly in the header), dry runs
   (mark the report "(dry run)"), `omega_new_run` count, and `gate_warning`s. The target's `3.8`/`3.9` checks fail on
   every PR for a GitHub runner reason (see `docs/TARGET_NOTES.md`), so mention that once, not per item. Spend is
   Tirion's estimate "covered by the Claude plan", never billed money.
3. `writeReport(runDir)`: writes `MORNING_REPORT.md` in the exact layout of SPEC 8.3 (header, Headline, Merged
   table with PR links, Didn't make it with reasons, Needs a person, Hour by hour bars using `█`, Crew notes,
   Up next).
4. Words from a model: **one batched call per report** (the reporter model is Gemini Flash, 20 requests a day) through
   `src/lib/omega.ts` (`runAgent`, `promptCaching: false`, zod output), respecting `maxReporterCalls`. One structured
   answer holds (a) "what changed" per merged item, (b) "what a person should do" per failed item, and (c) three crew
   notes, one each from Scout, Gatekeeper and Builder, in a light, friendly voice. It gets only the facts. If its text
   contains any digit that isn't in the facts, or the call fails or is capped, use template text instead.
5. Consistency check before saving: merged + skipped + needs a person + still open == attempted. If not, save
   anyway with a warning line at the top.
6. Write the report at `run_end`, on STOP, from a crash handler (best effort, never throws), and from
   `npm run report -- [run-id]` (latest run if no id). Log `report_written`.
7. If `config.report.postIssue` is true, also post it with `gh issue create --repo <targetRepo>`.
8. Also write `MORNING_REPORT.html` next to it: one self-contained page (inline CSS, no external files) with the
   same facts. Headline numbers as big tiles, hour-by-hour bars, the tables, and the crew notes. It must be readable at
   a glance for the demo video.
9. If the environment has `DISCORD_WEBHOOK_URL`, post a short summary (headline plus top 3 merged items) to it with
   `fetch`. Never log the URL (add `WEBHOOK` to the name patterns `mask.ts` hides). Without it, skip silently.

## Tests

Fixture run folders in `tests/fixtures/runs/` and a scripted model.

- Numbers and hour bars match the fixture.
- The Merged and Didn't make it tables include every attempted item once.
- The consistency warning appears when counts don't add up.
- Model text with an invented number falls back to template text.
- The crash-handler path never throws.
- Exactly one model call per report; the HTML file is written; the webhook is posted only when set and never logged.

## Done when

Tests pass with at least 80% coverage on `reporter.ts`, and `npm run report` works on a fixture run. Don't commit.
