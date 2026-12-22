# Fix · The morning report as a real handover

Read `AGENTS.md` and `docs/SPEC.md` section 8.3 first. Work in `src/agents/reporter.ts`, `src/lib/config.ts` and their tests; use
`src/lib/publicapi.ts` as it is. Update `docs/SPEC.md` 8.3 at the end so its example matches.

The report is judged on: clear, useful, honest about what went wrong, fun to read. A person reads it half awake. Today it
opens with one dense paragraph, says "0 need a person" although 8 items wait for a decision, and never mentions the worst
thing of the night: two merged fixes (NC-013, NC-004) broke public methods.

## 1. Good morning
Replace the paragraph under "Headline" in both formats with a short greeting, written by code from the facts:

> Good morning. While you slept, the crew merged 44 fixes and took SonarQube from 260 open issues to 187. The gate on main is green.
>
> **Your turn:** 2 merged fixes changed the public API, and 8 items didn't make it. Start with the first table.

- "Your turn" names only counts above zero (API changes, needs a person, didn't make it, still in flight). When all are zero:
  "Nothing needs you. Go get a coffee." When nothing merged, say so plainly instead of "merged 0 fixes".
- The other numbers (confirmed closed, findings left, already fixed by another merge, coverage, tried) move to one line below it,
  without parts that are zero or didn't change. The HTML tiles stay, but a tile with "0" for "need a person" is left out.
- The Discord summary and the GitHub issue start with the same greeting.

## 2. Look at these first
A new section right after the crew notes, only when it has rows: merged fixes that changed the public API.
- When the report is written, run `publicApiProblems` for every item merged in this run, from the parent of its `mergeSha` to
  `mergeSha`, in the target repo. Read-only: no checkout, no fetch.
- Columns: Item, What changed (the problem in plain words), PR, What a person should do ("Put the old name back, or release it as a
  breaking change.").
- Intro line: "These passed every test and the SonarQube gate, and were merged. A check of the public API, run when this report was
  written, says they can break code that uses the library."
- These items stay in the Merged table too, and the counts don't change.
- A commit that isn't in the local repo, or a check that can't run, never stops or delays the report by more than 60 s in all. Then
  the small print says how many merges weren't checked.

## 3. Easier to read
- "Didn't make it": two groups with their own intro line, disagreements first: "Tirion and the Verifier disagree. One of them is
  wrong, and the crew didn't guess." and "SonarQube or a check said no." (everything else). In the first group the columns are Item, The Verifier says, Tirion
  says, PR, and one line under the table tells once what to do, with the `npm run requeue` command, instead of in every row.
- The Merged table goes in a closed `<details>` with the summary "All 44 merged fixes", in Markdown (blank lines around the table, so that
  GitHub renders it) and in HTML. Open when there are 10 or fewer. The section title stays.

## 4. Links that open
GitHub shows `REPLAY.html` as source code. Add an optional config value `reportBaseUrl` (a URL string, default ""). When it is set, the
Markdown report links to `<reportBaseUrl>/<run-id>/REPLAY.html` ("Watch the night") and `<reportBaseUrl>/<run-id>/MORNING_REPORT.html`
("Open this report as a page"). When it is empty, as today. The HTML report keeps its relative link.

## Rules
Everything is computed by code; the model writes only what it writes today. Mask as today. `npm run report` must still leave the run's log files unchanged.

## Tests
The greeting (normal, nothing to do, nothing merged, each count alone), the API section (two problems, none, a missing commit, a failing
or slow check), both groups and each group alone, `<details>` at 10 and 11 merges in both formats, links with and without
`reportBaseUrl`, and that every attempted item still appears exactly once outside "Look at these first".

Run `npm run typecheck && npm run lint && npm test` at the end. Don't touch `runs/` or `state/`.
