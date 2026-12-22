# Film · Morning report: what it fixed, by rule

Read `AGENTS.md` and `docs/SPEC.md` section 8.3 first. Small step: `src/agents/reporter.ts` and its tests only.

The morning report lists 44 merged fixes one by one. A reader first wants to know what kind of work the crew did.

## Change
Add a section "What it fixed, by rule" right after "Hour by hour", in both the Markdown and the HTML report:

| Rule | Merged | Didn't make it |
| --- | --- | --- |
| python:S3626 | 20 | 1 |

- One row per SonarQube rule, from the items' `rule`. Coverage items have no rule: show them as `coverage`.
- Sort by merged, then by rule. Show at most 8 rows, then "and N more rules".
- Computed from the facts, never written by the model. Leave the section out when nothing was tried.

## Tests
A fixture with several rules: the order, the counts, a coverage row, the "and N more rules" line, and the empty case.

Run `npm run typecheck && npm run lint && npm test` at the end.
