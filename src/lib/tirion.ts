/**
 * Tirion wrapper (SPEC 5.3, 11.1). Plain functions, no global state, so an Omega step
 * (recipe 52 supervised command worker or a tool step) can call them directly.
 * Every process goes through `exec.ts`.
 */
import { z } from "zod";
import { run, type RunOptions, type RunResult } from "./exec.js";
import { nowIso } from "./time.js";

export type Runner = (cmd: string[], opts: RunOptions) => Promise<RunResult>;

/** Extra time on top of `--timeout` before we kill Tirion ourselves. */
export const TIMEOUT_GRACE_SEC = 60;
export const PREFLIGHT_TIMEOUT_MS = 60_000;
export const RAW_STDOUT_MAX_BYTES = 4096;
export const STDERR_TAIL_LINES = 40;

export class VortexNotReadyError extends Error {
  constructor(readonly detail: string) {
    super(`Tirion Vortex is not ready (tirion vortex status exited 1)${detail ? `: ${detail}` : ""}`);
    this.name = "VortexNotReadyError";
  }
}

export class TirionDoctorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TirionDoctorError";
  }
}

// ---- preflight ----

const doctorSchema = z.object({
  schema: z.unknown().optional(),
  command: z.unknown().optional(),
  data: z.unknown().optional(),
  error: z.unknown().optional(),
});

export interface PreflightOptions {
  requireVortex?: boolean;
  timeoutMs?: number;
  runner?: Runner;
}

export interface PreflightResult {
  vortexReady: boolean;
  doctor: unknown;
}

function lastLines(text: string, n: number): string {
  const lines = text.trimEnd().split(/\r?\n/);
  return lines.slice(-n).join("\n");
}

function describeError(error: unknown): string {
  if (typeof error === "string") return error;
  if (error !== null && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return JSON.stringify(error);
}

function parseDoctor(res: RunResult): unknown {
  let raw: unknown;
  try {
    raw = JSON.parse(res.stdout);
  } catch {
    throw new TirionDoctorError(
      `tirion doctor --json printed no JSON (exit ${String(res.code)}): ${lastLines(res.stderr, 5)}`,
    );
  }
  const parsed = doctorSchema.safeParse(raw);
  if (!parsed.success) throw new TirionDoctorError("tirion doctor --json printed an unexpected shape");
  if (parsed.data.error !== undefined && parsed.data.error !== null) {
    throw new TirionDoctorError(`tirion doctor reported an error: ${describeError(parsed.data.error)}`);
  }
  return parsed.data.data ?? null;
}

/**
 * Check Tirion before spending a model request. Vortex is optional unless `requireVortex` is true
 * (it isn't on the Free plan); the caller logs `vortex_unavailable` once when `vortexReady` is false.
 */
export async function preflight(cmdPrefix: string[], options: PreflightOptions = {}): Promise<PreflightResult> {
  const runner = options.runner ?? run;
  const timeoutMs = options.timeoutMs ?? PREFLIGHT_TIMEOUT_MS;

  const vortex = await runner([...cmdPrefix, "vortex", "status"], { timeoutMs });
  const vortexReady = vortex.code === 0;
  if (!vortexReady && options.requireVortex === true) {
    throw new VortexNotReadyError(lastLines(vortex.stderr || vortex.stdout, 5));
  }

  return { vortexReady, doctor: await doctor(cmdPrefix, { timeoutMs, runner }) };
}

/** `tirion doctor --json` only (no Vortex call); throws `TirionDoctorError` when it reports a problem. */
export async function doctor(cmdPrefix: string[], options: Omit<PreflightOptions, "requireVortex"> = {}): Promise<unknown> {
  const runner = options.runner ?? run;
  const res = await runner([...cmdPrefix, "doctor", "--json"], { timeoutMs: options.timeoutMs ?? PREFLIGHT_TIMEOUT_MS });
  return parseDoctor(res);
}

// ---- runFix ----

export type TirionStatus = "done" | "failed" | "bad-command" | "unknown-session" | "retryable" | "cancelled" | "timeout" | "quota";

/** Used when Tirion says the quota is exhausted but gives no reset time. */
export const QUOTA_DEFAULT_WAIT_MINUTES = 60;
const QUOTA_TEXT = "quota exhausted";
const RESETS_IN = /resets in (\d{1,4})h (\d{1,2})m/;
const RESETS_AT = /\((\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})\)/;

