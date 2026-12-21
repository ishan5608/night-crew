# Fix · official run · Target repo: two public parameters were renamed

Work in the target repo (`nightcrew-target`), on the branch you are given. Small change: two methods and their tests.

## What happened (run 2026-12-21-2201)
PR #97 (NC-013) and PR #122 (NC-004) renamed a parameter of a public method to satisfy `python:S117`. Both methods
also take `**F`, so the new name now collides with a keyword of the same name:

| Call | Before the run | Now |
| --- | --- | --- |
| `OrderedMultiDict().update({}, other=1)` | sets `other` | `TypeError: got multiple values for argument 'other'` |
| `QueryParamDict().update({}, other=1)` | sets `other` | same `TypeError` |
| `OrderedMultiDict().update(E={'a': 1})` | sets `a` | `TypeError: missing 1 required positional argument` |
| `LRI().update({}, other_map=1)` | sets `other_map` | `TypeError` |
| `LRI().update(E={'a': 1})` | sets `a` | sets a key named `E` |

## Change
1. `boltons/dictutils.py`, `OrderedMultiDict.update`: signature back to `def update(self, E, **F)`, with the body and
   comment using `E` as before PR #97. Leave the private helpers `_update_from_omd` and `_update_from_pairs` as they are.
2. `boltons/cacheutils.py`, `LRI.update`: signature back to `def update(self, E=(), **F)`, as before PR #122.
3. Add tests in `tests/test_dictutils.py` and `tests/test_cacheutils.py` for every call in the table.

Don't touch other files. Don't add `NOSONAR` or any other suppression. Don't commit, push or create branches.

## After Tirion (orchestrator)
Open a PR; never push to main. SonarQube will report `python:S117` on `E` again in both methods. That is expected:
those findings need a person. If the PR's gate fails only because of them, ask the user to mark them Accepted in SonarQube.
