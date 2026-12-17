# Omega notes (verified Dec 17, 2026, step S1)

How every Omega piece in SPEC 11.4 is actually named and used in the versions we pin. "Verified" means the name was
found in the published `.d.ts` files of the npm packages below, or in a cookbook recipe from
`../omega-src` (github.com/future-agi/omega, `main` on Dec 15). Re-check before relying on anything marked *unverified*.

## 1. Versions to pin

| Package | Version | Notes |
| --- | --- | --- |
| `@future-agi/omega` (CLI, global) | **1.4.2** | upgraded from 1.3.0 on Dec 17; `omega doctor --json` → ok |
| `@future-agi/omega-core` | **1.4.2** | `"@future-agi/omega-core": "1.4.2"` (exact, no `^`) |
| `@future-agi/omega-sdk` | **1.4.2** | |
| `@future-agi/omega-memory` | **1.4.2** | |
| `@future-agi/omega-agent-harness` | **1.4.2** | only if we use `omega agents run`-style harness code |

Node v22.23.4 (needs ≥ 22.18). Tirion 0.4.0.980. gh 2.107.0. Python 3.12.3 (target venv).

**Import names.** The cookbook imports `@omega/core` because it lives in the monorepo. In our code that is always
`@future-agi/omega-core`, and `@omega/core/testing` is `@future-agi/omega-core/testing`. Never install anything
from the `@omega` npm scope.

## 2. SPEC 11.4, row by row

### Five roles in one team (recipe 46)

```ts
import { agent, createOmega, defineTeam, tool } from "@future-agi/omega-core";
const planner = agent({ id: "planner", name: "Planner", instructions, model: provider.id, tools: [], promptCaching: false });
const team = defineTeam({ name: "Night Crew", agents: [planner, /* ... */], handoff: "previous" });
const app = createOmega({ providers: [provider], agents: [planner /* ... */] });
const run = await app.runWorkflow(team, input);   // run.steps[] (kind "agent"), run.output
```

`defineCrew` also exists (`crew-tasks`), for task lists with `context`. `defineTeam` returns a workflow graph
(input → agents in order → output). Later agents see only the previous agent's output, not the original input,
so pass what each role needs explicitly (recipe 46 notes this). Scout, Builder and Gatekeeper are code-driven
roles: model them as tool steps or plain functions inside the workflow, not as LLM agents.

### Crash-safe steps per item (recipes 39, 40)

- Workflow checkpoints (recipe 39): `defineWorkflow` + `AgentWorkflowRunner`, with steps `inputStep`, `agentStep`,
  `toolStep` and `outputStep`. Pass an `onEvent` handler; on `event.kind === "workflow.checkpointed"`, write
  `{ workflowRunId, checkpoint }` to `<file>.tmp` and then `rename` (atomic) **before** returning. Resume in a new
  process from the saved checkpoint: finished steps are not re-run. A tool step that was in flight re-runs, so
  side effects need idempotency keys (our SPEC section 6 "check reality first" covers this).
  Without a tool journal Omega prints `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT` once per process; that's expected.
- Durable runs (`runs.d.ts`): `new FileDurableRunStore(filePath)` (or `SqliteDurableRunStore`, used by recipe 40),
  `new DurableRunController(options)` with `.start(agentSpec, input, opts?)` and `.resume(id, opts?)`,
  `new DurableRunWorker(options).runOnce()`, and store `recoverStale(...)` for stale runs.
- Caveats (SPEC 11.4) still hold: recovery resends the in-flight model turn; a journaled call recorded as started
  but not finished fails the run as "indeterminate", so check the effect and continue under a new run id.

### Retries and a skip list (recipe 43)

```ts
import { createWorkQueue, createWorkQueueSqliteEventStore } from "@future-agi/omega-core";
const queue = createWorkQueue({ eventStore: createWorkQueueSqliteEventStore({ databasePath: "state/queue.sqlite" }),
  leaseVisibilityMs: 30_000 });
const { item, deduped } = queue.enqueue({ tenantId: "target", idempotencyKey: "NC-014", kind: "smell", payload, priority: "high" });
```

