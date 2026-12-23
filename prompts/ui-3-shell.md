# UI 3 · The front page as a shell that works

Read `AGENTS.md`, `docs/DESIGN.md` (all of it), `src/lib/theme.ts`, `src/lib/replay.ts`, `src/lib/replaypage.ts`, `src/lib/reportpage.ts` and `README.md` first.

`index.html` becomes a page that code writes: `npm run site -- 2026-12-21-2201 --plug 2026-12-23-0032` (`src/site.ts`, `src/lib/shell.ts` for the page, `src/lib/shellpage.ts` for its script, with plain functions as in `replaypage.ts`). It reads
`runs/<id>` and `runs/<plug id>`, never `state/`: take the items from the replay data inside `runs/<id>/REPLAY.html`. One self-contained file with the replay's Content-Security-Policy. The command
fails with a clear message when a run folder or its replay is missing.

The page is a terminal session: a scrollback, and a prompt that is always at the bottom above the status bar. When it opens, three commands have already run; their output is in the HTML, so it shows without JavaScript too.

1. `you@night-crew:~$ night-crew --about`: `NIGHT CREW` at 28px bold, letter-spaced; under it 18px: "You sleep. Five AI agents fix your SonarQube findings, one small pull request at a time."; then slate: "Tirion writes every fix. Nothing merges until
   SonarQube passes. The team runs on Omega."
2. `you@night-crew:~$ sky 2026-12-21`: the night sky, full width, 34vh (min 220px): the same marks and heights as in the replay (share the code). First line above it: `44 merged  8 given up  260 → 187 open issues  7 h, nobody watching`. Below: "Every star is a pull
   request that merged. Point at one." That line is replaced by the mark's time, PR, id and what changed. On the first visit the stars come out one after another within 2.5 s, in the order of the night; a key or a click shows them all.
   Arrow keys move from star to star when the sky has focus. A click runs `show NC-045`.
3. `you@night-crew:~$ help --short`: "Type a command, or pick one:" and the chips `show NC-018`, `agents`, `mistakes`, `replay`, `report`, and `pull the plug` in coral.

**The prompt.** A real input with the block cursor. Enter runs; the command and its output are added to the scrollback, which scrolls to the start of the new output. Up/Down: history. Tab completes commands, ids and agents (and shows the choices when there
are several; with an empty prompt Tab moves focus as usual). Ctrl+L clears. While typing, the best completion shows in slate behind the cursor. Any printable key focuses the prompt unless another input or the sky has focus. The chips stay in
one row above the prompt and change after each command to three or four that make sense next. On a phone the prompt doesn't take focus by itself (the keyboard would cover the page); the chips are the main way there.

**Commands** (names, a one-line help, and the output as rows of text parts with a role: plain, quiet, good, wait, broke, link, command; a command part runs when clicked):
- `help`: all commands in three groups: look around, open, try.
- `agents`: the five, each with its job (README's words) and what it did that night, counted from the log: Scout's scans, Planner's briefs, Builder's Tirion runs, Gatekeeper's merges and refusals, Reporter's report.
- `show <id | #PR>`: title, file, then the item's own events with their times as a small trace (`22:22  planner     wrote the plan`), the result with its mark, the PR link, and `replay from here` (`REPLAY.html#at=22:22&play`). `why <id>` is the same. For an unknown id: what ids look like, and three real ones.
- `log [agent] [HH:MM]`: 12 lines from that time (default: the start), and `more`.
- `merged`, `failed`: the lists, one line each, ids clickable. `failed` says why.
- `mistakes`: "Two merged fixes renamed a public parameter and broke callers. All 765 tests had passed." with `show NC-013` and `show NC-004`; "The crew now compares the public API before and after every fix."; the two PRs and the one that repaired them:
  `https://github.com/ishan5608/boltons-nightcrew/pull/146`.
- `tools`: what Tirion, SonarQube and Omega each do here, in one line each.
- `replay`, `report`, `video`, `code`, `sonar`, `fulllog`: open the page (`runs/<id>/REPLAY.html`, `runs/<id>/MORNING_REPORT.html`, `https://youtu.be/DqeYinEVyM8`, `https://github.com/ishan5608/night-crew`,
  `https://sonarcloud.io/summary/overall?id=ishan5608_night-crew`, `runs/<id>/run.log`). Print the link first, so it also works when a new tab is blocked.
- `history`, `clear`.
- `kill` (also `pull the plug`, `plug`): the scene below.
- For fun, one line each: `sudo <anything>` "Nice try. Not even the crew can merge without SonarQube."; `git push --force` "remote: main is protected. The crew has never pushed to it."; `rm -rf /` "Blocked. Tests can't be deleted either."; `coffee` "Brewing. Your morning report is ready when it is.";
  `exit` "The crew works until 05:01. You can close the tab."; `whoami` "Someone who should be asleep."
- Unknown: `lgo: not a command. Did you mean log?` (edit distance at most 2), else "Type help to see what works here."

**Pull the plug.** First line, slate: "Replay of a real test, from the crew's log of December 23." Then the plug run's own log lines from `run_start` until the last one before the restart, one every 120 ms, as in `run.log` (at most the last 10; time, agent, id, text). Then, after 0.6 s:
`^C`, the page goes dark within 200 ms (everything but the prompt fades to almost nothing, border and cursor turn coral, no flashing), and: "The crew is dead. Its pull request is still open." with one chip, `npm run crew`, and "Start it again." The visitor
types or taps `npm run crew` (`resume` and Enter on the empty prompt work too; any other command says: "Nothing runs here. Start the crew first."). The page comes back and the lines after the restart follow, from `restart_detected` to the first `tirion_start` after it; the `resume` line is highlighted in cyan.
End: "It asked git and GitHub what had already happened, and went on from there. In our drills: 15 kills, 15 clean restarts, nothing merged twice." and, quiet: "NC-176 itself was given up later: SonarQube said no twice." (from the log, only if true.) `Escape` leaves the scene at any point.
With `prefers-reduced-motion` all lines show at once and the page doesn't fade.

**Status bar:** `1:shell` current, `2:replay`, `3:report`, `4:log`, `5:video`, `6:code`. Right: `gate on main: passed`. Digits open nothing here, because people type. Give the replay and the report a `1:shell` link that works on the public site.

Screen readers: the scrollback is a `log` region with `aria-live="polite"`; the timed lines of the scene are announced once, as a whole. Long lines wrap; nothing scrolls sideways at 360px. Description, title and `lang` as now, plus Open Graph title and description.

## Tests
Every command and its aliases, completion, history, suggestions, edit distance, chips after each command, `show` for a merged, a given-up and an unknown item, `log` paging and filters, the scene step by step (kill, wrong command, restart, escape, reduced motion), counts against the log, a plug run without a restart
(clear error), escaping of texts from the log, and the `site` command with a missing run. Add `npm run site` to the README's command table and to `docs/SPEC.md`.

At the end run `npm run typecheck && npm run lint && npm test`, then the `npm run site` command above. Keep functions under SonarQube's complexity limit (15). Don't touch `state/` or anything in `runs/`.
