# Step 09 · The crew on Omega

Read `AGENTS.md`, `docs/SPEC.md` sections 2, 5, 6, 7, 10 and 11.4, and `docs/OMEGA_NOTES.md` first. Every Omega name
below was checked in the installed `@future-agi/omega-core` 1.4.2. Follow these recipes (they import `@omega/core`;
use `@future-agi/omega-core`): `../omega-src/examples/cookbook/39-crash-safe-workflow/index.mjs` (workflow, atomic
checkpoints, resume), `43-fair-work-queue`, `46-planner-solver-verifier-team`, `52-supervise-cli-subagents`.
Every model agent sets `promptCaching: false`.

Replace `src/crew-simple.ts` with `src/crew.ts`, keeping the same CLI flags and npm scripts. Reuse the existing
agent functions as Omega tools and steps; don't rewrite them. This step is about running them as an Omega team.

**Must keep working exactly as in M1** (runs `2026-12-17-2311` to `2333`, 6 PRs merged): SPEC 7 startup (STOP refusal,
lock, the same run id on resume, killing a leftover child, reconcile, the bold resume line), Gemini briefs with
template fallback, coverage items, the verifier and `verifier_skipped`, `gate_warning`, and the flags `--dry-run`,
`--max-items`, `--hours`, `--new-run`. All 314 existing tests keep passing: move the crew-simple tests over, don't drop them.

## Part A (do this now)

1. **Roles.** Define the five roles with `agent()` / `createOmega`: `scout`, `planner`, `builder`, `gatekeeper`,
   `reporter`, with one-line descriptions from SPEC 5. Scout, Builder and Gatekeeper act through tools (no model);
   Planner, Verifier and Reporter use the models in config.
2. **One durable workflow per item.** `defineWorkflow` with one `toolStep` per row of SPEC 6 that calls the existing
   function (each already checks reality first). Run it with `new AgentWorkflowRunner({ runtime, agents, onEvent })`.
   In `onEvent`, on `workflow.checkpointed`, save `{ workflowRunId, checkpoint }` with `writeJsonAtomic` to
   `state/omega/<item-id>/checkpoint.json` before returning (recipe 39 lines 107–163). Record run ids in `item.omegaRunIds`.
3. **Restart first.** On start, our reconciler (SPEC 7) runs before Omega resumes anything and decides the item's
   real state. Then `runner.resume(workflow, { input }, { checkpoint })` from the saved checkpoint. If the checkpoint
   disagrees with the reconciled state, or Omega reports the run as indeterminate, start a new workflow run for that
   item and log `omega_new_run`.
4. **Tirion as Omega's code worker.** Expose `tirion.runFix` as an Omega `tool` named `tirion_fix` that the builder
   role calls, so every code change goes through Tirion. Keep `runFix` as the executor: its exit codes, result-json
   parsing, process-tree kill and `CrewState.childPid` were proven in M1. If you also record sessions with recipe 52's
   `SubagentSupervisor`, don't give Tirion a `LocalSandbox` with `inheritEnv: false`: it needs HOME and PATH to reach
   the Claude plan.
5. **Resume line gap from M1.** When the crash came before the first heartbeat, take "Stopped at … down for … min"
   from the last line of `run.log.jsonl`.
6. Delete `src/crew-simple.ts` once `src/crew.ts` covers everything it did.

## Part B (comes as a follow-up in the same session)

7. **Budget.** Tirion's estimated USD counts toward `config.budgetUsd`: `budget_warning` at 75%, `budget_stop` at
   `budgetStopFraction` (stop starting new items, end cleanly). Add `maxModelCallsPerRun` (default 300) and
   `maxReporterCalls` (default 5) to the config schema. At the cap the Planner uses the template, the Verifier logs
   `verifier_skipped`, and the Reporter uses template text. Log `model_cap_reached` once.
8. **Approvals.** A fail-closed approval handler (`createPermissionApprovalHandler` or deny-by-default): any approval
   request fails at once. No step may ever wait for a person.
9. **Tracing.** Set `OMEGA_TRACE_FILE=runs/<run-id>/omega-trace.jsonl` before the runtime is created.
10. **Loop control.** Heartbeat every 60 s; Scout rescans every `scoutIntervalMinutes` and after each merge; STOP file
    between steps; `maxHours`; failure streaks per SPEC 10 (pause, then stop); `minMinutesPerItem`; end after 60
    minutes with an empty queue despite rescans.

## Tests

Use Omega's testing stand-ins (`scriptedModel`, `functionModel`) and a fake `exec`. Part A: 3 fake items merge and
write `run_start`/`run_end`; a crash mid-step then restart resumes at the right step from the saved checkpoint,
logs `restart_detected` and `resume`, never merges twice or re-runs a finished step; an indeterminate or mismatched
checkpoint gets a new run id. Part B: budget stop, model-call cap fallbacks, failure-streak stop, STOP file.

## Done when

All tests pass with at least 80% coverage on `src/crew.ts`. Don't commit. End with what you finished and what's left.
