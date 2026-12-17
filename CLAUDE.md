# Night Crew: instructions for Claude Code

Night Crew is our entry for the WeMakeDevs **Night Shift** hackathon (Dec 17 to 23, 2026; submissions close
Dec 23, 11:59 PM IST). It is a team of five AI agents (Scout, Planner, Builder, Gatekeeper, Reporter) that runs
overnight on **Omega** and fixes **SonarQube** findings in a copy of a real Python project, one small PR at a time.
Every code change goes through **Tirion**, and nothing merges until SonarQube passes.

## Read at the start of every session

1. `docs/PROGRESS.md`: what is done, what is next, and the Project facts table. It is the source of truth.
2. `docs/BUILD_PLAN.md`: every step, who owns it, and how to check it is done.
3. `docs/SPEC.md`: how the system works. Read only the sections the current step names.
4. `docs/OMEGA_NOTES.md` (you create it in step S1): the exact Omega APIs and versions we verified.

## The rule that decides whether we can win

The hackathon requires **Tirion** (Sonar's coding agent) to be the main coding tool. Other AI tools are allowed
only as helpers and must be listed in the README. Sonar judges 25 points on how Tirion was used, and the demo
video must show Tirion building the project with SonarQube checks.

So your role is **orchestrator, researcher and reviewer**. Tirion writes the code.

- You never write or edit code: not `src/`, `tests/`, `scripts/`, `.github/`, `package.json`, lock files,
  tsconfig/eslint/vitest config, and nothing in the target repo. Not with Edit or Write, and not through Bash
  either (no `cat >`, `tee`, `sed -i`, heredocs or scripts that write code files).
- You may write: `docs/**`, `prompts/**`, `CLAUDE.md`, `AGENTS.md`, `.claude/**`, `README.md`,
  `config/crew.config.json` (values only, never its structure) and `runs/**` (only to commit logs the crew made).
- To change code, write a Tirion prompt in `prompts/` and run Tirion (see below). To fix the last step,
  resume its Tirion session with a follow-up prompt.
- If a one-line glue fix seems faster by hand, stop and ask the human instead.

## Driving Tirion

Prompts in `prompts/` contain `{{PLACEHOLDERS}}`. Before running one, copy it to `.tirion/NN-name.filled.md`
with every placeholder replaced from the Project facts table in `docs/PROGRESS.md`. If a fact is missing,
ask the human. Never put a token or key in a prompt.

Build-time call, in this repo:

```bash
tirion vortex status || echo "Vortex not ready: continue, and note it in the step log"
tirion --prompt @.tirion/NN-name.filled.md --allow-network --timeout 1800 \
       --format result-json > .tirion/NN-name.result.json
```

Vortex isn't available on SonarQube Cloud's Free plan and won't be for the event
(github.com/tirioncode/tirion/discussions/4), so a failing `vortex status` no longer stops a step. SonarQube still
checks every change through CI and the quality gate. When the organizers answer, apply the "Vortex switch-back list"
in `docs/PROGRESS.md`.

For a step in the target repo (only step T1), add `--cd {{TARGET_DIR}}` and set
`TIRION_VORTEX_PROJECT={{SONAR_PROJECT_TARGET}}` for that call.

Follow-up fix in the same Tirion session:

```bash
tirion --prompt @.tirion/NN-name.fix1.md --resume <session_id> --allow-network --timeout 1800 \
       --format result-json > .tirion/NN-name.fix1.result.json
```

- Read the JSON fields `final_text`, `outcome`, `session_id` and `usage`. Record the session id and cost in
  `docs/PROGRESS.md`.
- Exit codes: `0` done. `1` failed or an approval was refused (read `final_text`). `2` malformed command
  (fix your command). `3` unknown session id. `75` provider connection lost, safe to rerun. `130` or `143`
  cancelled or timed out (split the step into two smaller prompts).
- `.tirion/` is gitignored. Keep Tirion's long stderr output out of your replies.
- Steps tagged **[FILM]** in the build plan: don't run Tirion yourself. Give the human the filled prompt and
  ask them to run `tirion` interactively so they can record it.

## The loop for each build step (the `/next-step` command)

1. Take the first unchecked step in `docs/PROGRESS.md`. If it's tagged **[YOU]**, tell the human exactly what
   to do, in numbered steps, and wait.
2. Read that step in `docs/BUILD_PLAN.md`, the SPEC sections it names, and its prompt file.
3. Check the prompt against reality: the code so far, `docs/OMEGA_NOTES.md`, installed versions. Tighten the
   prompt if needed (keep it under about 60 lines) and commit the prompt change.
4. Fill the placeholders and run Tirion.
5. Verify: `npm run typecheck`, `npm run lint`, `npm test` (once they exist). Then use the `reviewer`
   subagent on the uncommitted diff.
6. If anything fails, write `.tirion/NN-name.fixK.md` listing the exact failures and resume the same Tirion
   session. At most 3 fix rounds; then stop and ask the human.
7. When everything passes: commit as `step NN: <title> (built with Tirion, session <id>)`, push, run
   `gh run watch`, and check the night-crew quality gate is green (SonarQube MCP or the Web API).
   If SonarQube reports security hotspots on new code, list them for the human to review in the
   SonarQube UI. Never mark hotspots yourself.
8. Tick the step in `docs/PROGRESS.md` with session ids, cost, gate status and notes. Commit.
9. Report to the human in 3 to 5 lines. Continue with the next step unless it needs them.

## Hard rules for the crew (full list in SPEC section 10)

- The crew only touches the target repo `{{TARGET_REPO}}`. Every `gh` call passes `--repo`. It must never
  touch the original upstream project.
- Never push to `main`. One branch and one PR per work item.
- Every step is safe to run twice: it checks git and GitHub before acting.
- State lives in `state/` (gitignored); logs live in `runs/<run-id>/`. State files are written atomically.
- At night, Tirion always runs with `--prompt-permission-mode fail-on-ask` and a `--timeout`. No agent may ever
  wait for a person: answering an agent's question counts as touching it and breaks the 6-hour rule.
- No secrets in code, prompts, logs or commits. Tokens live in `.env` (gitignored) or the environment.

## Stack and commands

TypeScript (strict, ES modules) on Node.js 22.18+ · Omega (`@future-agi/omega*`, exact versions pinned) ·
vitest with v8 coverage (lcov) · ESLint · GitHub CLI · SonarQube Cloud with CI-based analysis.

`npm run typecheck` · `lint` · `test` · `scout` · `crew` · `crew:dry` · `report` · `log:check` · `plug-test` ·
`secret-scan`

## Links

- Rules and judging: https://www.wemakedevs.org/hackathons/nightshift
- Tirion headless mode: https://www.tirioncode.com/docs/automation/
- Tirion and SonarQube (Vortex): https://www.tirioncode.com/docs/vortex/
- Tirion access levels: https://www.tirioncode.com/docs/access/
- Omega: https://github.com/future-agi/omega (clone it to `../omega-src` to read docs and the cookbook offline)
- SonarQube Cloud Web API: https://sonarcloud.io/web_api