/**
 * When the Claude plan's quota resets, from Tirion's `quota exhausted; resets in <H>h <M>m (<YYYY-MM-DD HH:MM>)`.
 * The duration counts from `now`; the bracketed machine-local time is used only when the duration is missing.
 * Returns null when the text doesn't report an exhausted quota.
 */
export function quotaResetsAt(text: string, now: Date, tz?: string): string | null {
  if (!text.toLowerCase().includes(QUOTA_TEXT)) return null;
  const inMatch = RESETS_IN.exec(text);
  let at: Date;
  if (inMatch) {
    at = new Date(now.getTime() + (Number(inMatch[1]) * 60 + Number(inMatch[2])) * 60_000);
  } else {
    const m = RESETS_AT.exec(text);
    at = m
      ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]))
      : new Date(now.getTime() + QUOTA_DEFAULT_WAIT_MINUTES * 60_000);
  }
  return nowIso(tz, at);
}

const EXIT_STATUS: ReadonlyMap<number, TirionStatus> = new Map([
  [0, "done"],
  [1, "failed"],
  [2, "bad-command"],
  [3, "unknown-session"],
  [75, "retryable"],
  [130, "cancelled"],
  [143, "timeout"],
]);

export function statusForExit(code: number | null): TirionStatus {
  if (code === null) return "failed";
  return EXIT_STATUS.get(code) ?? "failed";
}

const optNum = z.number().nullish();

const usageTurnSchema = z.object({
  input_tokens: optNum,
  output_tokens: optNum,
  cached_input_tokens: optNum,
  estimated_usd_micros: optNum,
  subscription_covered_usd_micros: optNum,
});

/** Tirion 0.4.0.980 `--format result-json`. Unknown fields are stripped, not rejected. */
const resultSchema = z.object({
  final_text: z.string().nullish(),
  outcome: z.object({ status: z.string().nullish() }).nullish(),
  session_id: z.string().nullish(),
  exit_code: z.number().nullish(),
  exit_classification: z.string().nullish(),
  stop_reason: z.string().nullish(),
  // Report-only, so an unexpected type reads as "not given" instead of failing the whole result.
  effective_model: z.string().nullish().catch(null),
  usage: z.object({ turn: usageTurnSchema.nullish() }).nullish(),
});

export interface TirionUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  estimatedUsdMicros: number | null;
  subscriptionCoveredUsdMicros: number | null;
}

export interface RunFixOptions {
  cmdPrefix: string[];
  briefPath: string;
  cwd: string;
  timeoutSec: number;
  vortexProject: string;
  sessionId?: string;
  onSpawn?: (pid: number) => void;
  /** Called once with Tirion's session id as soon as its stderr log names it (before the run ends). */
  onSession?: (sessionId: string) => void;
  runner?: Runner;
  /** Clock and time zone for a quota's `resetsAt`. */
  now?: () => Date;
  timezone?: string;
}

export interface RunFixResult {
  status: TirionStatus;
  outcomeStatus: string | null;
  finalText: string | null;
  sessionId: string | null;
  /** Estimate only: Tirion runs on the Claude plan. */
  costUsd: number | null;
  usage: TirionUsage | null;
  /** The model that really answered; the service can change it during a run. Null when Tirion doesn't say. */
  effectiveModel?: string | null;
  durationMs: number;
  rawStdout?: string;
  stderrTail: string;
  /** Status `quota`: when the Claude plan's quota resets (ISO 8601). */
  resetsAt?: string;
}

export function buildFixArgs(opts: Pick<RunFixOptions, "briefPath" | "cwd" | "timeoutSec" | "sessionId">): string[] {
  const args = [
    "--prompt",
    `@${opts.briefPath}`,
    "--cd",
    opts.cwd,
    "--access",
    "auto",
    "--prompt-permission-mode",
    "fail-on-ask",
    "--timeout",
    String(opts.timeoutSec),
    "--format",
    "result-json",
  ];
  if (opts.sessionId) args.push("--resume", opts.sessionId);
  return args;
}

export function buildFixEnv(vortexProject: string, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined) env[key] = value;
  }
  env.TIRION_VORTEX_PROJECT = vortexProject;
  return env;
}

export function truncateBytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  // Drop a trailing partial UTF-8 character, if any.
  return buf.subarray(0, maxBytes).toString("utf8").replace(/\uFFFD$/, "");
}

