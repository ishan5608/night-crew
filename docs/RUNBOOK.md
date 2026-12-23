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

On WSL with Tirion 0.6, first run this in every new terminal. Otherwise `tirion doctor` walks the Windows folders on PATH,
takes 43 to 63 s (1 s without them), and the crew's 60 s limit can stop the start:

```bash
export PATH=$(echo "$PATH" | tr ':' '\n' | grep -v '^/mnt/' | paste -sd:)
```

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

## Demo video (2:56, hard limit 3:00)

The rules ask for three things in the video: Tirion building the project, the agents at work, and the pull-the-plug test.
Claude Code rendered every part that shows a web page or the replay. They are in `~/hackathon/nightshift-2026/video/parts/`, with
captions. Two parts have to be recorded live:

| Clip | What to record | Length |
| --- | --- | --- |
| `clips/tirion.mp4` | Run `tirion` in `night-crew` and paste `prompts/film-rule-summary.md`. Record the prompt, an edit and the passing tests. Tell Claude Code when it's done: it reviews, commits and pushes. Then record the green check on GitHub | up to 10 min |
| `clips/plug.mp4` | The pull-the-plug test above with `npm run crew -- --max-items 2`, in one take, from the start to the resume line and the next few steps | up to 6 min |

Don't cut either clip. The build script plays a long clip faster and writes "played 5x faster" on it. A cut would look staged.
Use a terminal font of at least 18 pt, hide notifications, and never open `.env` on screen. On Windows, `Win+Shift+R` records a
part of the screen.

```bash
cd ~/hackathon/nightshift-2026/video
uv run --with imageio-ffmpeg cut.py      # cuts the recordings to the moments that matter; edit the times in it for new recordings
uv run --with imageio-ffmpeg build.py --tirion clips/tirion-cut.mp4 --plug clips/plug-cut.mp4
```

This writes `night-crew-demo.mp4`. Without the options it builds a draft with placeholders. `--audio voice.mp3` adds a voice-over;
the captions are enough without one.

| Part | Seconds | Shows |
| --- | --- | --- |
| 1 | 18 | The morning report: deciding what's open, and the command it writes |
| 2 | 36 | **Your clip:** Tirion adds a table to the report |
| 3 | 40 | The replay of the real log, then PR #140 (merged) and PR #112 (given up) |
| 4 | 35 | **Your clip:** pull the plug |
| 5 | 27 | What went wrong: PR #97, the new check, PR #146 |
| 5b | 10 | The front page: typing `show NC-018` |
| 6 | 10 | SonarQube after the night, and the links |

Upload it to YouTube as unlisted, and open the link once in a private window.

## Social posts

The drafts are in `docs/SOCIAL_POSTS.md`. For the prize, post on both X and LinkedIn before submissions close, tag Sonar,
Future AGI and WeMakeDevs, and say it's for the Night Shift hackathon. The pull-the-plug clip works best, or the replay.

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
