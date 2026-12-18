# Fix · R1 · A network blip drops an item that already passed the gate

Read `AGENTS.md` and `docs/SPEC.md` sections 6, 7 and 10 first.

## What happened (run 2026-12-18-1906)
`19:15:26 crew NC-015 stopped with an error: gh pr list failed (exit 1): error connecting to api.github.com`.
NC-015 had passed the gate on PR #10. It stayed at GATE_PASSED for the rest of the run and PR #10 was left open.
A longer Wi-Fi drop would fail every item, hit `stopAfterFailures` and end an overnight run.

## Change
1. `src/lib/github.ts` and `src/lib/git.ts` (network calls only: `gh`, `git push`, `git fetch`): retry on
   transient failures (stderr contains "error connecting", "timeout", "TLS", "502", "503", "504", "Could not resolve
   host", or "connection reset") with backoff of 15 s, 30 s, 60 s, 120 s, then 5 min until 20 min total. Check `STOP` between
   tries. Log one `warn` event per outage (`network_wait`), not one per try. Non-transient errors are not retried.
2. `src/crew.ts`: an item that ends with an unexpected error is not dropped. It goes back into the queue in its
   saved state (with attempts unchanged) and is resumed by the reconciler after the next item, at most 3 times in
   a row. Network errors don't count toward `consecutiveFailures`.
3. The run end and the reporter list items still mid-flight with their PR link.

## Tests
Fake exec: `gh pr list` fails twice with "error connecting to api.github.com" then succeeds → item merges, 1
`network_wait` event. Non-transient error (e.g. "Not Found") → not retried. Item erroring at GATE_PASSED →
resumed later in the same run and merged once.
