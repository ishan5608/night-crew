import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionModel, scriptedModel } from "@future-agi/omega-core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clipDiff, createVerifier, MAX_DIFF_LINES, verifierInput } from "../../src/agents/verifier.js";
import { parseConfig, type CrewConfig } from "../../src/lib/config.js";
import { CrewStateStore, ItemStore } from "../../src/lib/state.js";
import type { WorkItem } from "../../src/lib/types.js";

const baseConfig = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "config", "crew.config.json"), "utf8")) as Record<
  string,
  unknown
>;

/** A provider's id must be the model spec the agent asks for. */
const VERIFIER_MODEL = "google:gemini-3.5-flash-lite";

let dir: string;
let stateDir: string;
let items: ItemStore;
let crew: CrewStateStore;

const config = (): CrewConfig => parseConfig({ ...baseConfig, targetDir: dir, pythonCmd: ["python"], testCmd: ["pytest", "-q"], minMinutesPerItem: 0 });

const item: WorkItem = {
  id: "NC-014",
  kind: "smell",
  title: "Remove redundant jump",
  sonarKeys: ["AX1"],
  file: "boltons/strutils.py",
  priority: 60,
  state: "PR_OPEN",
  attempts: 0,
  tirionSessionIds: [],
  costUsd: 0,
  omegaRunIds: [],
  createdAt: "2026-12-21T01:00:00+05:30",
  updatedAt: "2026-12-21T01:00:00+05:30",
  history: [],
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nc-verifier-"));
  stateDir = join(dir, "state");
  mkdirSync(join(stateDir, "briefs"), { recursive: true });
  writeFileSync(join(stateDir, "briefs", "NC-014.md"), "Item: NC-014\nDo: remove the jump.\n");
  items = new ItemStore(join(stateDir, "items.json"), "Asia/Kolkata");
  items.upsert(item);
  crew = new CrewStateStore(join(stateDir, "crew.json"));
  crew.save({ runId: "r", startedAt: "2026-12-21T01:00:00+05:30", restarts: 0, budgetSpentUsd: 0, consecutiveFailures: 0, nextItemNumber: 15 });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("input", () => {
  it("clips the diff to 400 lines", () => {
    const long = Array.from({ length: 450 }, (_, i) => `+l${i}`).join("\n");
    const clipped = clipDiff(long).split("\n");
    expect(clipped).toHaveLength(MAX_DIFF_LINES + 1);
    expect(clipped.at(-1)).toBe("… (50 more lines not shown)");
    expect(clipDiff("+x")).toBe("+x");
    expect(verifierInput("", "+x")).toContain("(no brief found)");
  });
});

describe("createVerifier", () => {
  it("skips without a model call once the model-call cap is reached", async () => {
    const seen: string[] = [];
    const model = scriptedModel({ id: VERIFIER_MODEL, turns: [{ content: '{"ok": true, "reasons": []}' }] });
    const verify = createVerifier({ config: config(), stateDir, items, crew, providerFromModel: (m) => (seen.push(m), model), modelAllowed: () => false });
    expect(await verify(item, "+x\n")).toEqual({ ok: true, reasons: [], skipped: true, detail: "model call cap reached" });
    expect(seen).toEqual([]);
    expect(crew.load()?.modelCallsUsed).toBeUndefined();
  });

  it("passes the brief and diff to the verifier model and returns its verdict", async () => {
    const seen: string[] = [];
    const model = scriptedModel({ id: VERIFIER_MODEL, turns: [{ content: '{"ok": false, "reasons": ["renames a public function"]}', usage: { totalTokens: 50 } }] });
    const verify = createVerifier({ config: config(), stateDir, items, crew, providerFromModel: (m) => (seen.push(m), model) });
    const out = await verify(item, "+def renamed():\n");
    expect(out).toEqual({ ok: false, reasons: ["renames a public function"], model: "google:gemini-3.5-flash-lite" });
    expect(seen).toEqual(["google:gemini-3.5-flash-lite"]);
    const sent = JSON.stringify(model.requests);
    expect(sent).toContain("Do: remove the jump.");
    expect(sent).toContain("+def renamed():");
    expect(items.get("NC-014")).toMatchObject({ modelCalls: 1, tokens: 50 });
    expect(crew.load()?.modelCallsUsed).toBe(1);
  });

  it("tries the reporter model once when the verifier model fails (scripted 429)", async () => {
    const seen: string[] = [];
    const provider = (m: string) => {
      seen.push(m);
      return m === "google:gemini-3.5-flash"
        ? scriptedModel({ id: m, turns: ['{"ok": true, "reasons": []}'] })
        : functionModel({ id: m, respond: () => new Error("429 Too Many Requests") });
    };
    const out = await createVerifier({ config: config(), stateDir, items, crew, providerFromModel: provider })(item, "+x");
    expect(out).toEqual({ ok: true, reasons: [], model: "google:gemini-3.5-flash" });
    expect(seen).toEqual(["google:gemini-3.5-flash-lite", "google:gemini-3.5-flash"]);
    expect(items.get("NC-014")?.modelCalls).toBe(2);
  });

  it("is skipped when both models fail or answer badly", async () => {
    const provider = (m: string) =>
      m === "google:gemini-3.5-flash" ? scriptedModel({ id: m, turns: ["nope"] }) : functionModel({ id: m, respond: () => new Error("429") });
    const out = await createVerifier({ config: config(), stateDir, items, crew, providerFromModel: provider })(item, "+x");
    expect(out.ok).toBe(true);
    expect(out.skipped).toBe(true);
    expect(out.detail).toContain("429");
    expect(out.detail).toContain("not JSON");
    expect(crew.load()?.modelCallsUsed).toBe(2);
  });

  it("works without a brief file or usage stores", async () => {
    const model = scriptedModel({ id: VERIFIER_MODEL, turns: ['{"ok": true, "reasons": []}'] });
    const out = await createVerifier({ config: config(), stateDir: join(dir, "empty"), providerFromModel: () => model })(item, "+x");
    expect(out.ok).toBe(true);
    expect(JSON.stringify(model.requests)).toContain("(no brief found)");
  });
});
