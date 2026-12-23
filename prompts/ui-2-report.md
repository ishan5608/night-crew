# UI 2 · The morning report as a handover you can work through

Read `AGENTS.md`, `docs/DESIGN.md` (all of it), `docs/SPEC.md` 8.3, `src/lib/theme.ts`, `src/lib/replaypage.ts` (how page functions are copied and tested) and the HTML part of `src/agents/reporter.ts` first.

`MORNING_REPORT.html` gets the terminal look and becomes a tool: the reader decides, item by item, and leaves with one command to paste. Facts, words and order of the
Markdown report don't change. Move the HTML rendering out of `reporter.ts` into `src/agents/reporthtml.ts`, and the page's own script into `src/lib/reportpage.ts` (plain functions, like `replaypage.ts`).

- **Header:** `night-crew report` · `night of Dec 21 to 22` · the run line in slate. Then the greeting: its first sentence in 18px, then one row of numbers without boxes: `44 merged  8 didn't make it  260 → 187 open issues
  88.8% coverage  $7.02`, number in its colour, label in slate.
- **`Your turn`**, a panel right after the greeting. Its title carries the progress: `your turn ─ 3 of 10 decided` and a bar of block characters. One row for each item of "Look at these first", "Needs a person" and "Didn't make it", in that order.
  A row shows the mark (coral `!` for a changed public API, `▲`, amber `×`), id, one short sentence and the PR link. Open it (click, Enter; the first is open) and it shows the case:
  - Public API: what changed, and why it matters. Choices: `Put the old name back`, `Release as a breaking change`.
  - A disagreement: two columns, "The Verifier says" and "Tirion says" (one under the other on a phone). Choices: `Tirion is right: try again`, `The Verifier is right: leave it`.
  - SonarQube or a check said no: the reason. Choices: `Try again`, `I'll fix it by hand`.
  - Needs a person: the reason and the advice of today. Choices: `Try again`, `I'll look at it`.
  Choices are real radio buttons, shown as `( )` and `(•)`. Choosing marks the row `✓` and moves focus to the next open row; "Undo" takes it back. The choice is kept in `localStorage` for this run id, and the page also works
  when storage isn't available.
- **`Handover`**, a line at the end of that panel: with choices to try again, the command `npm run requeue -- NC-018 NC-083` and a `Copy command` button, which says `Copied` for two seconds; if copying isn't allowed it selects the text. Below it, in words, what else was decided:
  `By hand: NC-072. Put the old name back: NC-013.` When all rows are decided: "All decided. Go get a coffee."
- **Crew notes:** three lines, `scout ›`, `gatekeeper ›`, `builder ›`, agent in blue.
- **`Hour by hour`:** a bar per hour made of `█` in cyan with the number after it, one line per hour. A click on an hour filters the merged list to it; a small `replay 02:00` link opens `REPLAY.html#at=02:00&play`.
- **`Merged (44)`:** a filter input (key `/`), and the rules of "What it fixed, by rule" as buttons with their counts. Filter by text, id, PR, rule and hour; the count follows: `12 of 44`. "Clear" removes all filters. Columns: time, id, what changed, rule, PR. Without a filter the first 10 show, then `Show all 44`.
  "What it fixed, by rule" is this row of buttons, with what each rule means in plain words when known (a small map for the rules in `runs/2026-12-21-2201`, else only the rule id), and how many didn't make it.
- **Up next** and **Small print** as today, in slate.
- **Status bar:** `3:report` current, `2:replay` → `REPLAY.html`, `4:log` → `run.log`, shell/video/code as in the replay. Digits open windows here. Right: `3 of 10 decided`.
- **Keys:** `j`/`k` or arrows move between rows of `your turn`, Enter opens, `1`... are windows, `/` filters, `c` copies the command, `?` shows the keys.
- **Without JavaScript** all rows are open, the choices, filter and buttons are hidden, and all merged fixes show in a `<details>`.
- A report with nothing to decide shows `your turn ─ nothing needs you` and the coffee line, no rows. A dry run and a run without merges must look right too.

The merged items need their time and rule in the page: take them from the facts. Every attempted item still appears exactly once outside "Look at these first". Mask as today. The replay's Content-Security-Policy applies here too.

## Also, from the review of UI 1
- The replay that the Reporter writes gets the `1:shell` link too: pass `home` in `replaySafely`.
- New optional config values `siteLinks.video` and `siteLinks.code` (URLs, default ""), used by the status bar of the replay and the report. Set them in `config/crew.config.json`: `https://youtu.be/DqeYinEVyM8` and
  `https://github.com/ishan5608/night-crew`.
- In the replay's `now` panel: a space between a pipeline mark and its word, and the pipeline at 18px where there is room (it must still fit at 1280×640).

## Tests
Move and update the HTML tests. New: every case type with its choices, progress and command from choices (none, some, all, undo), storage missing or broken, copy allowed and refused, filters alone and together, clear, empty result, `Show all`, no-JavaScript state, nothing to decide, texts set with `textContent`, `COLOURS` and its last uses gone.

Update `docs/SPEC.md` 8.3 (what the HTML report does). At the end run `npm run typecheck && npm run lint && npm test`. Keep functions under SonarQube's complexity limit (15). Don't touch `runs/`, `state/` or `index.html`.
