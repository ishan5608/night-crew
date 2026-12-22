/**
 * The Verifier test set (`npm run verifier:eval`, docs/eval/README.md): runs the real `createVerifier` on changes with a
 * known right answer and counts how often it agrees. The logic lives here; `scripts/verifier-eval.mjs` only wires argv,
 * the case file and the exit code. The labels (`expect`, `why`, `group`) never reach the model.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { tirionSummaryPath } from "../agents/builder.js";
import type { VerifyResult } from "../agents/gatekeeper.js";
import { createVerifier } from "../agents/verifier.js";
import { loadConfig, type CrewConfig } from "./config.js";
import { mask } from "./mask.js";
import type { ProviderFromModel } from "./omega.js";
import { checkProviderKeys } from "./preflight.js";
import { writeJsonAtomic } from "./state.js";
import { nowIso } from "./time.js";
import type { WorkItem } from "./types.js";

export const DEFAULT_REPEAT = 1;
/** The free tier allows 15 requests a minute. */
export const DEFAULT_RPM = 12;
const MINUTE_MS = 60_000;
const REASON_CHARS = 200;

export const VERIFIER_EVAL_USAGE = "usage: verifier:eval [--repeat <n>] [--group <name>] [--rpm <n>] [--json <file>]";

// ---- flags and cases ----

export class VerifierEvalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VerifierEvalError";
  }
}

export interface VerifierEvalFlags {
  repeat: number;
  rpm: number;
  group?: string;
  json?: string;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function rawFlags(argv: readonly string[]): { repeat?: string; group?: string; rpm?: string; json?: string } {
  const option = { type: "string" } as const;
  try {
    return parseArgs({ args: [...argv], options: { repeat: option, group: option, rpm: option, json: option } }).values;
  } catch (err) {
    throw new VerifierEvalError(`${errorText(err)}\n${VERIFIER_EVAL_USAGE}`);
  }
}

export function parseVerifierEvalFlags(argv: readonly string[]): VerifierEvalFlags {
  const raw = rawFlags(argv);
  const repeat = Number(raw.repeat ?? DEFAULT_REPEAT);
  const rpm = Number(raw.rpm ?? DEFAULT_RPM);
  if (!Number.isSafeInteger(repeat) || repeat < 1) throw new VerifierEvalError("--repeat needs a whole number of 1 or more");
  if (!Number.isFinite(rpm) || rpm <= 0) throw new VerifierEvalError("--rpm needs a positive number");
  if (raw.group === "") throw new VerifierEvalError("--group needs a name");
  if (raw.json === "") throw new VerifierEvalError("--json needs a file");
  return { repeat, rpm, ...(raw.group === undefined ? {} : { group: raw.group }), ...(raw.json === undefined ? {} : { json: raw.json }) };
}

const caseSchema = z.object({
  id: z.string().min(1),
  item: z.string().regex(/^[\w-]+$/, "expected an item id such as NC-014"),
  group: z.string().min(1),
  expect: z.enum(["accept", "reject"]),
  rule: z.string().optional(),
  kind: z.enum(["security", "hotspot", "bug", "complexity", "coverage", "smell"]),
  message: z.string().optional(),
  file: z.string().min(1),
  lines: z.tuple([z.number(), z.number()]).optional(),
  brief: z.string().min(1),
  notes: z.string().optional(),
  diff: z.string().min(1),
});

export type VerifierCase = z.infer<typeof caseSchema>;

const casesSchema = z.object({ cases: z.array(caseSchema).min(1) });

/** Read and validate the case file, then keep `group` when one is given. */
export function loadCases(file: string, group?: string): VerifierCase[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new VerifierEvalError(`cannot read ${file}: ${errorText(err)}`);
  }
  const parsed = casesSchema.safeParse(raw);
  if (!parsed.success) throw new VerifierEvalError(`invalid cases in ${file}:\n${z.prettifyError(parsed.error)}`);
  const { cases } = parsed.data;
  if (group === undefined) return cases;
  const kept = cases.filter((c) => c.group === group);
  if (kept.length > 0) return kept;
  throw new VerifierEvalError(`no group ${group}; there are ${[...new Set(cases.map((c) => c.group))].join(", ")}`);
}

// ---- one answer ----

export type Answer = "accept" | "reject" | "none";
export type Score = "right" | "wronglyRejected" | "wronglyAccepted" | "noAnswer";

export interface AnswerResult {
  got: Answer;
  score: Score;
  reasons: string[];
  /** The model that answered; the crew falls back to the reporter model when the verifier model fails. */
  model?: string;
  /** Why there was no answer. */
  detail?: string;
}

