/**
 * Shared Omega plumbing for the model-backed roles (Planner, Verifier): one structured call with a zod schema,
 * plus counting model calls and tokens on the item and the crew (Gemini free tier costs $0, so calls are the budget).
 */
import { createProviderFromModel, modelErrorHttpStatus, runAgent, withRefusedRetry, type ModelProvider } from "@future-agi/omega-core";
import type { z } from "zod";
import type { CrewState, WorkItem } from "./types.js";

export const MODEL_TIMEOUT_MS = 60_000;
export const MODEL_RETRIES = 3;

export type ProviderFromModel = (model: string) => ModelProvider;

/** The real provider: refused (429) requests retried up to 3 times, 60 s per request. */
export const defaultProviderFromModel: ProviderFromModel = (model) =>
  createProviderFromModel(model, { retry: withRefusedRetry({ maxRetries: MODEL_RETRIES }), timeoutMs: MODEL_TIMEOUT_MS });

/** The most one Reporter model may take in all: the first is a thinking model that can send nothing for over a minute. */
export const REPORTER_TOTAL_MS = 120_000;
export const REPORTER_FALLBACK_TOTAL_MS = 60_000;
export const REPORTER_RETRIES = 2;

/** The Reporter's first model: 120 s per request, 2 refused-request retries, low reasoning effort. */
export const reporterProviderFromModel: ProviderFromModel = (model) =>
  createProviderFromModel(model, {
    retry: withRefusedRetry({ maxRetries: REPORTER_RETRIES }),
    timeoutMs: REPORTER_TOTAL_MS,
    totalTimeoutMs: REPORTER_TOTAL_MS,
    reasoningEffort: "low",
  });

/** The Reporter's second model: like the default provider, with 60 s per request also for an answer that trickles in. */
export const reporterFallbackProviderFromModel: ProviderFromModel = (model) =>
  createProviderFromModel(model, {
    retry: withRefusedRetry({ maxRetries: MODEL_RETRIES }),
    timeoutMs: REPORTER_FALLBACK_TOTAL_MS,
    totalTimeoutMs: REPORTER_FALLBACK_TOTAL_MS,
  });

export interface AgentSpec {
  id: string;
  description: string;
  instructions: string;
  model: string;
}

/** `status` is the HTTP status of a refused call, when the provider answered with one. */
export type CallResult<T> = { ok: true; value: T; tokens: number } | { ok: false; error: string; tokens: number; status?: number };

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The text of a run's `content`, whether a string or content parts. */
export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part: unknown) => {
      if (typeof part !== "object" || part === null) return "";
      const text = (part as { text?: unknown }).text;
      return typeof text === "string" ? text : "";
    })
    .join("");
}

/** Drop a surrounding ```json fence, if the model added one. */
export function stripFence(text: string): string {
  const t = text.trim();
  if (!t.startsWith("```")) return t;
  const firstBreak = t.indexOf("\n");
  if (firstBreak === -1) return "";
  const body = t.slice(firstBreak + 1).trimEnd();
  return (body.endsWith("```") ? body.slice(0, -3) : body).trim();
}

/** Parse model text as JSON and validate it; returns the problem as text on failure. */
export function parseOutput<T>(text: string, schema: z.ZodType<T>): { ok: true; value: T } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(stripFence(text));
  } catch {
    return { ok: false, error: "output is not JSON" };
  }
  const res = schema.safeParse(raw);
  if (res.success) return { ok: true, value: res.data };
  const issues = res.error.issues.map((i) => `${i.path.map(String).join(".") || "(root)"}: ${i.message}`);
  return { ok: false, error: `output does not match the schema: ${issues.join("; ")}` };
}

/**
 * One Omega agent run with structured output. Never throws: a model error or invalid output is an `ok: false` result.
 * `limitMs` ends the whole call. Omega's `totalTimeoutMs` starts again with every retry, and doesn't count the waits.
 */
export async function callStructured<T>(
  spec: AgentSpec,
  input: string,
  schema: z.ZodType<T>,
  providerFromModel: ProviderFromModel,
  limitMs?: number,
): Promise<CallResult<T>> {
  const stop = new AbortController();
  const timer = limitMs === undefined ? undefined : setTimeout(() => stop.abort(new Error(`no answer within ${limitMs / 1000} s`)), limitMs);
  try {
    const out = await runAgent(
      { id: spec.id, name: spec.id, description: spec.description, instructions: spec.instructions, model: spec.model, promptCaching: false, output: schema },
      input,
      { providerFromModel, run: { signal: stop.signal } },
    );
    const tokens = out.usage?.totalTokens ?? (out.usage?.inputTokens ?? 0) + (out.usage?.outputTokens ?? 0);
    const parsed = parseOutput(contentText(out.content), schema);
    return parsed.ok ? { ok: true, value: parsed.value, tokens } : { ok: false, error: parsed.error, tokens };
  } catch (err) {
    const status = modelErrorHttpStatus(err);
    return { ok: false, error: `model error: ${errorText(err)}`, tokens: 0, ...(status === undefined ? {} : { status }) };
  } finally {
    clearTimeout(timer);
  }
}

export interface UsageItems {
  get(id: string): WorkItem | undefined;
  upsert(item: WorkItem): WorkItem;
}

export interface UsageCrew {
  load(): CrewState | undefined;
  update(patch: Partial<CrewState>): CrewState;
}

/** Add model calls and tokens to the item (`modelCalls`, `tokens`) and the crew (`modelCallsUsed`). */
export function recordUsage(items: UsageItems, crew: UsageCrew | undefined, id: string, calls: number, tokens: number): void {
  if (calls === 0 && tokens === 0) return;
  const item = items.get(id);
  if (item) items.upsert({ ...item, modelCalls: (item.modelCalls ?? 0) + calls, tokens: (item.tokens ?? 0) + tokens });
  const state = crew?.load();
  if (crew && state) crew.update({ modelCallsUsed: (state.modelCallsUsed ?? 0) + calls });
}
