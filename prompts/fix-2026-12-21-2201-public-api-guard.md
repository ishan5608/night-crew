# Fix · official run · A fix must not change a public signature

Read `AGENTS.md` and `docs/SPEC.md` sections 5.1, 5.3, 5.4 and 10 first.

## What happened (run 2026-12-21-2201)
Every brief says "Public API is off-limits: don't rename, remove or reorder … parameters", but for `python:S117` the
Planner also wrote "Rename parameter E to other in the update method". Tirion did it and warned about the conflict in
its PR notes. The Verifier accepted PR #97 (NC-013) and PR #122 (NC-004), and both merged with a real regression:
`OrderedMultiDict().update({}, other=1)` raised `TypeError`. The Verifier rejected NC-128 for the same thing, so a model
can't be the guard. This needs a deterministic check.

## Change
1. New `scripts/public_api.py` (standard library only, Python 3.7+): reads JSON on stdin, writes JSON on stdout, uses
   `ast`. Two jobs:
   - `compare`: given each changed file's source before and after, list the public API changes. Public means no part of
     the dotted name starts with `_`, except dunder methods such as `__init__`. Ignore functions nested in functions. Look
     inside `if`/`try`/`with` blocks. A removed or renamed function, method or class is a change, and so are removed,
     renamed or reordered parameters, a parameter that lost its default, and a changed `*args`/`**kwargs`. Added names, and
     new optional parameters at the end, are fine. A name defined more than once (`if`/`else`) is compared as a set.
   - `owner`: given a source and line numbers, say for each line whether it is in the signature of a public function.
2. New `src/lib/publicapi.ts`: runs the script through `exec.ts` with `config.pythonCmd`, `-I` and a timeout, and validates the
   output with zod. A problem reads `public API changed: boltons/dictutils.py OrderedMultiDict.update(E → other)`. If the
   script fails, that is a problem too (`could not check the public API: …`): fail closed. Skip it when no `.py` file
   outside `testDir` changed.
3. Use it in both rule checks: `src/agents/builder.ts` before the commit (HEAD against the working tree), so a bad attempt
   never opens a PR, and `src/agents/gatekeeper.ts` `ruleCheck` (merge base against the branch). Add a small
   `Git.showFile(ref, path)` that returns null for a missing file.
4. `src/agents/scout.ts`: a `python:S117` finding in a public function's signature is added as NEEDS_PERSON with the reason
   `renaming a public parameter changes the API`, one item each like other `needsPersonRules`. Read the source at
   `origin/main`. If it can't be read, queue the finding as today: the guard still stands behind it.

## Tests
- Script (real `python3`): the change of PR #97 (`update(self, E, **F)` → `update(self, other, **F)`) is reported; a private
  rename, a removed `return` and a new private helper are not; multi-line `def`, keyword-only parameters, a deleted file, a
  syntax error.
- Builder: an attempt that renames a public parameter fails with that reason and is not committed.
- Gatekeeper: the same on a PR → REWORK with the reason; a script failure fails closed.
- Scout: S117 on `update` → NEEDS_PERSON; on `_update_from_omd` → QUEUED.

In all 129 crew merges only those two changed a public signature, so this shouldn't block good fixes.