function toUsage(turn: z.infer<typeof usageTurnSchema> | null | undefined): TirionUsage | null {
  if (!turn) return null;
  return {
    inputTokens: turn.input_tokens ?? null,
    outputTokens: turn.output_tokens ?? null,
    cachedInputTokens: turn.cached_input_tokens ?? null,
    estimatedUsdMicros: turn.estimated_usd_micros ?? null,
    subscriptionCoveredUsdMicros: turn.subscription_covered_usd_micros ?? null,
  };
}

type ParsedResult = z.infer<typeof resultSchema>;

function parseResult(stdout: string): ParsedResult | null {
  try {
    const parsed = resultSchema.safeParse(JSON.parse(stdout.trim()));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function resolveStatus(res: RunResult, parsed: ParsedResult | null): TirionStatus {
  if (res.timedOut) return "timeout";
  if (parsed === null) return "failed";
  return statusForExit(res.code);
}

const SESSION_PREFIX = "sess_";
const MIN_SESSION_CHARS = 4;
/** Only the start of stderr is searched: Tirion's log opens with the session id. */
const SESSION_SCAN_BYTES = 16_384;

function isIdChar(ch: string): boolean {
  return (ch >= "0" && ch <= "9") || (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z");
}

/**
 * The first complete `sess_…` id in `text`, or null. An id that runs to the end of `text` may be cut off mid-chunk, so
 * it only counts once a non-id character follows it.
 */
export function findSessionId(text: string): string | null {
  let from = 0;
  for (;;) {
    const at = text.indexOf(SESSION_PREFIX, from);
    if (at === -1) return null;
    let end = at + SESSION_PREFIX.length;
    while (end < text.length && isIdChar(text.charAt(end))) end++;
    const before = at === 0 ? "" : text.charAt(at - 1);
    if (end < text.length && end - at - SESSION_PREFIX.length >= MIN_SESSION_CHARS && !isIdChar(before)) return text.slice(at, end);
    if (end >= text.length) return null;
    from = end;
  }
}

/** A stderr listener that reports the session id once, from the first `SESSION_SCAN_BYTES` of output. */
export function sessionSniffer(onSession: (sessionId: string) => void): (chunk: string) => void {
  let seen = "";
  let done = false;
  return (chunk) => {
    if (done) return;
    seen += chunk;
    const id = findSessionId(seen);
    if (id !== null) {
      done = true;
      onSession(id);
    } else if (seen.length > SESSION_SCAN_BYTES) {
      done = true;
    }
  };
}

/** Run one Tirion fix headlessly and map the result. Never throws for a Tirion failure. */
export async function runFix(opts: RunFixOptions): Promise<RunFixResult> {
  const runner = opts.runner ?? run;
  const res = await runner([...opts.cmdPrefix, ...buildFixArgs(opts)], {
    cwd: opts.cwd,
    env: buildFixEnv(opts.vortexProject),
    timeoutMs: (opts.timeoutSec + TIMEOUT_GRACE_SEC) * 1000,
    onSpawn: opts.onSpawn,
    ...(opts.onSession ? { onStderr: sessionSniffer(opts.onSession) } : {}),
  });

  const parsed = parseResult(res.stdout);
  const usage = toUsage(parsed?.usage?.turn);
  const micros = usage?.estimatedUsdMicros ?? null;

  const result: RunFixResult = {
    status: resolveStatus(res, parsed),
    outcomeStatus: parsed?.outcome?.status ?? null,
    finalText: parsed?.final_text ?? null,
    sessionId: parsed?.session_id ?? null,
    costUsd: micros === null ? null : micros / 1e6,
    usage,
    effectiveModel: parsed?.effective_model ?? null,
    durationMs: res.durationMs,
    stderrTail: lastLines(res.stderr, STDERR_TAIL_LINES),
  };
  if (parsed === null) result.rawStdout = truncateBytes(res.stdout, RAW_STDOUT_MAX_BYTES);
  if (res.code !== 0 && !res.timedOut) {
    const now = (opts.now ?? (() => new Date()))();
    const resetsAt = quotaResetsAt(`${res.stderr}\n${result.finalText ?? ""}`, now, opts.timezone);
    if (resetsAt !== null) {
      result.status = "quota";
      result.resetsAt = resetsAt;
    }
  }
  return result;
}
