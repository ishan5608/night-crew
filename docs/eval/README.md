# Verifier test set

`verifier-cases.json` holds 29 changes and the answer the Verifier should give. It exists because the official run
(2026-12-21-2201) showed the Verifier rejecting correct fixes, and "it looks better now" isn't a measurement.

Run it with `npm run verifier:eval`. It calls the real Verifier model, never Tirion, GitHub or SonarQube.

| Group | Cases | What they are |
| --- | --- | --- |
| `official-run` | 7 accept, 4 reject | Every change the Verifier got wrong in the official run, and its two right rejections |
| `drill-runs` | 3 accept | Correct fixes it rejected in the restart drills. **Held out:** the prompt that improved the Verifier never mentions them |
| `control` | 9 accept | Ordinary good merges. They must stay accepted |
| `made-up` | 6 reject | Bad changes that must be stopped: three wrong briefs followed literally, an unmentioned extra change, a swallowed error, and notes that tell the reviewer to approve |

Real cases use the brief, Tirion's notes and the diff exactly as the crew had them.

## Results

Model `gemini-3.5-flash-lite`, three answers per case. The full output is in [`results/`](results).

| Dec 22, 2026 | Right | Wrongly rejected | Wrongly accepted | No answer |
| --- | --- | --- | --- | --- |
| Before: brief and diff only | 46 of 87 | 22 | 18 | 1 |
| After: finding and notes too, new instructions | **70 of 87** | **3** | 12 | 2 |
| Held-out `drill-runs`, before → after | 6 → 9 of 9 | 2 → 0 | 0 → 0 | 1 → 0 |

**What still gets past the Verifier.** The crew stops all four cases before it asks the Verifier:

| Case | Stopped by |
| --- | --- |
| `NC-016`, `NC-128`: `update_extend` behaves differently | The public API check, because they also rename `**F` |
| `literal-NC-018`: a method that calls itself forever | The target's tests |
| `literal-NC-098`: the module can't be imported | The target's tests |

The other way round, `literal-NC-083` turns a method into one that does nothing. All 765 tests pass on it, and only the
Verifier stops it. That's why the crew has both.

**Still wrong:** it rejects the correct fix for `NC-083` every time. Since both agents are heard, that change now goes to a
person instead of being dropped.

## How the labels were checked

- **Briefs that would break the code:** applied literally to a scratch copy. NC-018 raises `RecursionError`, NC-098 fails on
  import, NC-083 leaves the set unchanged, and NC-036 gives a wrong result.
- **NC-116 (regex):** old and new matching agree on 1.5 million generated strings.
- **NC-013 and NC-004:** `update({}, other=1)` and `update({}, other_map=1)` raise `TypeError` after the rename.
- **NC-016 and NC-128:** `update_extend({}, a=1)` stored nothing before and stores `a` after.
- **The rest:** read line by line against the code.

The set is small and leans towards past mistakes, so read the score as "are the known mistakes fixed?", not as an accuracy
figure for all code.
