# Step 01 · Scaffold the project and CI

Read `AGENTS.md`, `docs/SPEC.md` sections 3, 9 and 12, and `docs/OMEGA_NOTES.md` first.

Build the base of Night Crew, a TypeScript project. Create only what this step lists.

## Create

1. `package.json`: `"type": "module"`, `"engines": { "node": ">=22.18" }`.
   - dependencies: the Omega packages and exact versions in `docs/OMEGA_NOTES.md` (exact, no `^`), `zod`, `dotenv`.
     Omega comes only from the `@future-agi` scope (`@future-agi/omega-core` 1.4.2). Never install anything from
     `@omega/*`, even though the cookbook imports `@omega/core`.
   - devDependencies: `typescript`, `tsx`, `vitest`, `@vitest/coverage-v8`, `eslint`, `typescript-eslint`,
     `@types/node`.
   - scripts: `typecheck` (`tsc --noEmit`), `lint` (`eslint .`), `test` (`vitest run --coverage`).
2. `tsconfig.json`: strict, target ES2022, module and moduleResolution NodeNext, includes `src` and `tests`.
3. `eslint.config.js`: flat config, typescript-eslint recommended; ignore `dist`, `coverage`, `runs`, `state`.
4. `vitest.config.ts`: coverage provider v8, reporters `text` and `lcov`, coverage include `src/**`.
5. `.gitignore` as in SPEC section 3. `.env.example` as in SPEC section 9 (names only, no values).
6. `config/crew.config.json` with the shape and defaults from SPEC section 9 and these values:
   targetRepo `{{TARGET_REPO}}`, upstreamRepo `{{UPSTREAM_REPO}}`, targetDir `{{TARGET_DIR}}`,
   testDir `{{TARGET_TEST_DIR}}`, Python `{{TARGET_PYTHON}}`, sonar baseUrl `{{SONAR_HOST}}`,
   organization `{{SONAR_ORG}}`, targetProjectKey `{{SONAR_PROJECT_TARGET}}`, models `{{MODEL_PLANNER}}`,
   `{{MODEL_VERIFIER}}`, `{{MODEL_REPORTER}}`, timezone `{{TIMEZONE}}`, `skipRules` / `skipPaths` from
   `docs/TARGET_NOTES.md`, and `requireVortex: false` (boolean, default false). `.env.example` names `GEMINI_API_KEY` (Omega reads that name for `google:` models).
7. `src/lib/config.ts`: a zod schema for the whole config; `loadConfig(path?)` reads the file, loads `.env` with
   dotenv, and throws one clear error that lists every invalid field.
8. `src/lib/exec.ts`: `run(cmd: string[], opts: { cwd?: string; timeoutMs: number; env?: Record<string, string>;
   input?: string; onSpawn?: (pid: number) => void })` returning
   `{ code: number | null; stdout: string; stderr: string; timedOut: boolean; durationMs: number }`.
   Use `spawn(cmd[0], cmd.slice(1), { shell: false })`, don't detach. On timeout send SIGTERM, then SIGKILL
   after 5 s; on Windows use `taskkill /pid <pid> /T /F`. Never use `exec()` or shell strings.
9. `.github/workflows/ci.yml`: on push to `main` and on pull_request. One job named `tests`: checkout with
   fetch-depth 0, setup-node 22, `npm ci`, `npm run typecheck`, `npm run lint`, `npm test`, then the SonarQube
   Cloud scan using the official action from SonarQube Cloud's GitHub Actions tutorial
   (`SonarSource/sonarqube-scan-action`, pinned to its current major version) with secret `SONAR_TOKEN`.
10. `sonar-project.properties`: `sonar.projectKey={{SONAR_PROJECT_NIGHTCREW}}`, `sonar.organization={{SONAR_ORG}}`,
    `sonar.sources=src`, `sonar.tests=tests`, `sonar.javascript.lcov.reportPaths=coverage/lcov.info`,
    `sonar.exclusions=runs/**,prompts/**,docs/**`.

## Tests

- `tests/lib/exec.test.ts`: success with stdout; non-zero exit code; a child that never ends is killed at the
  timeout and `timedOut` is true; an argument containing `; echo hacked` reaches the child unchanged (not
  interpreted by a shell); `onSpawn` receives a pid.
- `tests/lib/config.test.ts`: the real config file loads; a config missing `targetRepo` gives an error that names
  `targetRepo`; an invalid number gives an error that names the field.

## Done when

`npm ci && npm run typecheck && npm run lint && npm test` all pass, with at least 80% line coverage on `src/lib`.

Don't commit. End with the files you changed, how to run the tests, and anything you were unsure about.
