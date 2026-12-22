/**
 * Preflight (SPEC 7 step 5, SPEC 10): checks that must pass before a run starts any work. Pure checks behind small
 * ports, so tests pass fakes; the crew wires in the real `gh`, git, SonarQube and Scout. Every command goes through
 * the injected runner (`exec.ts` in production).
 */
import type { CrewConfig } from "./config.js";
import type { Git } from "./git.js";
import { probePublicApi, type PublicApiDeps } from "./publicapi.js";
import { doctor, type Runner } from "./tirion.js";

export const PREFLIGHT_CMD_TIMEOUT_MS = 60_000;
const TAIL_CHARS = 300;

/** Env names that hold each model provider's key (Omega's own lookup); other providers use `<PROVIDER>_API_KEY`. */
export const PROVIDER_KEYS: Readonly<Record<string, readonly string[]>> = {
  google: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
  openai: ["OPENAI_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
};

export class PreflightError extends Error {
  constructor(
    readonly check: string,
    reason: string,
  ) {
    super(`${check}: ${reason}`);
    this.name = "PreflightError";
  }
}

export type PreflightGit = Pick<Git, "fetch" | "isDirty" | "currentBranch" | "checkout" | "pullFastForward" | "headSha">;

export interface PreflightSonar {
  validateToken?(): Promise<boolean>;
  qualityGate(opts: { projectKey: string }): Promise<unknown>;
}

export interface PreflightPorts {
  config: Pick<CrewConfig, "models" | "minQueueToStart" | "tirion" | "sonar"> & PublicApiDeps["config"];
  env: NodeJS.ProcessEnv;
  runner: Runner;
  sonar: PreflightSonar;
  git: PreflightGit;
  /** Run the Scout's scan and return how many items are waiting (unfinished, not merged). */
  scanQueue: () => Promise<number>;
  /** A note for the log (e.g. "switched the target to main"). */
  note?: (msg: string) => void;
}

export interface PreflightResult {
  /** The checks that ran, in order. */
  checks: string[];
  queued?: number;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function tail(text: string): string {
  return text.trim().slice(-TAIL_CHARS);
}

/** `gh auth status` exits 0. */
export async function checkGhAuth(runner: Runner): Promise<void> {
  const res = await runner(["gh", "auth", "status"], { timeoutMs: PREFLIGHT_CMD_TIMEOUT_MS });
  if (res.code === 0 && !res.timedOut) return;
  const why = res.timedOut ? "timed out" : `exit ${String(res.code)}`;
  throw new PreflightError("gh auth status", `${why}. ${tail(res.stderr || res.stdout)} Run \`gh auth login\`.`.trim());
}

/** `SONAR_TOKEN` is set and SonarQube accepts it (or, for a client without `validateToken`, answers a call). */
export async function checkSonar(sonar: PreflightSonar, env: NodeJS.ProcessEnv, projectKey: string): Promise<void> {
  if (!env.SONAR_TOKEN) throw new PreflightError("SonarQube", "SONAR_TOKEN is not set");
  let valid: boolean;
  try {
    if (sonar.validateToken) {
      valid = await sonar.validateToken();
    } else {
      await sonar.qualityGate({ projectKey });
      valid = true;
    }
  } catch (err) {
    throw new PreflightError("SonarQube", `the call with SONAR_TOKEN failed: ${errorText(err)}`);
  }
  if (!valid) throw new PreflightError("SonarQube", "SonarQube rejected SONAR_TOKEN");
}

/** The provider part of a model id such as `google:gemini-3.5-flash` (lower case). */
export function providerOf(model: string): string {
  const colon = model.indexOf(":");
  const slash = model.indexOf("/");
  const cut = colon === -1 ? slash : colon;
  return (cut === -1 ? model : model.slice(0, cut)).toLowerCase();
}

/** The env names that can hold `provider`'s key. */
export function providerKeyNames(provider: string): readonly string[] {
  return PROVIDER_KEYS[provider] ?? [`${provider.toUpperCase().replaceAll("-", "_")}_API_KEY`];
}

/** Every provider in `config.models` has a non-empty key in the environment. */
export function checkProviderKeys(models: CrewConfig["models"], env: NodeJS.ProcessEnv): void {
  const providers = [...new Set(Object.values(models).map(providerOf))];
  for (const provider of providers) {
    const names = providerKeyNames(provider);
    if (names.some((n) => (env[n] ?? "").trim() !== "")) continue;
    throw new PreflightError("model provider key", `no key for ${provider}: set ${names.join(" or ")}`);
  }
}

/** The public API check runs. Without it every fix would fail its rule check, whatever the fix did. */
export async function checkPublicApi(deps: PublicApiDeps): Promise<void> {
  const problem = await probePublicApi(deps);
  if (problem === null) return;
  throw new PreflightError("public API check", `${problem}. Check \`pythonCmd\` (${deps.config.pythonCmd.join(" ")}) in the config`);
}

/** `tirion doctor --json` reports no problem. Vortex is never checked (`tirion vortex status` isn't run). */
export async function checkTirion(cmdPrefix: string[], runner: Runner): Promise<void> {
  try {
    await doctor(cmdPrefix, { runner });
  } catch (err) {
    throw new PreflightError("Tirion", errorText(err));
  }
}

/**
 * The target is on a clean `main` equal to `origin/main`. A clean tree on another branch switches to `main` first;
 * `main` is fast-forwarded. Fails when the tree is dirty, `main` has diverged, or `main` is ahead of `origin/main`.
 */
export async function checkTarget(git: PreflightGit, note: (msg: string) => void = () => undefined): Promise<void> {
  await git.fetch();
  if (await git.isDirty()) throw new PreflightError("target", "the target tree has uncommitted changes");
  const branch = await git.currentBranch();
  if (branch !== "main") {
    await git.checkout("main");
    note(`The target was on ${branch}; switched to main.`);
  }
  try {
    await git.pullFastForward("main");
  } catch (err) {
    throw new PreflightError("target", `main can't fast-forward to origin/main (diverged?): ${errorText(err)}`);
  }
  const [local, remote] = [await git.headSha("main"), await git.headSha("origin/main")];
  if (local !== remote) throw new PreflightError("target", `main (${local.slice(0, 12)}) differs from origin/main (${remote.slice(0, 12)})`);
}

/** After a scan, at least `minQueueToStart` items wait. Returns the count. */
export async function checkQueue(scanQueue: () => Promise<number>, min: number): Promise<number> {
  let queued: number;
  try {
    queued = await scanQueue();
  } catch (err) {
    throw new PreflightError("queue", `the scan failed: ${errorText(err)}`);
  }
  if (queued < min) throw new PreflightError("queue", `${queued} items queued after the scan, fewer than minQueueToStart ${min}`);
  return queued;
}

/**
 * Run the checks in order and stop at the first failure (a `PreflightError`). A resume runs only gh, SonarQube, the
 * key and the public API check: its target is expected to be dirty or on a work branch, and the reconciler cleans it up.
 */
export async function runPreflightChecks(p: PreflightPorts, resume: boolean): Promise<PreflightResult> {
  const checks: string[] = [];
  const step = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
    checks.push(name);
    await fn();
  };
  await step("gh", () => checkGhAuth(p.runner));
  await step("sonar", () => checkSonar(p.sonar, p.env, p.config.sonar.targetProjectKey));
  await step("provider_key", () => checkProviderKeys(p.config.models, p.env));
  await step("public_api", () => checkPublicApi({ config: p.config, runner: p.runner }));
  if (resume) return { checks };
  await step("tirion", () => checkTirion(p.config.tirion.command, p.runner));
  await step("target", () => checkTarget(p.git, p.note));
  let queued = 0;
  await step("queue", async () => {
    queued = await checkQueue(p.scanQueue, p.config.minQueueToStart);
  });
  return { checks, queued };
}
