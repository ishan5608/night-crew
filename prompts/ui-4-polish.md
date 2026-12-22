# UI 4 · Polish after looking at the pages in a browser

Read `docs/DESIGN.md` first. All three pages work. These are the points from the review.

## Report
1. The whole first paragraph is the 18px lead: "Good morning. While you slept, the crew merged 44 fixes and took SonarQube from 260 open issues to 187. The gate on main is green." In the HTML only, "Your turn" ends with "Start with the first one." (the list is a list
   now, not tables). The Markdown keeps its words.
2. Six rows say the same "Tirion and the Verifier disagree." A closed row must tell which case it is: first the finding (the item's title without its file, e.g. `Use the opposite operator ("!=") instead.`), then in slate the kind: `disagreement`, `SonarQube said no`,
   `changed the public API`, `needs a person`. The reason moves into the open part. In an open API case drop "What changed", which repeats the row, and show the file and the signature change once.
3. Rules: chips that flow in rows instead of one per line, meaning first: `20 a return that does nothing` with the rule id in slate after it on wide screens only (the id stays in the accessible name). Show the first 6, then `+6 more`. How many didn't make it moves into the chip's title and accessible name.
4. Hour bars: use the panel's width, 4 characters per merge on wide screens and 2 on a phone. Bars start at the same column, and so do the numbers and the `replay` links.
5. On a phone (below 800px): the panel title has no progress bar, so it stays on one line in the border; the `Keys` button is hidden; no gap between the title and the first row is lost.
6. The merged table on a phone: time, id and PR on the first line, what changed under it.

## Replay
7. In `now` there is a large empty area between the result and the counters on big screens. Use it for this item's own trace: its last events as `22:57 planner wrote the plan`, in slate, as many as fit; none at small heights. Computed from `t` like everything else.
8. The playhead crosses the legend text of the sky: start the line under that text row.
9. In find, the results start right under the "9 events match." line, not at the bottom.
10. The buttons at the bottom keep even, small gaps and stay left-aligned; `Whole night in` and `Keys` go to the right end.

## Shell
11. On wide screens the sky uses the full width of the page, not 84ch. Text keeps its measure.
12. `help --short` and the row above the prompt show the same choices twice. With JavaScript the third block only says: "Type a command, or pick one below. `help` lists them all." Without JavaScript it keeps links to the replay, the report, the video and the code.
13. In the plug scene each log line is one line on screens from 800px on (cut with an ellipsis, the full text in `title`); only the `resume` line may wrap. Lines other than `resume` are in slate, so that one stands out.
14. `show`: "looked it up again after a merge" instead of "looked up it again"; "gave up on it" without the reason, because the result line right below gives it.
15. The video and code links come from `siteLinks` in the config, like in the replay and the report, so that they are set in one place. The report's status bar gets the same `1:shell` link as the replay, if it doesn't have it yet.
16. The sky's own line ("Every star is a pull request that merged. Point at one.") says "Tap one." when the main pointer is a finger. Then the prompt also must not take focus when the page opens.

## Tests
Update the ones that change, add one for each numbered point where code decides something. At the end run `npm run typecheck && npm run lint && npm test`, `npm run replay -- 2026-12-21-2201`, then `npm run site -- 2026-12-21-2201 --plug 2026-12-23-0032`. Don't run `npm run report`. Don't touch `state/`.