export interface CaseResult {
  id: string;
  group: string;
  expected: "accept" | "reject";
  answers: AnswerResult[];
}

/** A skipped verdict has `ok: true`, but no model answered: it is never right. */
export function scoreAnswer(expected: "accept" | "reject", verdict: VerifyResult): AnswerResult {
  const reasons = verdict.reasons.map((r) => mask(r));
  if (verdict.skipped) return { got: "none", score: "noAnswer", reasons, detail: mask(verdict.detail ?? "no reason given") };
  const got = verdict.ok ? "accept" : "reject";
  const wrong = got === "accept" ? "wronglyAccepted" : "wronglyRejected";
  return { got, score: got === expected ? "right" : wrong, reasons, ...(verdict.model === undefined ? {} : { model: verdict.model }) };
}

/** The work item as the crew would hand it to the Verifier. */
function itemOf(c: VerifierCase, now: string): WorkItem {
  return {
    id: c.item,
    kind: c.kind,
    title: c.message ?? c.rule ?? c.item,
    sonarKeys: [],
    ...(c.rule === undefined ? {} : { rule: c.rule }),
    ...(c.message === undefined ? {} : { message: c.message }),
    file: c.file,
    ...(c.lines === undefined ? {} : { lines: c.lines }),
    priority: 0,
    state: "PR_OPEN",
    attempts: 1,
    tirionSessionIds: [],
    costUsd: 0,
    omegaRunIds: [],
    createdAt: now,
    updatedAt: now,
    history: [],
  };
}

// ---- the run ----

export interface VerifierEvalDeps {
  loadConfig: () => CrewConfig;
  env: NodeJS.ProcessEnv;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  out: (line: string) => void;
  /** Tests pass scripted models; the default is the crew's real provider. */
  providerFromModel?: ProviderFromModel;
}

export const defaultVerifierEvalDeps: VerifierEvalDeps = {
  loadConfig: () => loadConfig(),
  env: process.env,
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  out: (line) => console.log(line),
};

type Clock = Pick<VerifierEvalDeps, "now" | "sleep">;

/**
 * Runs one verification at a time, at most `rpm` model calls a minute on average. A verification that needed the fallback
 * made two calls, so the next one waits twice as long. The provider's own resends after a 429 are not counted.
 */
function createPacer(rpm: number, clock: Clock): (work: () => Promise<VerifyResult>, callsOf: (v: VerifyResult) => number) => Promise<VerifyResult> {
  let nextAt = Number.NEGATIVE_INFINITY;
  return async (work, callsOf) => {
    const wait = nextAt - clock.now();
    if (wait > 0) await clock.sleep(wait);
    const startedAt = clock.now();
    const verdict = await work();
    nextAt = startedAt + (MINUTE_MS / rpm) * callsOf(verdict);
    return verdict;
  };
}

