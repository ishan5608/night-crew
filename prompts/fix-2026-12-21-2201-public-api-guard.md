# Fix · official run · A fix must not change a public signature

Read `AGENTS.md` and `docs/SPEC.md` sections 5.1, 5.4 and 10 first.

## What happened (run 2026-12-21-2201)
Every brief says "Public API is off-limits: don't rename, remove or reorder … parameters", but for `python:S117` the
Planner also wrote "Rename parameter E to other in the update method". Tirion did it and warned about the conflict in
its PR notes. The Verifier accepted PR #97 (NC-013) and PR #122 (NC-004), and both merged with a real regression (see
`fix-2026-12-21-2201-restore-update-params.md`). It rejected NC-128 for the same thing, so the model can't be the guard.

## Change
1. `src/agents/gatekeeper.ts`, `ruleCheck`: for each changed `.py` file outside `testDir`, compare the public
   signatures at the merge base and on the branch, using Python's `ast` through `config.pythonCmd`. Public means no part
   of the dotted name starts with a single `_`; ignore functions nested in functions. A removed or renamed function,
   method or class, or removed, renamed or reordered parameters, is a problem:
   `public API changed: dictutils.OrderedMultiDict.update (E → other)`. Added names are fine.
2. `src/agents/scout.ts`: a `python:S117` finding on a parameter of a public function goes to NEEDS_PERSON with the
   reason `renaming a public parameter changes the API`. Private functions stay in the queue.

## Tests
- The diffs of PR #97 and #122 are rejected; a private rename (PR #121) and a removed `return` (PR #99) pass.
- Multi-line `def`, `*args`, keyword-only and `**kwargs` parameters; a file added or deleted on the branch.
- Scout: S117 on a public method → NEEDS_PERSON; on `_update_from_omd` → QUEUED.

Checked by hand: in all 129 crew merges, only those two changed a public signature, so this shouldn't block good fixes.
