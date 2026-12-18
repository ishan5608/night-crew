/**
 * Verifier (SPEC 5.4 step 5): an Omega agent that checks a PR diff does what the brief asked and nothing else.
 * It runs after the rule checks and can only reject. If its model fails after retries, the reporter model gets one
 * try; if that fails too the verdict is `skipped` and the deterministic checks decide.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { CrewConfig } from "../lib/config.js";
import { callStructured, defaultProviderFromModel, recordUsage, type ProviderFromModel, type UsageCrew, type UsageItems } from "../lib/omega.js";
import type { WorkItem } from "../lib/types.js";
import type { Verifier, VerifyResult } from "./gatekeeper.js";

export const VERIFIER_DESCRIPTION = "Checks a diff does what the brief asked and nothing else";
export const MAX_DIFF_LINES = 400;

export const verifierOutputSchema = z.object({ ok: z.boolean(), reasons: z.array(z.string()) });

export const VERIFIER_INSTRUCTIONS = [
  "You review one small code change made by a coding agent against the brief it was given.",
  "Reject it when the diff does something the brief didn't ask for, touches unrelated code, changes behaviour,",
  "weakens or removes tests, or doesn't address the finding. Otherwise accept it.",
  'Answer with one JSON object only, no prose and no code fences: {"ok": boolean, "reasons": string[]}.',
  "When ok is false, give one short reason per problem.",
].join("\n");

/** The first 400 lines of the diff, with a note when it was cut. */
export function clipDiff(diff: string, max = MAX_DIFF_LINES): string {
  const lines = diff.split("\n");
  if (lines.length <= max) return diff;
  return `${lines.slice(0, max).join("\n")}\n… (${lines.length - max} more lines not shown)`;
}

export function verifierInput(brief: string, diff: string): string {
  return ["Brief:", brief.trim() || "(no brief found)", "", `Diff (first ${MAX_DIFF_LINES} lines):`, clipDiff(diff)].join("\n");
}

export interface VerifierOptions {
  config: CrewConfig;
  /** Night Crew's `state/` folder; the brief is read from `briefs/<id>.md`. */
  stateDir: string;
  items?: UsageItems;
  crew?: UsageCrew;
  providerFromModel?: ProviderFromModel;
  /** False once the run's model-call cap is reached: the verdict is then `skipped` without asking a model. */
  modelAllowed?: () => boolean;
}

/** The Omega verifier as the Gatekeeper's `Verifier` hook. */
export function createVerifier(opts: VerifierOptions): Verifier {
  const providerFromModel = opts.providerFromModel ?? defaultProviderFromModel;
  const stateDir = resolve(opts.stateDir);
  return async (item: WorkItem, diff: string): Promise<VerifyResult> => {
    const briefPath = join(stateDir, "briefs", `${item.id}.md`);
    const input = verifierInput(existsSync(briefPath) ? readFileSync(briefPath, "utf8") : "", diff);
    const errors: string[] = [];
    let tokens = 0;
    let verdict: VerifyResult | null = null;
    for (const model of [opts.config.models.verifier, opts.config.models.reporter]) {
      if (opts.modelAllowed?.() === false) {
        errors.push("model call cap reached");
        break;
      }
      const spec = { id: "verifier", description: VERIFIER_DESCRIPTION, instructions: VERIFIER_INSTRUCTIONS, model };
      const res = await callStructured(spec, input, verifierOutputSchema, providerFromModel);
      tokens += res.tokens;
      if (res.ok) {
        verdict = { ok: res.value.ok, reasons: res.value.reasons, model };
        break;
      }
      errors.push(`${model}: ${res.error}`);
    }
    const calls = errors.filter((e) => e !== "model call cap reached").length + (verdict ? 1 : 0);
    if (opts.items) recordUsage(opts.items, opts.crew, item.id, calls, tokens);
    return verdict ?? { ok: true, reasons: [], skipped: true, detail: errors.join("; ") };
  };
}
