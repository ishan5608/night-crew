# Step 04 · Tirion wrapper

Read `AGENTS.md`, `docs/SPEC.md` sections 5.3 and 11.1, and `docs/OMEGA_NOTES.md` first. If the notes say we
run Tirion through Omega's supervised command worker (recipe 52), keep this wrapper a plain function that the
Omega step can call: inputs in, result out, no global state.

## Create `src/lib/tirion.ts`

1. `preflight(cmdPrefix, { requireVortex })`: run `<cmd> vortex status`; exit 1 → throw `VortexNotReadyError` only
   when `config.requireVortex` is true (default **false**, because Vortex isn't on the Free plan), otherwise
   return `vortexReady: false` and let the caller log `vortex_unavailable` once. Then run
   `<cmd> doctor --json` (parse `{ schema, command, data | error }`; throw on `error`).
2. `runFix({ cmdPrefix, briefPath, cwd, timeoutSec, vortexProject, sessionId?, onSpawn? })`:
   - args: `--prompt @<briefPath> --cd <cwd> --access auto --prompt-permission-mode fail-on-ask --timeout <timeoutSec>
     --format result-json`, plus `--resume <sessionId>` when given (`--access auto` was verified in
     `docs/OMEGA_NOTES.md` section 4: it edits files and runs pytest with no ask);
   - env: everything from `process.env` plus `TIRION_VORTEX_PROJECT=<vortexProject>`;
   - run through `exec.ts` with `timeoutMs = (timeoutSec + 60) * 1000` and pass `onSpawn` through;
   - parse stdout as one JSON object. Real shape (Tirion 0.4.0.980): `final_text` (string), `outcome` is an
     **object** `{ "status": "completed" }`, `session_id`, `exit_code`, `exit_classification`, `stop_reason`, and
     `usage.turn` with `input_tokens`, `output_tokens`, `cached_input_tokens`, `estimated_usd_micros` and
     `subscription_covered_usd_micros`. Extra fields must be ignored, not rejected;
   - map exit codes to a status: `0` done, `1` failed, `2` bad-command, `3` unknown-session, `75` retryable,
     `130` cancelled, `143` timeout; anything else failed;
   - return `{ status, outcomeStatus, finalText, sessionId, costUsd, usage, durationMs, rawStdout?, stderrTail }`,
     where `costUsd = usage.turn.estimated_usd_micros / 1e6` (null if missing; it's an estimate, covered by the
     Claude plan), `outcomeStatus = outcome.status`, and `stderrTail` is the last 40 lines;
   - if stdout isn't valid JSON, status failed and keep `rawStdout` (truncated to 4 KB).
3. `cmdPrefix` comes from `config.tirion.command` so tests can use a fake.

## Tests

Create `tests/fixtures/fake-tirion.mjs`: it prints a canned result JSON and exits with the code in
`FAKE_TIRION_EXIT`, echoes its arguments into the JSON, prints non-JSON when `FAKE_TIRION_BADJSON=1`, and sleeps
forever when `FAKE_TIRION_HANG=1`. Use `cmdPrefix: ['node', 'tests/fixtures/fake-tirion.mjs']`.

- Each exit code maps to the right status.
- `--resume` is passed only with a session id; `fail-on-ask` and `--timeout` are always passed.
- `TIRION_VORTEX_PROJECT` reaches the child.
- Bad JSON → failed with `rawStdout`.
- `costUsd` and `outcomeStatus` are read from the real shape above (the fake prints that shape).
- A hang is killed at the timeout.
- `preflight` throws `VortexNotReadyError` when `vortex status` exits 1 and `requireVortex` is true; otherwise it
  returns `vortexReady: false`.

## Done when

Tests pass with at least 80% coverage on `tirion.ts`. Don't commit.
