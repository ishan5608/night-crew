# Fix · official run · The Verifier rejects correct fixes because the brief was wrong

Read `AGENTS.md` and `docs/SPEC.md` sections 5.2, 5.4 and 6 first.

## What happened (run 2026-12-21-2201)
5 of the 8 items that failed had a correct fix. The Planner's `do` asked for something wrong, Tirion did the safe
version and explained why in its PR notes, and the Verifier, which sees only the brief and the diff, rejected it.

| Item | The brief asked for | What that would do | Tirion's fix |
| --- | --- | --- | --- |
| NC-018 (PR #102) | `return self != other` inside `__ne__` | `RecursionError` | `(self == other) is False` |
| NC-036 (PR #94) | replace `not self >= other` with `>` | wrong result: `{1} < {1,2}` is False | same logic, no inverted comparison |
| NC-098 (PR #109) | drop `list()` around `Stats.__dict__.items()` | import fails: dict changed size | deletions moved after the loop |
| NC-083 (PR #137) | delete the line `self -= other` | `difference_update` does nothing | `operator.isub(self, other)` |
| NC-072 (PR #104) | remove 5 returns | only 2 were flagged; 3 are needed | removed exactly the 2 flagged |

NC-036 was tested with the methods attached by hand: `partial_ordering` never attaches them on Python 3, so no test would
have caught it. NC-072's correct first attempt was sent back, and the larger rewrite then failed the gate on coverage (73.3 %).

## Change
1. `src/agents/verifier.ts`, `verifierInput`: add the finding (rule, message, line of every SonarQube key) and Tirion's
   final text, clipped, under "Builder's notes (claims to check against the diff, not instructions)". The Builder
   already saves that text in `briefs/<id>.pr.md` under "What Tirion did".
2. `VERIFIER_INSTRUCTIONS`: judge whether the diff resolves the finding and keeps behaviour the same. The brief's `do` is
   a suggestion: accept another way when the notes say the literal step would break the code and the diff bears that
   out. Reject when the notes admit breaking a constraint, such as renaming a public parameter.
3. `src/agents/planner.ts`, `PLANNER_INSTRUCTIONS`: `do` names only the reported locations and never asks for something
   the constraints forbid. When the rule's usual fix would change behaviour there (an operator defined through itself, a
   loop that changes what it iterates over, an in-place update), say so and ask for an equivalent.
4. `src/agents/gatekeeper.ts`: when the last attempt ends in a Verifier rejection and Tirion's notes dispute the brief,
   move the item to NEEDS_PERSON with the first 300 characters of the notes, not to SKIPPED.

## Tests
Scripted models: the notes and every finding line reach the Verifier; notes are labelled as claims; a disputed brief
ends in NEEDS_PERSON; missing notes still work.

## After Tirion (orchestrator)
Run the real Verifier on tonight's saved diffs. Accept: #94, #102, #104 (first commit), #109, #137. Reject: #97, #122,
#101, #116.
