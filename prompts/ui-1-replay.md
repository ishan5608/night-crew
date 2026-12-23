# UI 1 · Shared terminal look, and the replay as a terminal app

Read `AGENTS.md`, `docs/DESIGN.md` (all of it), `docs/SPEC.md` 8.3, `src/lib/replay.ts`, `src/lib/replaypage.ts`, `src/lib/html.ts` and their tests first.

## 1. Shared look: `src/lib/theme.ts`
The colours, the base CSS (reset, type, panel, status bar, key hints, focus, cursor, links, buttons, inputs) and helpers that return HTML for a panel and for
the status bar. The replay uses it now; the report and the shell get it in the next two steps, so leave `reporter.ts` and `index.html` alone. `COLOURS` in
`html.ts` stays until the report moves. Status bar links are passed in: window name, href, current.

## 2. The replay page
Same data, same `ReplayData`, same address options (`#at=02:20`, `#seconds=40&play`), same `window.nightSeek(k)`, same rule that the picture is computed
from the time only. New layout; it must fit without scrolling at 1280×640 and at 1920×930, and use the room at both (size with `clamp`/`vh`, base 15px or more).

- **Header line:** `night-crew replay` · date and run id in slate · at the right the clock, large (28px or more), and the zone.
- **Panel `crew`** (left, about 26%): five rows, keys `1` to `5`. Each: number, agent, role in slate, and what it did last. The agent that acts now has a braille
  spinner (`⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏`, chosen from the time, so seeking gives the same picture) and a raised background; others fade as today. A click or its key
  filters the log to that agent; again clears it.
- **Panel `now`** (middle): item id (large, blue), finding, file. Below it the item's **pipeline**: `plan ─ fix ─ tests ─ PR ─ gate ─ merge`, each step `✓` done (cyan), spinner
  for the running one, `·` not yet, `×` failed (amber), plus `try 2` when it was sent back. Compute it from the item's events up to `t` (`plan_written`, `tirion_start`,
  `tirion_end`, `tests_pass`, `pr_opened`, `gate_pass`, `gate_fail`, `verifier_reject`, `rework`, `merged`, `skipped`). Then one line with the result, and the four counters in one
  row: merged, open issues, given up, Tirion cost.
- **Panel `log`** (right, about 32%): the last events up to `t`, newest at the bottom like `tail -f`, as many as fit; time in slate, agent in blue, text. Merged lines have a cyan `●`,
  refusals and give-ups an amber `×`. A click on a line jumps to its time and pauses.
- **Panel `sky`** (full width, at least 24% of the height): time runs left to right with the hours under it. Every merged item is a star, every given-up item an amber `×`. The height of a mark comes from a hash of
  the item id, so it is always the same and marks don't form a line; keep marks apart (no overlap at 1280). Stars have three sizes, by how long the item took. A mark appears at its time; before that its place is empty. The
  playhead is a thin cyan line over the full height, and the whole panel can be clicked and dragged to seek; the range input stays for keyboard and screen readers.
  Restarts are dashed amber lines.
- **Point at a mark** (hover, focus or tap): a line at the panel's top shows time, PR, item id and what changed. **Click it:** pause, jump there, and `now` shows that item with an
  "Open PR #95" link. The mark stays a link for middle-click and without JavaScript.
- **Bottom line above the status bar:** buttons with their keys: `Play [space]`, `-1 min [←]`, `+1 min [→]`, `Previous [p]` and `Next star [n]` (the previous or next mark), `Find [/]`, `Whole night in 30 s 60 s 120 s`,
  `Keys [?]`.
- **Find `/`:** an input over the log; it filters all events of the night (not only up to `t`) by text, item id, PR number or `HH:MM`. Up/down choose, Enter jumps and pauses, Escape closes. It says how many
  match, and "No event matches." when none do.
- **Keys `?`:** a small dialog with all keys. Escape closes it and focus goes back.
- **Below 800px:** one column: clock, now, sky (160px high, drag works), buttons, crew, log (last 8). The page scrolls.
- **Status bar:** `2:replay` current, `3:report` → `MORNING_REPORT.html`, `4:log` → `run.log`; the shell only when an optional `home` URL is given (from `reportBaseUrl`: `<reportBaseUrl>/..`), and
  then also video and code when given. Right text: `44 merged · 8 given up`. Digits filter agents here, so no digit opens a window.

Split the page's functions into small ones; each must stay a plain function in `PAGE_FUNCTIONS` (see the file's header comment), and be tested like the ones there now.

## Tests
Update the tests that check the old layout. New ones: the pipeline for each event order (normal, sent back, given up, still running), spinner frame from `t`, mark heights stable and not
overlapping for 60 items, filter by agent, find (text, id, PR, time, none), next/previous mark at both ends, keys ignored while typing, texts set with `textContent`, status bar with and without `home`, and the
address options as before.

At the end run `npm run typecheck && npm run lint && npm test`, then `npm run replay -- 2026-12-21-2201`. Keep functions under SonarQube's complexity limit (15). Don't touch `state/`, `index.html` or anything in `runs/`
except that `REPLAY.html`.
