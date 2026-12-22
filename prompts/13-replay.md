# Step 13 · Replay the night

Read `AGENTS.md` and `docs/SPEC.md` sections 8.1 to 8.3 first. New, self-contained feature.

## Why
A night is 1,300 log lines over 7 hours. Nobody reads all of that. One page that plays the real log in about a minute shows
who did what, what the gate blocked, and that the crew never stopped.

## Build
1. `src/lib/replay.ts`
   - `replayData(runDir)`: read `run.log.jsonl` and `metrics.jsonl`, return small typed data: run id, time zone, start, end,
     the events worth showing (time, agent, item, event, short text), each item's end (merged or skipped, time, PR url,
     title or reason), open issues over time, restarts. Leave out heartbeats and `gate_warning`. Cut texts at 140
     characters. Only http(s) URLs. A broken last line is skipped, like the other readers do.
   - `replayHtml(data)`: one self-contained page. No external files, fonts or requests. Reuse the morning report's
     colours and `escapeHtml`. The data goes in a `<script type="application/json">` block with `<` escaped.
2. `npm run replay -- <run-id>` writes `runs/<run-id>/REPLAY.html` (atomic write, like the report). Unknown run → a clear
   message and exit code 2. It never changes the log files.
3. The Reporter writes it at the end of a run too, and both morning reports link to it right under the headline ("Watch the
   night"). If it fails, log a warning, leave the link out and go on.

## The page
- Top line: "Night Crew · replay of the real log", the run id and date, and a large clock in the run's time zone.
- Below it, large: the item the crew works on now (id, title, file). It's the only text that stays long enough to read at full
  speed: an item takes about 8 minutes, which is 0.8 seconds in a 40-second replay.
- Five cards in one row: Scout, Planner, Builder, Gatekeeper, Reporter. The agent that acts lights up and shows what it does
  in plain words with the item id, for example "Tirion is fixing NC-018 (try 2)", "SonarQube said no: new coverage 15.8%",
  "Merged PR #140". The other cards are dimmed and keep their last line. A card lights up at once and fades over about half a
  second, so at full speed it looks like work moving from agent to agent, not like flicker. Never more than 3 flashes a second
  of a large area. An idle hour says so: "Nothing left to fix. Scout looks again every few minutes."
- When something merges, a small green mark drops onto the timeline; a skip drops a red one.
- Four counters that move: merged, open issues, given up, Tirion cost so far.
- A timeline of the whole night: a green mark per merge, a red one per skip, a line per restart, hours below. A playhead
  moves over it. Click or drag to seek. A mark shows item and PR on hover, and a click on it opens the PR.
- The last 6 events as a list, newest first.
- Controls: play or pause (also the space bar), start again, and the whole night in 30, 60 or 120 seconds. Default 60.
  `#seconds=40&play` in the address starts it directly, for a screen recording. `#at=23:41` opens it paused at that time, so
  a moment can be linked; the picture must then be complete in the first frame, without any running animation.
- Everything fits without scrolling at 1280×720 and 1920×1080, with text readable in a video. One column on a phone.
- Time runs evenly: an idle hour stays an idle hour. Seeking backwards must give the same picture as playing to that point,
  so compute the state from the time, never by adding up steps.
- It starts paused when the visitor prefers reduced motion. Buttons work with the keyboard and have labels. Don't use red
  and green as the only difference between marks: give them different shapes.

Keep the page's script small and split into functions. Put the state-at-time logic in plain functions that the page
and the tests share, so it's really tested, not only the HTML text.

## Tests
A short fixture log with a merge, a gate failure with rework, a skip, a restart and a broken last line: the data; the state
at several times, forwards and backwards; text with `</script>` and `<b>` stays text; a `javascript:` URL is dropped; the
command writes the file and leaves the log unchanged; a failing replay doesn't fail the report.

Run `npm run typecheck && npm run lint && npm test`, then `npm run replay -- 2026-12-21-2201` and tell me the file size.
