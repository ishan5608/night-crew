# Night Crew: runbook

For the human. The overnight runs, the pull-the-plug drill, the README, the demo video, and submission.

## The overnight run

Aim for 7 to 8 hours so a slow start or a long last item still leaves more than 6. If the crew crashes partway,
don't restart it and call it one run: use a spare night. Answering or restarting anything during the run counts
as touching the agents.

### Before you start (by 10 PM)

- [ ] Plug in the laptop and stop it sleeping:
  - macOS: start the crew as `caffeinate -dims npm run crew -- --hours 8`.
  - Linux / WSL: `systemd-inhibit --what=idle:sleep npm run crew -- --hours 8` (on WSL, also set Windows to never
    sleep).
  - Windows: Settings → Power → sleep Never when plugged in; lid close action "Do nothing".
- [ ] Pause automatic updates and restarts for the night.
- [ ] Make sure the internet stays on all night. If your hostel Wi-Fi switches off at night, find out tonight and
      set up another connection.
- [ ] Logins: `gh auth status`, one SonarQube API call (Claude Code can do it), and your
      model provider's remaining balance.
- [ ] `npm run scout`: at least 60 open items.
- [ ] Target repo on a clean, up-to-date `main`.
- [ ] `npm run plug-test` passed today.
- [ ] `npm run crew:dry` for about 10 minutes (everything except push, PR and merge), then stop it with the
      `STOP` file and delete the file.
- [ ] Commit and push the code, then tag it: `git tag run-<n> && git push --tags`.

### Start

- [ ] Start inside tmux so closing a window doesn't kill it: `tmux new -s crew`, then the command above.
- [ ] Screen-record the first minute (demo footage).

### During the night

Reading the log is fine, even from your phone. Changing, answering or restarting anything is not. Sleep.

### In the morning

- [ ] Let it reach `--hours`, or create the `STOP` file once it has passed 7 hours.
- [ ] `npm run log:check -- runs/<run-id>`: must say at least 6 hours, no gap over 10 minutes, no double merges.
- [ ] `npm run secret-scan`, then commit the whole `runs/<run-id>/` folder.
- [ ] Screenshot the target's SonarQube overview (before and after) for the README and video.
- [ ] Ask Claude Code for `/log-review <run-id>`.

## The pull-the-plug test, the way judges do it

1. Start `npm run crew`.
2. Wait until the log shows `tirion_start` (Tirion is mid-fix).
3. Close the terminal window (don't press Ctrl+C politely).
4. Open a new terminal, `cd` into the repo, run `npm run crew`.
5. Check the resume line: right item, right step, "Skipping N items already merged", and no merged item is
   touched again. `npm run log:check` confirms no double merges.

Practise this until it's boring, and film one good take for the video.

## README outline (Claude Code drafts it on Day 5)

1. One-line pitch and the SonarQube quality gate badge for `night-crew`.
2. Results: the headline from the best morning report, a link to its `runs/` folder, SonarQube before/after.
3. How it works: architecture diagram and one line per agent.
4. How Tirion and SonarQube are used: `prompts/` shows Tirion built each step; SonarQube CI checks and the quality gate on every push and PR (findings Tirion fixed: S4036, S8786); the Builder calls
   `tirion --prompt`; branch protection requires the SonarQube check.
5. How Omega is used: five roles, crash-safe workflows, work queue, budget, approval policy, trace file.
6. Run it yourself: requirements, config, `npm run crew`, `npm run crew:dry`, the `STOP` file.
7. Pull-the-plug test: close the terminal, run `npm run crew` again, what the resume line says.
8. Guardrails table.
9. Other AI tools used: Claude Code (planning, orchestration, review, docs). The rules require this.
10. Credits: the original project and its license.

## Demo video script (target 2:50, hard limit 3:00)

| Time | Show | Say |
| --- | --- | --- |
| 0:00 to 0:15 | Morning report headline | Night Crew fixed this many issues in a real Python library while I slept |
| 0:15 to 0:55 | The [FILM] Tirion session, then SonarQube's CI check and the green gate on night-crew | Every line of Night Crew was built with Tirion and checked by SonarQube |
| 0:55 to 1:40 | The night sped up in tmux; one PR the SonarQube check let through, one it blocked | Every change goes through Tirion, and nothing merges until SonarQube passes |
| 1:40 to 2:25 | Pull-the-plug, live: close the terminal mid-fix, reopen, `npm run crew`, the resume line | It picks up where it stopped and skips finished work |
| 2:25 to 2:50 | SonarQube before and after; the "didn't make it" part of the report | What it fixed, and what it honestly couldn't |
| 2:50 to 3:00 | Repo link | Built with Tirion, runs on Omega |

Record with OBS Studio at 1080p, large terminal font, captions on (judges may watch muted). Optional: show the
run in Omega Studio (`omega dev`). Upload as unlisted on YouTube and test the link in a private window.

## Social posts

- Claude Code drafts one X post and one LinkedIn post from the morning report.
- Use the sponsor handles shown on the event page. Add a 20 to 30 second clip.
- Post on both before submissions close (the prize needs both).

## Submission checklist (by 6 PM IST, Dec 23)

- [ ] Public `night-crew` repo, started during the hackathon, README explains the agents and how to run them.
- [ ] SonarQube Cloud link for `night-crew`, quality gate passing on `main`.
- [ ] Timestamped log of at least 6 unattended hours in `runs/`, passing `log:check`.
- [ ] Demo video, 3 minutes or less: Tirion building with SonarQube checks, the agents working, the pull-the-plug
      test.
- [ ] Tirion and Omega feedback form submitted.
- [ ] On the WeMakeDevs project page: repo, SonarQube link, video, feedback form, X and LinkedIn post links.
- [ ] Every team member registered; Omega repo starred; other AI tools listed in the README.
- [ ] Repo and video open in a private window (both public).
