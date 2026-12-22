# Fix · Needless waits after a person's merge, and three details in the morning report

Read `AGENTS.md` first. Four independent points, found while checking steps F4 and F8.

## 1. The crew waits 20 minutes for nothing after a person merges a PR
`analysedSince` (`src/agents/scout.ts`) accepts SonarQube's last analysis only when its revision is one of the crew's own merges.
When a person merged something later (soon true for the target: PR #146), the analysed commit is unknown, so `mustWaitForAnalysis`
(`src/crew.ts`) lets every item with an earlier merge to its file wait for `gateWaitMinutes`. Requeued items have no `refreshedAt`
in that case, so all of them wait. A short run would do nothing for 20 minutes.

`coversMerge` in the same file already does it right: git says whether the analysed commit contains the merge. Use one helper for
both places. In the crew: when git doesn't know the analysed commit, fetch once and ask again. If git still can't tell, wait as today.
`npm run scout` stays read-only and never fetches.

Test with a whole run: two requeued items in a file with earlier merges, the last analysis on a commit that isn't a crew merge but
contains them all → both are refreshed and start at once, no `analysis_wait`. And the opposite: the analysed commit doesn't contain
the merge → it waits as today.

## 2. "Hour by hour" shows 7, 8 and 9 merges as equally high
In the HTML, `.bar i` gets its height in percent of a column that also holds the two labels, so the highest bars are squeezed to the
same height. Give the bars their own box with a fixed height, so that 9 is the full height and 8 is 8/9 of it. Same look otherwise.
Test the structure, and check it in a browser if you can.

## 3. Say why the report uses template text, and try the second model first
The Reporter's model allows 20 calls a day. When they are used up, the report silently falls back to template text.
- `reportWords`: when the first model fails (error or no valid answer), try `config.models.planner` once. It has its own daily limit.
  Both calls count against the caps.
- When it is template text in the end, say why in "Small print", in plain words: `The wording in this report comes from templates,
  because the model's daily limit was used up.` (HTTP 429), `… because the model call limit of this run was reached.` or `… because the
  model gave no usable answer.` Never the raw error, which can be long and hold URLs. `npm run report` prints the same sentence.

## 4. A command must not break in the middle
In the HTML, `npm run requeue -- NC-072` wraps between the two dashes. Keep each command on one line.

Finish with `npm run typecheck && npm run lint && npm test`. Don't touch `docs/`, `runs/` or `state/`.
