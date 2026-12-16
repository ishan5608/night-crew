# Night Crew kit: start here

This folder is a ready-made brief for Claude Code. It holds the plan, the technical spec and one Tirion prompt
for each build step. Claude Code reads it, runs Tirion to write every piece of code, reviews what Tirion wrote,
tests it, commits it, and tells you whenever a step needs you.

Claude Code orchestrates, Tirion writes the code. That keeps you inside the Night Shift rule that Tirion must be
your main coding tool. List Claude Code in your README as a helper for planning, review and docs.

## What's inside

| File | For | What it is |
| --- | --- | --- |
| `CLAUDE.md` | Claude Code | Its role, the rules, how to drive Tirion. Loaded automatically. |
| `AGENTS.md` | Tirion | Coding rules: TypeScript style, tests, what not to touch. |
| `.claude/` | Claude Code | Permissions (it can't edit code), a reviewer subagent, and the commands `/next-step`, `/review-last`, `/log-review`. |
| `docs/SPEC.md` | Both | How Night Crew works: agents, state machine, restart, logs, config, guardrails, integrations. |
| `docs/BUILD_PLAN.md` | Both | Every step from tonight to submission, who owns it, and how to check it's done. |
| `docs/PROGRESS.md` | Both | Checklist, Project facts table, and a step log. Claude Code keeps it up to date. |
| `docs/RUNBOOK.md` | You | The overnight run, the pull-the-plug drill, the demo video, and the submission checklist. |
| `prompts/` | Tirion | One prompt per build step (01 to 12, plus T1 for the target repo). |

## Tonight (Dec 16, before 12:01 AM IST)

1. Do Phase 0 in `docs/BUILD_PLAN.md`: accounts, installs, and picking the target repo.
2. Fill in the **Project facts** table at the top of `docs/PROGRESS.md`. Claude Code puts these values into the
   prompts, so it can't start without them.
3. Don't create the `night-crew` repo yet. The rules say it must be started during the hackathon.

To let Claude Code compare target repos tonight, open a terminal in an empty folder next to this kit, run
`claude`, and paste:

```text
I'm choosing a target repo for a hackathon project. Read ../night-crew-kit/docs/BUILD_PLAN.md, Phase 0.
Candidates: <url 1>, <url 2>, <url 3>.
For each one: clone it into ./candidates/, check the license, count Python lines outside tests,
create a virtual environment, install it with its test dependencies, run
`coverage run -m pytest -q` with a 5-minute limit, then `coverage report`.
Give me a table: license, lines, test time, failures, network use, coverage %.
Recommend one using the Phase 0 criteria. Don't change any repo.
```

## After 12:01 AM on Dec 17

```bash
gh repo create ishan5608/night-crew --public --clone
cd night-crew
cp -r ../night-crew-kit/. .          # copies hidden folders too (.claude)
rm START-HERE.md                     # optional
git add -A
git commit -m "Planning kit: spec, build plan, Tirion prompts"
git push -u origin main
claude
```

Then type `/next-step` in Claude Code. It works through the steps in order, stops whenever a step is tagged
**[YOU]**, and tells you exactly what to do. Run `/next-step` again to continue.

If Claude Code asks permission for a command you don't recognise, read it first. It's set up so it can't
edit code files, only plans, prompts and docs.

## Three things only you can do

- **Sign-ins and secrets.** Type tokens yourself (`gh secret set`, `.env`, `/config vortex`). Never paste
  them into a chat.
- **Start the overnight runs** and leave them alone. Answering an agent counts as touching it.
- **Record the demo video** and **submit** on the WeMakeDevs page.
