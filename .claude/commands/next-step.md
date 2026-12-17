---
description: Run the next build step from docs/PROGRESS.md (Tirion writes the code, you orchestrate and review)
argument-hint: "[optional step id, e.g. 05]"
---

Run one build step of Night Crew. If an argument was given, run step $ARGUMENTS; otherwise take the first
unchecked step in `docs/PROGRESS.md`.

1. Read `docs/PROGRESS.md` (including the Project facts table), the step in `docs/BUILD_PLAN.md`, the SPEC
   sections it names, and `docs/OMEGA_NOTES.md` if it exists.
2. If the step is tagged **[YOU]**, give the human numbered instructions and stop. If it's tagged **[FILM]**,
   prepare the filled prompt and ask the human to run Tirion interactively, then continue from step 5 once
   they say it's done.
3. Check the step's prompt in `prompts/` against the code so far and `docs/OMEGA_NOTES.md`. Improve it if
   needed (under about 60 lines) and commit the prompt change. Then write `.tirion/<step>.filled.md` with
   every `{{PLACEHOLDER}}` replaced from Project facts. If a fact is missing, ask the human and stop.
4. Run `tirion vortex status` (if it isn't ready, continue and note "Vortex unavailable" in the step log; see
   `CLAUDE.md`), then run Tirion headless exactly as `CLAUDE.md` says. Save the result JSON.
5. Run `npm run typecheck`, `npm run lint`, `npm test` (if they exist yet), then use the `reviewer` subagent
   on the uncommitted diff.
6. If there are failures or the reviewer says NEEDS FIXES, write `.tirion/<step>.fixK.md` with the exact
   problems and resume the same Tirion session. Repeat at most 3 times, then stop and ask the human.
7. When it passes: `git add -A`, commit as `step <id>: <title> (built with Tirion, session <session_id>)`,
   push, `gh run watch`, then check the night-crew quality gate. List any security hotspots for the human.
8. Tick the step in `docs/PROGRESS.md` and fill its row in the Step log table (date, session ids, cost from
   `usage`, gate status, notes). Commit and push.
9. Tell the human in 3 to 5 lines what was built, what it cost, and what the next step needs from them.

Never edit code yourself. Never run the crew against the target repo unless the step says so.
