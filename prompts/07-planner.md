# Step 07 · Planner and verifier (Omega agents)

Read `AGENTS.md`, `docs/SPEC.md` sections 5.2, 5.4 and 11.4, and `docs/OMEGA_NOTES.md` first. The notes give the
exact way to define an Omega agent with a model, get structured output, read usage and cost, and use the testing
stand-ins or keyless scripted provider in tests.

## Create

1. `src/agents/planner.ts`:
   - `prioritize(items, fanIn)`: pure code, ordering exactly as SPEC 5.2 (kind order, then severity, then
     fan-in, then id). `computeFanIn(targetDir, files)`: for each module, count target `.py` files that import it
     (simple regex on `import x` and `from x import`), cached per scan.
   - `writeBrief(item)`: an Omega agent named `planner` (description: "Orders the queue and writes a fix brief
     per item"), model `config.models.planner`, built with `createProviderFromModel` + `withRefusedRetry`, and
     `promptCaching: false` on the agent (Gemini rejects prompt-cache keys; `docs/OMEGA_NOTES.md` section 3).
     A model error after retries counts as an invalid output. Input: rule details from `sonar.ruleDetails`, the
     code 30 lines either side, the template brief from SPEC 5.2, and every line under "Constraints every brief
     must carry" in `docs/TARGET_NOTES.md` (always copied into the brief). Output validated with zod:
     `{ title, do, dont: string[], doneWhen, allowedFiles: string[] }`. `allowedFiles` must be a subset of what
     the per-kind table allows; anything else is invalid. Two invalid outputs → `briefFromTemplate` and log
     `plan_fallback`. Write the brief to `state/briefs/<id>.md` with the "Do not commit, push, or create
     branches." line. Log `plan_written`.
2. `src/agents/verifier.ts`: an Omega agent named `verifier` (description: "Checks a diff does what the brief
   asked and nothing else"), model `config.models.verifier`. Input: brief + diff (first 400 lines). Output
   `{ ok: boolean, reasons: string[] }`, validated. Replace the Gatekeeper's stub with it. Rule checks always run
   first; the verifier can only reject, never approve something a rule check failed. Log `verifier_ok` or
   `verifier_reject` with the reasons. Same provider setup as the planner. If its model still fails after
   retries, try `config.models.reporter` once, then log `verifier_skipped` and let the deterministic checks decide.
3. Usage: Gemini free-tier calls cost $0 and Omega has no Gemini prices, so count model calls and tokens instead.
   Add `modelCalls` and `tokens` to the item and `modelCallsUsed` to `CrewState` (extend `src/lib/types.ts`).
   `item.costUsd` and `CrewState.budgetSpentUsd` still take Tirion's estimated `usage`.
4. Wire the Planner into the simple runner: QUEUED items get `writeBrief`, then go to PLANNED.

## Tests

No real model calls: use Omega's testing stand-ins or scripted provider as described in `docs/OMEGA_NOTES.md`.

- `prioritize` ordering across kinds, severities and fan-in.
- A valid model output becomes a brief file with the required last line.
- Two invalid outputs → template fallback and `plan_fallback` logged.
- `allowedFiles` outside the allowed set is rejected.
- Verifier: `ok: false` rejects; `ok: true` can't override a failed rule check.
- Model calls and tokens are counted on the item and the crew; a scripted 429 leads to the fallbacks above.

## Done when

Tests pass with at least 80% coverage on the new files. Don't commit.
