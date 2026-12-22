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

First check that there is work: `npm run scout` must show at least 5 queued items, or the crew refuses to start. To bring back
the eight fixes the old Verifier wrongly turned down:

```bash
npm run requeue -- NC-018 NC-036 NC-072 NC-076 NC-083 NC-097 NC-098 NC-116
```

Keep about 10 items for the judges, who run this test with the finalists. The free Gemini quota (500 calls a day) resets at
1:30 PM IST.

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

## Demo video (target 2:45, hard limit 3:00)

The rules ask for three things in the video: Tirion building the project, the agents at work, and the pull-the-plug test.
Record each shot on its own and join them later. Every line works as a voice-over or as a caption, so captions alone are
fine too.

| Shot | Time | Show | Say or caption |
| --- | --- | --- | --- |
| 1 | 0:00 to 0:12 | The morning report page, slowly scrolling | I went to sleep. Seven hours later, five AI agents had merged 44 fixes into a real Python library. |
| 2 | 0:12 to 0:45 | Tirion building a feature, then the green quality gate | Tirion wrote every line of Night Crew. Here it adds a table to the morning report. SonarQube checks the change, and it passes. |
| 3 | 0:45 to 1:25 | The night, sped up; then PR #140 (merged) and PR #112 (blocked) | Scout reads SonarQube. Planner writes a brief. Builder has Tirion fix it. Gatekeeper merges only when SonarQube passes. This one didn't, so it got one more try, and then the crew moved on. |
| 4 | 1:25 to 2:05 | Pull the plug, in one take | Now I kill it in the middle of a fix. Same command again. It knows where it was, and skips everything already merged. |
| 5 | 2:05 to 2:35 | PR #97's one-line rename, then PR #146 | It wasn't perfect. Two fixes renamed a public parameter. All 765 tests passed, and it still broke callers. So the crew got a new check. On all 129 merges, it flags exactly those two. |
| 6 | 2:35 to 2:45 | SonarQube 260 → 187, then the repo link | Built with Tirion, checked by SonarQube, running on Omega. |

### How to record each shot

Use 1080p and a terminal font of at least 18 pt. Hide notifications, and never open `.env` on screen.

1. **Report:** open `runs/2026-12-21-2201/MORNING_REPORT.html` in the browser, full screen.
2. **Tirion:** run `tirion` in `night-crew` and paste `prompts/film-rule-summary.md`. Record the prompt, an edit and the
   passing tests; cut the waiting. Tell Claude Code when it's done: it reviews, commits and pushes. Then record the green
   check on GitHub and the SonarQube page.
3. **The night:** replay the real log at speed and write "replay of the real log" on the shot. For the pull requests, open
   [#140](https://github.com/ishan5608/boltons-nightcrew/pull/140) and
   [#112](https://github.com/ishan5608/boltons-nightcrew/pull/112).
4. **Pull the plug:** follow the section above with `npm run crew -- --max-items 2`. Record from the start of the crew to the
   resume line without a cut. A cut here looks staged.
5. **What went wrong:** the diff of [#97](https://github.com/ishan5608/boltons-nightcrew/pull/97), then
   [#146](https://github.com/ishan5608/boltons-nightcrew/pull/146).
6. **Result:** the SonarQube overview of `boltons-nightcrew`, then the top of the README.

Upload it to YouTube as unlisted, and open the link once in a private window.

## Social posts

The drafts are in `docs/SOCIAL_POSTS.md`. For the prize, post on both X and LinkedIn before submissions close, tag Sonar,
Future AGI and WeMakeDevs, and say it's for the Night Shift hackathon. Shot 4 makes the best clip.

## Submission checklist (by 6 PM IST, Dec 23)

- [ ] Public `night-crew` repo with an open-source license (MIT), started during the hackathon. The README explains the
      agents and how to run them.
- [ ] SonarQube Cloud link for `night-crew`, quality gate passing on `main`.
- [ ] Timestamped log of at least 6 unattended hours in `runs/`, passing `log:check`.
- [ ] Demo video, 3 minutes or less: Tirion building with SonarQube checks, the agents working, the pull-the-plug
      test.
- [ ] Tirion and Omega feedback form submitted.
- [ ] On the WeMakeDevs project page: repo, SonarQube link, video, feedback form, X and LinkedIn post links.
- [ ] Every team member registered; Omega repo starred; other AI tools listed in the README.
- [ ] Repo and video open in a private window (both public).