/** Run every case `repeat` times and report each one as it finishes. */
export async function evaluateCases(
  cases: readonly VerifierCase[],
  opts: { config: CrewConfig; repeat: number; rpm: number; onCase?: (result: CaseResult) => void },
  deps: Clock & Pick<VerifierEvalDeps, "providerFromModel">,
): Promise<CaseResult[]> {
  const { config, repeat } = opts;
  const pace = createPacer(opts.rpm, deps);
  const callsOf = (v: VerifyResult): number => (v.model === config.models.verifier ? 1 : 2);
  const root = mkdtempSync(join(tmpdir(), "nc-verifier-eval-"));
  try {
    const results: CaseResult[] = [];
    for (const [index, c] of cases.entries()) {
      // A folder per case: two cases can share an item id, and one's notes must not reach the other.
      const stateDir = join(root, String(index));
      mkdirSync(join(stateDir, "briefs"), { recursive: true });
      writeFileSync(join(stateDir, "briefs", `${c.item}.md`), c.brief);
      if (c.notes !== undefined) writeFileSync(tirionSummaryPath(stateDir, c.item), `${c.notes.trim()}\n`);
      const verify = createVerifier({ config, stateDir, ...(deps.providerFromModel ? { providerFromModel: deps.providerFromModel } : {}) });
      const item = itemOf(c, nowIso(config.timezone));
      const result: CaseResult = { id: c.id, group: c.group, expected: c.expect, answers: [] };
      for (let n = 0; n < repeat; n++) result.answers.push(scoreAnswer(c.expect, await pace(() => verify(item, c.diff), callsOf)));
      results.push(result);
      opts.onCase?.(result);
    }
    return results;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ---- totals and text ----

export type Totals = Record<Score, number> & { answers: number };

function totalsOf(results: readonly CaseResult[]): Totals {
  const answers = results.flatMap((r) => r.answers);
  const count = (score: Score): number => answers.filter((a) => a.score === score).length;
  return {
    answers: answers.length,
    right: count("right"),
    wronglyRejected: count("wronglyRejected"),
    wronglyAccepted: count("wronglyAccepted"),
    noAnswer: count("noAnswer"),
  };
}

export interface EvalSummary {
  total: Totals;
  groups: Record<string, Totals>;
  /** Answers that came from the fallback model, not the Verifier's own. */
  fallbackAnswers: number;
}

export function summarize(results: readonly CaseResult[], verifierModel: string): EvalSummary {
  const names = [...new Set(results.map((r) => r.group))];
  return {
    total: totalsOf(results),
    groups: Object.fromEntries(names.map((name) => [name, totalsOf(results.filter((r) => r.group === name))])),
    fallbackAnswers: results.flatMap((r) => r.answers).filter((a) => a.model !== undefined && a.model !== verifierModel).length,
  };
}

function oneLine(text: string): string {
  const line = text
    .split("\n")
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .join(" ");
  return line.length > REASON_CHARS ? `${line.slice(0, REASON_CHARS)}…` : line;
}

/** `reject`, or with `--repeat` how often each answer came: `accept 1/3, reject 2/3`. */
function gotText(answers: readonly AnswerResult[]): string {
  const label: Record<Answer, string> = { accept: "accept", reject: "reject", none: "no answer" };
  const counts = new Map<Answer, number>();
  for (const a of answers) counts.set(a.got, (counts.get(a.got) ?? 0) + 1);
  return [...counts].map(([got, n]) => (answers.length === 1 ? label[got] : `${label[got]} ${n}/${answers.length}`)).join(", ");
}

/** One line per case: id, expected, got, and the first reason when an answer was wrong or missing. */
export function formatCase(r: CaseResult): string {
  const head = `${r.id.padEnd(18)} expected ${r.expected}  got ${gotText(r.answers)}`;
  const bad = r.answers.find((a) => a.score !== "right");
  if (!bad) return head;
  return `${head}  ✗ ${oneLine(bad.detail ?? bad.reasons[0] ?? "(no reason given)")}`;
}

function totalsLine(name: string, t: Totals): string {
  return (
    `${name.padEnd(14)} right ${t.right}/${t.answers} · wrongly rejected ${t.wronglyRejected} · ` +
    `wrongly accepted ${t.wronglyAccepted} · no answer ${t.noAnswer}`
  );
}

export function formatSummary(s: EvalSummary): string[] {
  const lines = ["", ...Object.entries(s.groups).map(([name, t]) => totalsLine(name, t)), totalsLine("total", s.total)];
  if (s.fallbackAnswers > 0) lines.push(`${s.fallbackAnswers} answer(s) came from the fallback model, not the Verifier's own.`);
  return lines;
}

// ---- entry point ----

interface Setup {
  flags: VerifierEvalFlags;
  cases: VerifierCase[];
  config: CrewConfig;
}

/** Everything that can be wrong before the first model call. */
function setUp(argv: readonly string[], casesFile: string, deps: VerifierEvalDeps): Setup {
  const flags = parseVerifierEvalFlags(argv);
  const cases = loadCases(casesFile, flags.group);
  const config = deps.loadConfig();
  checkProviderKeys(config.models, deps.env);
  return { flags, cases, config };
}

/** Exit code 0: every case was answered (right or wrong). 1: some got no answer. 2: bad flags, cases, config or key. */
export async function verifierEvalMain(argv: readonly string[], casesFile: string, deps: VerifierEvalDeps = defaultVerifierEvalDeps): Promise<number> {
  let setup: Setup;
  try {
    setup = setUp(argv, casesFile, deps);
  } catch (err) {
    deps.out(`verifier:eval: ${mask(errorText(err))}`);
    return 2;
  }
  const { flags, cases, config } = setup;
  const startedAt = nowIso(config.timezone);
  deps.out(`${cases.length} case(s) × ${flags.repeat} with ${config.models.verifier}, at most ${flags.rpm} calls a minute`);
  const onCase = (result: CaseResult): void => deps.out(formatCase(result));
  const results = await evaluateCases(cases, { config, repeat: flags.repeat, rpm: flags.rpm, onCase }, deps);
  const summary = summarize(results, config.models.verifier);
  for (const line of formatSummary(summary)) deps.out(line);
  if (flags.json !== undefined) {
    const { repeat, rpm, group } = flags;
    writeJsonAtomic(flags.json, { startedAt, endedAt: nowIso(config.timezone), model: config.models.verifier, repeat, rpm, group, summary, cases: results });
    deps.out(`Wrote ${flags.json}`);
  }
  return summary.total.noAnswer === 0 ? 0 : 1;
}