Leases (a crashed worker's job returns when its lease times out; a zombie ack is refused), retry with backoff,
a dead-letter list, priority then fairness then FIFO. `idempotencyKey` = our item id, so re-enqueueing is safe.

### Tirion as a supervised process (recipe 52)

`CommandSubagentRunner` (`.run(input)`), `SubagentSupervisor` (`.start(input)`, `.wait(id)`,
`.cancel(id, reason)`), `FileSubagentSessionStore(filePath)`, `createShellSubagentProfile({...})`, `LocalSandbox`
(keeps parent secrets out of the worker). A subagent is any program that takes a task on stdin and prints a
result. For Tirion we pass the brief with `--prompt @file` and parse `--format result-json` instead (section 4).

### Spending limit

`createSpendBudgetLedger`, `createSpendBudgetedModelProvider`, and a `spendBudget` option on `runAgent` and
`createOmega` (docs: production/cost-and-budgets.md). **Omega ships prices for Vertex AI only**; other vendors
need a `priceTable` entry. On the Gemini free tier every call costs $0, so **a USD budget can't stop a runaway
loop. Use call caps instead** (section 3). Tirion's `usage` on the Claude plan is an estimate only
(`pricing.estimate_only: true`).

### Never ask a person

- Omega: deny by default (docs: how-to/tools/deny-tools-by-default.md); `createPermissionApprovalHandler`
  (`permissions.d.ts`). Careful: a tool with **no annotations is never asked about**, so a deny-all handler does
  not stop it. Annotate destructive tools.
- Tirion: `--prompt-permission-mode fail-on-ask` (deny and exit non-zero instead of waiting). See section 4.

### Tests without real models

`scriptedModel`, `lastToolOutputs` and `liveOrScripted` from `@future-agi/omega-core/testing`. A scripted model
returns `{ content, toolCalls }` per request (recipe 46 shows a full team scripted).

### Trace for judges

`OMEGA_TRACE_FILE=runs/<run-id>/omega-trace.jsonl`. Local Studio: `omega dev` (127.0.0.1:4191) for the demo.
OTLP export (recipe 57): `CompositeTraceSink`, `InMemoryTraceSink`, `resolveOtelEgressFromEnv`.

## 3. Models: Gemini free tier

- Build the provider with `createProviderFromModel("google:gemini-3.5-flash-lite")` (`models.d.ts`). The key comes
  from **`GEMINI_API_KEY`** (Omega's docs say this one, not `GOOGLE_API_KEY`). `omega login` does **not** feed
  library code.
- **Gemini rejects `prompt_cache_key`**, which Omega's OpenAI-compatible route adds when a run passes
  `promptCacheKey`. `omega chat --backend google` is broken by this in 1.3.0 and still in 1.4.2. In our code: never
  pass `promptCacheKey`, and set `promptCaching: false` on every agent. **Verified live (Dec 17, step 07):** `runAgent({ ..., model: "google:gemini-3.5-flash-lite", promptCaching: false,
  output: zodSchema }, input)` returned schema-valid JSON in `content` in 1.9 s, with `usage` = `{ inputTokens: 89, outputTokens: 18,
  totalTokens: 107 }` and no `prompt_cache_key` error. `createProviderFromModel(m, { retry: withRefusedRetry({ maxRetries }),
  timeoutMs })` plugs in through `runAgent`'s `providerFromModel` option.
- Retries: `withRefusedRetry(options)` retries refused (rate-limited) requests.
- Models and free-tier limits (AI Studio, Dec 16): Planner and Verifier `google:gemini-3.5-flash-lite` (15
  requests/min, 250K input tokens/min, **500 requests/day**). Reporter `google:gemini-3.5-flash`, which is served by
  Gemini 3.6 Flash (5 requests/min, **20 requests/day**). The 2.5 models return 404, and Omega's google default is
  still `gemini-2.5-flash`, so always pass the model explicitly. Quotas reset at midnight Pacific = **1:30 PM IST**.
- Call caps to put in config: `maxModelCallsPerRun` (e.g. 300 for Flash-Lite), `maxReporterCalls` (≤ 5), pacing
  via `minMinutesPerItem` if the per-minute limit is hit. On cap or 429 after retries: Planner → template brief
  (`plan_fallback`), Verifier → Flash once, then `verifier_skipped` (merge only if every deterministic check
  passed), Reporter → template text.

## 4. Answers to SPEC section 14

1. **Omega APIs**: sections 1–3 above.
2. **Tirion access** (probe Dec 17, in the target, session `sess_cbe2d53a2d7f27ea`, 45 s, exit 0): `tirion --cd
   <target> --prompt @brief.md --access auto --prompt-permission-mode fail-on-ask --timeout 600 --format
   result-json` edited a file and ran pytest **without asking** (stderr showed one `permission: allowed once`
   line from the access level). Result JSON has `outcome.status`, `session_id`, `usage`, `final_text`.
   **Tirion's shell sandbox blocks all sockets, even loopback**, so 2 boltons tests fail *inside Tirion*
   (`tests/test_socketutils.py::test_socketutils_netstring` and `..._netstring_timeout`). Builder briefs must
   tell Tirion to run `pytest -q -p no:cacheprovider -k "not netstring"` and not to "fix" those two. The
   Gatekeeper runs the full suite outside Tirion. Sandbox modes: `best-effort` (default), `required`, `off`,
   `external`; keep the default.
3. **`gh pr checks`** (gh 2.107.0): `--json <fields>`, `--watch`, `--required`, `--fail-fast`.
4. **SonarQube check name on PRs**: unknown until the first PR on the target (step Y2).
5. **Models and cost**: section 3. $0 per call on the free tier; Tirion runs on the Claude plan (estimated usage only).
6. **SonarQube host**: EU, `https://sonarcloud.io`, organization `ishan5608`.

**Vortex**: not available on the Free plan, and the Tirion team says it won't be for the event
(github.com/tirioncode/tirion/discussions/4). We're waiting on the organizers (Discord #questions) before switching
CLAUDE.md's `tirion vortex status` precondition to the hosted SonarQube MCP server.
