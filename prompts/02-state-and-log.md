# Step 02 · State store and run log

Read `AGENTS.md` and `docs/SPEC.md` sections 4, 6, 7, 8.1, 8.2 and 10 (the Secrets row) first.

## Create

1. `src/lib/types.ts`: the types in SPEC section 4, exactly as written there.
2. `src/lib/time.ts`: `nowIso(tz)` returning ISO 8601 with the zone's offset (e.g. `+05:30` for Asia/Kolkata),
   `hms(iso)` returning `HH:MM:SS`, `minutesBetween(a, b)`.
3. `src/lib/state.ts`:
   - `writeJsonAtomic(path, data)`: write `<path>.tmp-<pid>` in the same folder, flush, then rename over `path`.
     `readJson(path, fallback)` ignores stray temp files.
   - `ItemStore` over `state/items.json`: `load`, `get`, `list(filter)`, `upsert`, and
     `transition(id, to, note?, opts?: { reconcile?: boolean })`. It appends to `history`, sets `updatedAt`,
     saves atomically, and throws on a transition that SPEC section 6 doesn't allow. With `reconcile: true` it
     allows any forward move (never out of MERGED except to VERIFIED) and prefixes the note with `reconciled:`.
   - `CrewStateStore` over `state/crew.json`.
4. `src/lib/lock.ts`: `acquireLock(path, runId)` writes `{ pid, runId, startedAt, host }`. If the lock exists and
   its pid is alive (`process.kill(pid, 0)`), throw `AlreadyRunningError`. If the pid is dead, take the lock and
   return `{ stale: <old lock> }`. `releaseLock(path)`. `isAlive(pid)` helper.
5. `src/lib/mask.ts`: `mask(text)` replaces the exact values of environment variables whose names contain
   `TOKEN`, `KEY` or `SECRET`, and the token patterns in SPEC section 10, with `***`.
6. `src/lib/log.ts`: `RunLog(runDir, runId, tz)` with `event(agent, event, msg, fields?)`. Each call appends one
   masked JSON line to `run.log.jsonl` and one masked human line to `run.log` in the SPEC 8.2 format (date line
   when the date changes; heartbeats only every 15 minutes in `run.log`). Use synchronous appends so a kill
   right after the call keeps the line.

## Tests

- Atomic write: a leftover `.tmp-` file next to the real one is ignored; the file is never half-written.
- Every allowed transition in SPEC section 6 works; a disallowed one throws; `reconcile` allows forward jumps
  but never moves an item out of MERGED except to VERIFIED.
- Lock: a fresh lock is taken; a live pid (your own) throws; a dead pid (spawn a short child, wait for it to
  exit, use its pid) is reported as stale.
- Log: both files get a line; a fake token set in `process.env.FAKE_TOKEN` and a `ghp_` + 30-character string
  are masked; timestamps carry `+05:30` for Asia/Kolkata; a date line appears when the date changes.

## Done when

`npm run typecheck`, `npm run lint` and `npm test` pass, with at least 80% coverage on the new files.
Don't commit.
