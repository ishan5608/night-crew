# Step 09 · The crew on Omega

Read `AGENTS.md`, `docs/SPEC.md` sections 2, 5, 6, 7, 10 and 11.4, and `docs/OMEGA_NOTES.md` first. The notes name
the exact Omega APIs and the cookbook recipes to follow: 39 (crash-safe workflow), 43 (fair work queue),
46 (planner, solver, verifier team) and 52 (supervise CLI subagents). Import from `@future-agi/omega-core`
wherever the cookbook says `@omega/core`. Every model agent sets `promptCaching: false`.

Replace `src/crew-simple.ts` with `src/crew.ts`, keeping the same CLI flags and npm scripts. Reuse the existing
agent functions; this step is about running them as an Omega team.

## Build

1. **Roles.** Define the five roles in Omega with names `scout`, `planner`, `builder`, `gatekeeper`, `reporter`
   and one-line descriptions from SPEC section 5. Scout and the Gatekeeper's rule checks use tools only (no
   model).
2. **One durable workflow per item.** One checkpointed step per row of SPEC section 6, stored under
   `state/omega/` with a file store. Record each Omega run id in `item.omegaRunIds`.
3. **Restart first.** On start, our reconciler (SPEC section 7) runs before Omega resumes anything and decides the
   item's real state. If Omega reports an item's run as indeterminate, start a new Omega run id for that item and
   log `omega_new_run`.
4. **Tirion as a supervised command worker** (recipe 52), using `tirion.runFix` and the config timeouts. Save the
   child pid in `CrewState.childPid`.
5. **Budget.** Tirion's estimated USD (`usage`) counts toward `config.budgetUsd`. Log `budget_warning` at 75%; at
   `budgetStopFraction` stop starting new items and end the run cleanly (`budget_stop`). Gemini calls are free,
   so also cap them: add `maxModelCallsPerRun` (default 300) and `maxReporterCalls` (default 5) to the config
   schema. At the cap, the Planner uses the template brief, the Verifier logs `verifier_skipped` (merge only if
   every deterministic check passed), and the Reporter uses template text. Log `model_cap_reached` once.
6. **Approvals.** A fail-closed policy that allows our tools and refuses everything else. No step may ever wait
   for a person.
7. **Tracing.** Set `OMEGA_TRACE_FILE=runs/<run-id>/omega-trace.jsonl` for the run.
8. **Loop control.** Heartbeat every 60 s; Scout rescans every `scoutIntervalMinutes` and after each merge; STOP
   file checked between steps; `maxHours`; failure streaks per SPEC section 10 (pause, then stop); each item takes
   at least `minMinutesPerItem`; end after 60 minutes with an empty queue despite rescans.
9. **Resume line** printed in bold to the terminal and logged as `resume`, worded exactly like SPEC section 7.
10. Delete `src/crew-simple.ts` once `src/crew.ts` covers everything it did, and move its tests over.

## Tests

Use Omega's testing stand-ins and a fake `exec`.

- A run with 3 fake items merges all 3 and writes `run_start` and `run_end`.
- Throwing mid-step (simulated crash), then starting again: resumes at the right step, logs `restart_detected`
  and `resume`, never merges an item twice, never re-runs a finished step.
- An indeterminate Omega run gets a new run id and continues.
- STOP file ends the run cleanly after the current step.
- Budget stop, model-call cap fallbacks, and failure-streak stop.

## Done when

Tests pass with at least 80% coverage on `src/crew.ts`. If this is too big for one session, finish items 1 to 4
and their tests, say so, and stop. Don't commit.
