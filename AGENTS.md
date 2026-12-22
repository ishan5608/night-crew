# Coding rules for this repo

Read by Tirion and any other coding agent working here. Night Crew is an Omega agent team that fixes SonarQube
findings overnight. The full design is in `docs/SPEC.md`.

## Code

- TypeScript in strict mode, ES modules, Node.js 22.18 or newer. No `any`. Prefer small, pure functions.
- Keep each function's cognitive complexity under 15 and avoid duplicated blocks. SonarQube checks both.
- Run every external command (git, gh, tirion, python, pytest, coverage) through `src/lib/exec.ts` only:
  `spawn` or `execFile` with an argument array, `shell: false`, a timeout, and captured stdout and stderr.
  Never use `exec()` or build shell strings. This keeps SonarQube security hotspots in one reviewed file.
- Read secrets from `process.env` only. Never log tokens, keys or the environment.
- Write state files with `writeJsonAtomic` from `src/lib/state.ts` (temp file in the same folder, then rename).
- Timestamps are ISO 8601 with the local offset, for example `2026-12-21T03:12:40+05:30`.
- Validate config and any model output with zod schemas.
- No regular expressions that SonarQube flags as super-linear (rule S8786): no anchored repeats such as `/\s+$/` or
  `/\/+$/`, and no overlapping parts such as `/\s*\n\s*/`. Use `trimEnd()`, `trimTrailingSlashes()` from
  `src/lib/sonar.ts`, or split-and-trim instead.

## Tests

- vitest. Each module in `src/` gets a test file in `tests/` with a matching path.
- New code needs at least 80% line coverage. The default "Sonar way" quality gate checks coverage on new code.
- Tests never call the network, GitHub, SonarQube, Tirion or a real model. Fake `exec`, HTTP and models.
- Tests must pass on a machine without the target repo (CI has none). Never use `targetDir`, `pythonCmd` or `testCmd`
  from `config/crew.config.json` in a test: set your own values.

## Don't

- Don't commit, push, create branches or open PRs. That happens after review.
- Don't change files the prompt didn't ask for. Don't edit `docs/`, `prompts/`, `CLAUDE.md`, `AGENTS.md`
  or `.claude/`.
- Don't add a dependency the prompt didn't name without explaining why in your final answer.

## When you finish

End your final answer with: the files you changed, how to run the new tests, and anything you were unsure about.
