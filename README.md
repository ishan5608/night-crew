# Night Crew

[![Quality gate](https://sonarcloud.io/api/project_badges/measure?project=ishan5608_night-crew&metric=alert_status)](https://sonarcloud.io/summary/overall?id=ishan5608_night-crew)
[![Coverage](https://sonarcloud.io/api/project_badges/measure?project=ishan5608_night-crew&metric=coverage)](https://sonarcloud.io/summary/overall?id=ishan5608_night-crew)
[![CI](https://github.com/ishan5608/night-crew/actions/workflows/ci.yml/badge.svg)](https://github.com/ishan5608/night-crew/actions/workflows/ci.yml)

**Five AI agents that fix SonarQube findings while you sleep, one small pull request at a time.** Every change is written
by [Tirion](https://www.tirioncode.com/docs/), and nothing merges until SonarQube passes. The team runs on
[Omega](https://github.com/future-agi/omega).

**[Walk through the night](https://ishan5608.github.io/night-crew/) · [Read the morning report](https://ishan5608.github.io/night-crew/runs/2026-12-21-2201/MORNING_REPORT.html) · [Watch the demo video (2:56)](https://youtu.be/CKRPV4Kg9EE)**

Built for the WeMakeDevs [Night Shift](https://www.wemakedevs.org/hackathons/nightshift) hackathon, December 2026.

## One night, nobody watching

On the night of December 21, the crew worked on a copy of [boltons](https://github.com/mahmoud/boltons), a real Python
library, from 22:01 to 05:01. This is the real log of that night, sped up:

[![The night of December 21, replayed from the log: every star is one of 44 merged fixes, every cross one of 8 given up](docs/img/replay.gif)](https://ishan5608.github.io/night-crew/runs/2026-12-21-2201/REPLAY.html)

Every star is a merged pull request. On [the site](https://ishan5608.github.io/night-crew/) you can open each one, and pull the plug yourself.

| | |
| --- | --- |
| Pull requests merged | **44** |
| Open SonarQube issues | 260 → **187** |
| Quality gate on `main` | passed |
| Items it gave up on | 8 |
| Restarts, human input | none |
| Longest gap in the log | 1 minute |
| Tirion cost | $7.02 (Tirion's own estimate) |

[Morning report](https://ishan5608.github.io/night-crew/runs/2026-12-21-2201/MORNING_REPORT.html) ·
[Replay](https://ishan5608.github.io/night-crew/runs/2026-12-21-2201/REPLAY.html) ·
[Readable log](runs/2026-12-21-2201/run.log) ·
[Merged pull requests](https://github.com/ishan5608/boltons-nightcrew/pulls?q=is%3Apr+is%3Amerged)

Fixing took the first 6 hours. The queue was then empty, so the crew rescanned for an hour and stopped by itself.

Over the whole hackathon, with the shorter runs and restart drills, the crew merged **129** pull requests. Open issues went
from 315 to 187, and test coverage from 75.4% to 88.8%.

[![The morning report: open cases to decide, one by one](docs/img/morning-report.png)](https://ishan5608.github.io/night-crew/runs/2026-12-21-2201/MORNING_REPORT.html)

This report was written again later from the same log, after we improved the Reporter. The
[original](runs/2026-12-21-2201/original-report/MORNING_REPORT.md) is next to it.

## How it works

```mermaid
flowchart LR
  SQ[(SonarQube)] --> S[Scout] --> P[Planner] --> B[Builder] --> G[Gatekeeper]
  B <--> T{{Tirion}}
  G -->|gate failed| B
  G -->|gate passed| M[Merge]
  L[/Run log/] --> R[Reporter] --> MR[/Morning report/]
```

| Agent | Its job |
| --- | --- |
| **Scout** | Reads SonarQube, queues the findings, and checks after each merge that they are really gone |
| **Planner** | Picks the next item and writes a short brief: what to fix, what not to touch, when it's done |
| **Builder** | Makes a branch, has Tirion write the fix, and runs the full test suite |
| **Gatekeeper** | Opens the PR, waits for the tests and the SonarQube gate, has a Verifier model read the diff, and merges |
| **Reporter** | Writes the morning report, including what went wrong |

Each item gets two tries. After that the crew writes down why it failed and moves on.

## What went wrong that night

We read the log the next morning. The run was clean, but the crew had made mistakes that a green gate doesn't show.

| What happened | What we changed |
| --- | --- |
| Two merged fixes renamed a public parameter, so `update({}, other=1)` started to fail. All 765 tests still passed. Tirion had warned about it, but no other agent read its notes | A script now compares the public API before and after every fix. On all 129 merges so far it flags exactly these two. [PR #146](https://github.com/ishan5608/boltons-nightcrew/pull/146) restored both names |
| The Verifier had turned down 10 fixes so far, and 8 of them were correct. In most cases the brief was wrong: Tirion said so and did the safe version, but the Verifier went by the brief | It now reads the finding and Tirion's notes, and asks whether the code still behaves the same. On [29 test cases](docs/eval) asked three times each, it went from 46 to 70 right answers out of 87, and wrong rejections fell from 22 to 3. If the two still disagree, a person decides |
| The morning report said PR #100 "handled empty except clause properly". In fact Tirion had removed a useless `try`/`except`. The Reporter only knew SonarQube's titles, not what Tirion did | "What changed" now comes from Tirion's own note about each fix, and what went wrong comes right after the headline |
| 11 of the 44 merged items closed only some of their findings | The brief now lists every finding, and whatever is still open after a merge goes back in the queue once |

## Pull the plug

Kill it in the middle of a fix and start it again: `npm run crew` continues from the last saved step.

```text
Resuming NC-139 at BRANCHED: continuing (attempt 2). Skipping 51 items already merged. Stopped at 16:53:12, down for 0 min.
```

`npm run plug-test` does this three times in a row while the crew works on the real repo. We ran it five times in a row
before the official night: **15 kills, 15 clean restarts, 41 pull requests merged, none of them twice.**

It works because every step asks git and GitHub what already happened before it acts. State files are written atomically,
and each item has its own Omega checkpoint.

## Run it yourself

You need Node.js 22.18 or newer, Python 3, the [GitHub CLI](https://cli.github.com) and Tirion, both logged in, and a
repo of your own that SonarQube Cloud analyses in CI. Protect its `main` branch so the tests and the SonarQube check are
required.

```bash
git clone https://github.com/ishan5608/night-crew && cd night-crew
npm ci
cp .env.example .env     # add SONAR_TOKEN and GEMINI_API_KEY; the free tiers are enough
```

In `config/crew.config.json`:

1. Set `targetRepo`, `targetDir`, `pythonCmd`, `testCmd` and `sonar` to your repo.
2. Replace the choices we made for boltons: `skipRules`, `needsPersonRules`, `skipPaths` and `briefConstraints`.
3. `tirion.command` asks for Claude Opus at medium effort. Change it if your Tirion login uses another model.

| Command | What it does |
| --- | --- |
| `npm run scout` | Shows what the crew would work on. Changes nothing |
| `npm run crew:dry` | Fixes and tests up to 3 items, without pushing anything |
| `npm run crew -- --hours 8` | Starts a night, or resumes one that was cut short |
| `touch STOP` | Finishes the current step, writes the report and stops |
| `npm run requeue -- NC-018` | Gives an item that was given up another try |
| `npm run replay -- <run-id>` | Writes the night as a page that plays the log |
| `npm run site -- <run-id> --plug <run-id>` | Writes `index.html`, the front page: a shell about that night, with the plug test's restart |
| `npm run log:check -- runs/<run-id>` | Checks a run: hours, gaps, nothing merged twice |

## Guardrails

| Risk | What stops it |
| --- | --- |
| Bad code reaches `main` | Branch protection: the tests and the SonarQube gate must pass. The crew can't push to `main` |
| A fix grows too big | At most 150 changed lines, only in the files the brief allows. Tests can't be deleted |
| A fix breaks other people's code | The public API is compared before and after every fix. Any change to it stops the fix |
| It waits for a person all night | Approval requests are refused at once, and every external command has a timeout |
| It burns money | A budget that stops new work at 90% |
| It keeps failing | Pauses after 5 failures in a row and stops after 10 |
| It touches the original project | Every GitHub call names the target repo, and the original is blocked in code |
| Secrets leak | Tokens are masked in every log line, and `npm run secret-scan` checks the run folder |

## How the three tools are used

- **Tirion** wrote all the code in this repo, step by step. The prompts are in [`prompts/`](prompts), and each commit
  names its Tirion session. Every night it writes the fixes too.
- **SonarQube** checks this repo on every push and the target on every pull request. While we built the crew it caught
  problems that Tirion then fixed, such as an unsafe `PATH` lookup (S4036) and slow regular expressions (S8786). It also
  gives the crew its work.
- **Omega** runs the agents. The next table shows what for.

| The crew needs | What it uses from Omega | That night |
| --- | --- | --- |
| To continue after a crash | A workflow of eight steps per item, saved after every step and picked up again with `resume` | 58 item workflows, 863 checkpoints |
| Tirion as a tool | The Builder calls `tirion_fix`, an Omega tool with its own workflow | 57 runs |
| Answers that code can check | `runAgent` with a schema for the Planner, Verifier and Reporter. If the Planner gets no valid answer, it uses a template | 106 model runs, all 49 briefs written by the model |
| To get past rate limits | `withRefusedRetry` on every model call | 12 retries |
| Nobody to wait for | `approveTool` refuses every approval request at once | No request came up |
| A record of all of it | Omega's trace file | [5,689 events](runs/2026-12-21-2201/omega-trace.jsonl) |

The code is in [`src/crew.ts`](src/crew.ts) and [`src/lib/omega.ts`](src/lib/omega.ts).

**Models:** Tirion used Claude Opus. We asked for 5.5, and from 01:25 on the service answered with 5.6. The Planner,
Verifier and Reporter use Gemini 3.5 Flash and Flash-Lite.

**Other AI tools:** Claude Code planned the steps, ran Tirion, reviewed its changes, and wrote the prompts and docs,
including this README. It wrote none of the code.

## License

[MIT](LICENSE).

## Credits

The crew practises on a copy of [boltons](https://github.com/mahmoud/boltons) by Mahmoud Hashemi and contributors
(BSD license). It never touches the original project.

The design is in [`docs/SPEC.md`](docs/SPEC.md), and the build diary is in [`docs/PROGRESS.md`](docs/PROGRESS.md).
