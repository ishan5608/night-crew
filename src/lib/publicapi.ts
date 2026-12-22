/**
 * Deterministic guard for the target's public Python API (SPEC 10). `scripts/public_api.py` does the parsing; this
 * module runs it through `exec.ts` and turns its answer into rule-check problems. Any failure is a problem too.
 */
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { CrewConfig } from "./config.js";
import { runChecked } from "./git.js";
import { trimTrailingSlashes } from "./sonar.js";
import type { Runner } from "./tirion.js";

export const PUBLIC_API_SCRIPT = fileURLToPath(new URL("../../scripts/public_api.py", import.meta.url));
export const PUBLIC_API_TIMEOUT_MS = 60_000;
/** Changes listed one by one; a deleted module could have hundreds. */
export const MAX_API_CHANGES = 10;
const ERROR_CHARS = 300;

export interface PublicApiDeps {
  config: Pick<CrewConfig, "pythonCmd" | "targetDir" | "testDir">;
  runner: Runner;
}

/** Reads one version of a file; null when that version doesn't have it. */
export type SourceReader = (path: string) => Promise<string | null>;

const compareSchema = z.object({ changes: z.array(z.object({ path: z.string(), change: z.string() })) });
const ownerSchema = z.object({ owners: z.array(z.object({ line: z.number().int(), function: z.string().nullable() })) });

/** Run the script, and once more when that fails: a slow or busy machine must not cost an item an attempt. */
async function runScript<T>(deps: PublicApiDeps, request: object, schema: z.ZodType<T>): Promise<T> {
  try {
    return await runScriptOnce(deps, request, schema);
  } catch {
    return runScriptOnce(deps, request, schema);
  }
}

async function runScriptOnce<T>(deps: PublicApiDeps, request: object, schema: z.ZodType<T>): Promise<T> {
  const input = JSON.stringify(request);
  const runner: Runner = (cmd, opts) => deps.runner(cmd, { ...opts, input });
  const cmd = [...deps.config.pythonCmd, "-I", PUBLIC_API_SCRIPT];
  const stdout = await runChecked(runner, cmd, { cwd: deps.config.targetDir, timeoutMs: PUBLIC_API_TIMEOUT_MS });
  return schema.parse(JSON.parse(stdout));
}

/** The changed files the check covers: `.py` files outside `testDir`. */
export function apiFiles(changed: readonly string[], testDir: string): string[] {
  const prefix = `${trimTrailingSlashes(testDir)}/`;
  return changed.filter((f) => f.endsWith(".py") && !f.startsWith(prefix));
}

/** One problem per public API change between two versions of the changed files; one problem when it can't tell. */
export async function publicApiProblems(
  deps: PublicApiDeps,
  changed: readonly string[],
  before: SourceReader,
  after: SourceReader,
): Promise<string[]> {
  const paths = apiFiles(changed, deps.config.testDir);
  if (paths.length === 0) return [];
  try {
    const files = await Promise.all(paths.map(async (path) => ({ path, before: await before(path), after: await after(path) })));
    const { changes } = await runScript(deps, { job: "compare", files }, compareSchema);
    const problems = changes.slice(0, MAX_API_CHANGES).map((c) => `public API changed: ${c.path} ${c.change}`);
    if (changes.length > MAX_API_CHANGES) problems.push(`public API changed: ${changes.length - MAX_API_CHANGES} more changes`);
    return problems;
  } catch (err) {
    return [`could not check the public API: ${(err instanceof Error ? err.message : String(err)).slice(0, ERROR_CHARS)}`];
  }
}

/** Run the check on a one-line source (preflight): the problem when it doesn't work, else null. */
export async function probePublicApi(deps: PublicApiDeps): Promise<string | null> {
  const source = (): Promise<string> => Promise.resolve("def probe(a): pass\n");
  const problems = await publicApiProblems(deps, ["probe.py"], source, source);
  return problems[0] ?? null;
}

/** Line → public function, for the `lines` that are in a public function's signature. Throws when it can't tell. */
export async function signatureOwners(deps: PublicApiDeps, source: string, lines: readonly number[]): Promise<Map<number, string>> {
  const { owners } = await runScript(deps, { job: "owner", source, lines }, ownerSchema);
  const out = new Map<number, string>();
  for (const o of owners) if (o.function !== null) out.set(o.line, o.function);
  return out;
}
