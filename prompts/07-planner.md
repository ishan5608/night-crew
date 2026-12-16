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
     per item"), model `config.models.planner`. Input: rule details from `sonar.ruleDetails`, the code 30 lines
     either side of the item's lines, and the template brief from SPEC 5.2. Output validated with zod:
     `{ title, do, dont: string[], doneWhen, allowedFiles: string[] }`. `allowedFiles` must be a subset of what
     the per-kind table allows; anything else is invalid. Two invalid outputs → `briefFromTemplate` and log
     `plan_fallback`. Write the brief to `state/briefs/<id>.md` with the "Do not commit, push, or create
     branches." line. Log `plan_written`.
2. `src/agents/verifier.ts`: an Omega agent named `verifier` (description: "Checks a diff does what the brief
   asked and nothing else"), model `config.models.verifier`. Input: brief + diff (first 400 lines). Output
   `{ ok: boolean, reasons: string[] }`, validated. Replace the Gatekeeper's stub with it. Rule checks always run
   first; the verifier can only reject, never approve something a rule check failed. Log `verifier_ok` or
   `verifier_reject` with the reasons.
3. Cost: when Omega reports usage or cost for a call, add it to `item.costUsd` and `CrewState.budgetSpentUsd`.
4. Wire the Planner into the simple runner: QUEUED items get `writeBrief`, then go to PLANNED.

## Tests

No real model calls: use Omega's testing stand-ins or scripted provider as described in `docs/OMEGA_NOTES.md`.

- `prioritize` ordering across kinds, severities and fan-in.
- A valid model output becomes a brief file with the required last line.
- Two invalid outputs → template fallback and `plan_fallback` logged.
- `allowedFiles` outside the allowed set is rejected.
- Verifier: `ok: false` rejects; `ok: true` can't override a failed rule check.
- Cost is added to the item and the crew budget.

## Done when

Tests pass with at least 80% coverage on the new files. Don't commit.
