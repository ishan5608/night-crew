# UI 5 · Two points from the pull request

1. SonarQube's gate failed on PR #1: `typescript:S7727` at `src/agents/reporthtml.ts:152`, "Do not pass function `caseHtml` directly to `.map(…)`." Fix it, and check the other `.map(fn)` calls in the files that are new or changed on this branch
   (`git diff --name-only main`) for functions that take a second parameter.
2. In the shell's plug scene on a phone (below 800px) the log lines wrap to many rows, so the highlighted `resume` line scrolls out of view. Cut the other log lines to one line there too, as from 800px on (ellipsis, full text in `title`). When the scene ends, scroll so that
   the visitor's `npm run crew` line is at the top.

Add or adjust tests for both. Run `npm run typecheck && npm run lint && npm test`, then `npm run site -- 2026-12-21-2201 --plug 2026-12-23-0032`. Touch nothing in `runs/` or `state/`.
