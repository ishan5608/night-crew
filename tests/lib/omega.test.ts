import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelProviderHttpError } from "@future-agi/omega-core";
import { functionModel, scriptedModel } from "@future-agi/omega-core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  callStructured,
  contentText,
  defaultProviderFromModel,
  MODEL_TIMEOUT_MS,
  parseOutput,
  recordUsage,
  REPORTER_FALLBACK_TOTAL_MS,
  REPORTER_RETRIES,
  REPORTER_TOTAL_MS,
  reporterFallbackProviderFromModel,
  reporterProviderFromModel,
  stripFence,
} from "../../src/lib/omega.js";
import { CrewStateStore, ItemStore } from "../../src/lib/state.js";
import type { WorkItem } from "../../src/lib/types.js";

const schema = z.object({ ok: z.boolean() });
const spec = { id: "t", description: "test", instructions: "answer", model: "google:test" };

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nc-omega-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("parsing", () => {
  it("reads string and part content", () => {
    expect(contentText("hi")).toBe("hi");
    expect(contentText([{ type: "text", text: "a" }, { type: "image" }, null, { text: "b" }])).toBe("ab");
    expect(contentText(42)).toBe("");
  });

  it("strips a code fence", () => {
    expect(stripFence('```json\n{"ok":true}\n```')).toBe('{"ok":true}');
    expect(stripFence('```\n{"ok":true}')).toBe('{"ok":true}');
    expect(stripFence("```")).toBe("");
    expect(stripFence(' {"ok":true} ')).toBe('{"ok":true}');
  });

  it("validates against the schema", () => {
    expect(parseOutput('{"ok":true}', schema)).toEqual({ ok: true, value: { ok: true } });
    expect(parseOutput("{", schema)).toEqual({ ok: false, error: "output is not JSON" });
    const bad = parseOutput('{"ok":"yes"}', schema);
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.error).toContain("ok:");
    expect(!parseOutput("[]", schema).ok && "x").toBe("x");
  });
});

describe("callStructured", () => {
  it("returns the parsed value and tokens", async () => {
    const model = scriptedModel({ id: "google:test", turns: [{ content: '{"ok":true}', usage: { inputTokens: 7, outputTokens: 3 } }] });
    expect(await callStructured(spec, "q", schema, () => model)).toEqual({ ok: true, value: { ok: true }, tokens: 10 });
  });

  it("reports invalid output and model errors without throwing", async () => {
    const bad = scriptedModel({ id: "google:test", turns: [{ content: "no", usage: { totalTokens: 5 } }] });
    expect(await callStructured(spec, "q", schema, () => bad)).toEqual({ ok: false, error: "output is not JSON", tokens: 5 });
    const failing = scriptedModel({ id: "google:test", turns: [new Error("429")] });
    const res = await callStructured(spec, "q", schema, () => failing);
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error).toContain("model error: 429");
    expect(res).not.toHaveProperty("status");
    const refused = scriptedModel({ id: "google:test", turns: [new ModelProviderHttpError("quota", 429)] });
    expect(await callStructured(spec, "q", schema, () => refused)).toMatchObject({ ok: false, status: 429 });
    const throwing = await callStructured(spec, "q", schema, () => {
      throw "boom";
    });
    expect(!throwing.ok && throwing.error).toBe("model error: boom");
  });

  it("builds a real provider without calling it", () => {
    expect(defaultProviderFromModel("google:gemini-3.5-flash-lite").id).toBe("google:gemini-3.5-flash-lite");
    expect(reporterProviderFromModel("google:gemini-3.5-flash").id).toBe("google:gemini-3.5-flash");
    expect(reporterFallbackProviderFromModel("google:gemini-3.5-flash-lite").id).toBe("google:gemini-3.5-flash-lite");
    expect([REPORTER_TOTAL_MS, REPORTER_FALLBACK_TOTAL_MS, REPORTER_RETRIES, MODEL_TIMEOUT_MS]).toEqual([120_000, 60_000, 2, 60_000]);
  });

  it("ends a silent model at the limit", async () => {
    const silent = functionModel({ id: "google:test", respond: () => new Promise<string>(() => undefined) });
    const from = Date.now();
    const res = await callStructured(spec, "q", schema, () => silent, 50);
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error).toContain("no answer within 0.05 s");
    expect(Date.now() - from).toBeLessThan(2000);
  });
});

describe("recordUsage", () => {
  it("adds calls and tokens to the item and calls to the crew", () => {
    const items = new ItemStore(join(dir, "items.json"));
    items.upsert({ id: "NC-001", kind: "bug", title: "t", sonarKeys: [], file: "a.py", priority: 1, state: "QUEUED", attempts: 0, tirionSessionIds: [], costUsd: 0, omegaRunIds: [], createdAt: "x", updatedAt: "x", history: [] } satisfies WorkItem);
    const crew = new CrewStateStore(join(dir, "crew.json"));
    crew.save({ runId: "r", startedAt: "x", restarts: 0, budgetSpentUsd: 0, consecutiveFailures: 0, nextItemNumber: 2 });
    recordUsage(items, crew, "NC-001", 2, 30);
    recordUsage(items, crew, "NC-001", 1, 5);
    recordUsage(items, crew, "NC-001", 0, 0);
    recordUsage(items, undefined, "NC-404", 1, 1);
    expect(items.get("NC-001")).toMatchObject({ modelCalls: 3, tokens: 35 });
    expect(crew.load()?.modelCallsUsed).toBe(3);
  });
});
