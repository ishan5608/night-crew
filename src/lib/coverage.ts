/**
 * Coverage items (SPEC 5.3.1): measure per-file coverage of the target on `origin/main` (the baseline) and on an
 * item's branch, and decide whether Tirion's new tests earn the item a pass. Coverage data and JSON reports go to
 * Night Crew's `state/cov/` only; nothing is written in the target repo.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { CrewConfig } from "./config.js";
import { run, type RunResult } from "./exec.js";
import { Git } from "./git.js";
import { trimTrailingSlashes } from "./sonar.js";
import { readJson, writeJsonAtomic } from "./state.js";
import { nowIso } from "./time.js";
import type { Runner } from "./tirion.js";
import type { WorkItem } from "./types.js";

export const MAIN_REF = "origin/main";
export const COVERAGE_JSON_TIMEOUT_MS = 120_000;
const TAIL_CHARS = 600;

/** Per-file `percent_covered`, keyed by the path coverage.py reports (`boltons/x.py`, thanks to `relative_files`). */
export type FileCoverage = Record<string, number>;

export class CoverageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CoverageError";
  }
}

const coverageJsonSchema = z.object({
  files: z.record(z.string(), z.object({ summary: z.object({ percent_covered: z.number() }) })),
});

const baselineCacheSchema = z.object({
  runId: z.string().optional(),
  mainSha: z.string(),
  measuredAt: z.string(),
  files: z.record(z.string(), z.number()),
});

export type BaselineCache = z.infer<typeof baselineCacheSchema>;

export type CoverageCheck =
  | { ok: true; file: string; before: number; after: number; gain: number }
  | { ok: false; file: string; reason: string; before?: number; after?: number; gain?: number };

// ---- pure helpers ----

/** Parse a `coverage json` report into per-file percentages (backslashes become slashes). */
export function parseCoverageJson(text: string): FileCoverage {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new CoverageError(`coverage JSON is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const parsed = coverageJsonSchema.safeParse(raw);
  if (!parsed.success) throw new CoverageError("coverage JSON has no files[...].summary.percent_covered");
  const out: FileCoverage = {};
  for (const [file, data] of Object.entries(parsed.data.files)) {
    out[file.split("\\").join("/")] = data.summary.percent_covered;
  }
  return out;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** True when `file` is inside `dir` (a path relative to the target root). */
export function isUnder(file: string, dir: string): boolean {
  const prefix = `${trimTrailingSlashes(dir)}/`;
  return file.startsWith(prefix);
}

export interface TestBlock {
  file: string;
  name: string;
  /** Added lines of the function after its `def` line, trimmed. */
  added: string[];
}

interface BlockParser {
  file: string;
  open: (TestBlock & { indent: number }) | undefined;
  blocks: TestBlock[];
}

function isTestDef(code: string): boolean {
  return code.startsWith("def test_") || code.startsWith("async def test_");
}

function testName(code: string): string {
  const afterDef = code.slice(code.indexOf("def ") + 4);
  const paren = afterDef.indexOf("(");
  return paren === -1 ? afterDef.trim() : afterDef.slice(0, paren).trim();
}

function closeBlock(p: BlockParser): void {
  if (p.open) p.blocks.push({ file: p.open.file, name: p.open.name, added: p.open.added });
  p.open = undefined;
}

/** One context or added line of a hunk; removed lines never reach here. */
function feedCode(p: BlockParser, code: string, added: boolean): void {
  const trimmed = code.trimStart();
  if (trimmed === "") return;
  const indent = code.length - trimmed.length;
  if (p.open && indent <= p.open.indent) closeBlock(p);
  if (added && isTestDef(trimmed)) {
    p.open = { file: p.file, name: testName(trimmed), added: [], indent };
  } else if (added && p.open) {
    p.open.added.push(trimmed);
  }
}

/**
 * Test functions whose `def test_` line was added in a unified diff (new or rewritten tests), with their added
 * body lines. A block ends at the next line indented no deeper than its `def`, or at a hunk or file boundary.
 */
export function addedTestBlocks(diff: string): TestBlock[] {
  const p: BlockParser = { file: "", open: undefined, blocks: [] };
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      closeBlock(p);
      p.file = line.startsWith("+++ b/") ? line.slice(6) : line.slice(4);
    } else if (line.startsWith("@@") || line.startsWith("diff ")) {
      closeBlock(p);
    } else if (line.startsWith("+") || line.startsWith(" ")) {
      feedCode(p, line.slice(1), line.startsWith("+"));
    }
  }
  closeBlock(p);
  return p.blocks;
}

export function hasAssertion(lines: readonly string[]): boolean {
  return lines.some((l) => l.includes("assert") || l.includes("pytest.raises"));
}

/** `file::test_name` for each new or changed test function whose added lines hold no `assert` or `pytest.raises`. */
export function testsWithoutAssert(diff: string): string[] {
  return addedTestBlocks(diff)
    .filter((b) => !hasAssertion(b.added))
    .map((b) => `${b.file}::${b.name}`);
}

function tail(text: string): string {
  const t = text.trim();
  return t.length > TAIL_CHARS ? `…${t.slice(-TAIL_CHARS)}` : t;
}

function envWith(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...extra };
}

function passed(res: RunResult): boolean {
  return res.code === 0 && !res.timedOut;
}

// ---- checker ----

export type CoverageGit = Pick<
  Git,
  "currentBranch" | "headSha" | "checkout" | "checkoutDetached" | "isDirty" | "mergeBase" | "diff" | "diffStat"
>;

export interface CoverageOptions {
  config: CrewConfig;
  /** Night Crew's `state/` folder; coverage files go to `<stateDir>/cov/`. */
  stateDir: string;
  runner?: Runner;
  git?: CoverageGit;
  /** The current run id; the baseline is measured once per run (and again whenever `origin/main` moves). */
  runId?: () => string | undefined;
}

type SavedRef = { branch: string } | { sha: string };

export class CoverageChecker {
  readonly covDir: string;
  private readonly config: CrewConfig;
  private readonly runner: Runner;
  private readonly git: CoverageGit;
  private readonly runId: () => string | undefined;
  private memory: BaselineCache | undefined;

  constructor(opts: CoverageOptions) {
    this.config = opts.config;
    this.covDir = join(resolve(opts.stateDir), "cov");
    this.runner = opts.runner ?? run;
    this.git = opts.git ?? new Git(opts.config, { runner: this.runner });
    this.runId = opts.runId ?? (() => undefined);
  }

  get baselineJsonPath(): string {
    return join(this.covDir, "baseline.json");
  }

  get baselineCachePath(): string {
    return join(this.covDir, "baseline.cache.json");
  }

  /** The cached baseline, from memory or `state/cov/baseline.cache.json`, without measuring anything. */
  cached(): BaselineCache | undefined {
    if (this.memory) return this.memory;
    const parsed = baselineCacheSchema.safeParse(readJson<unknown>(this.baselineCachePath, null));
    this.memory = parsed.success ? parsed.data : undefined;
    return this.memory;
  }

  /**
   * Per-file coverage of `origin/main`. Reuses the cache when it was measured in this run at the same
   * `origin/main` commit (so a merge triggers a refresh); otherwise measures on a clean detached checkout of
   * `origin/main` and returns to the branch that was checked out before. Call it only between items.
   */
  async baseline(onSpawn?: (pid: number) => void): Promise<{ cache: BaselineCache; measured: boolean }> {
    const mainSha = await this.git.headSha(MAIN_REF);
    const runId = this.runId();
    const cached = this.cached();
    if (cached?.mainSha === mainSha && cached.runId === runId) return { cache: cached, measured: false };
    if (await this.git.isDirty()) {
      throw new CoverageError("the target tree has uncommitted changes; the coverage baseline needs a clean tree");
    }
    const back = await this.savedRef();
    await this.git.checkoutDetached(MAIN_REF);
    let files: FileCoverage;
    try {
      files = (await this.measure("baseline", this.baselineJsonPath, onSpawn)).files;
    } finally {
      await this.restore(back);
    }
    const cache: BaselineCache = { mainSha, measuredAt: nowIso(this.config.timezone), files, ...(runId ? { runId } : {}) };
    writeJsonAtomic(this.baselineCachePath, cache);
    this.memory = cache;
    return { cache, measured: true };
  }

  /**
   * Check a coverage item on its (checked-out, committed) branch. Passes only if every changed file is under
   * `testDir`, every new or changed test function asserts something, all tests pass, and the item's file coverage
   * rose by at least `coverage.minGainPoints` over the baseline.
   */
  async checkCoverageItem(
    item: WorkItem,
    branchResultPath: string = join(this.covDir, `${item.id}.json`),
    onSpawn?: (pid: number) => void,
  ): Promise<CoverageCheck> {
    const file = item.file;
    const cache = this.cached();
    if (!cache) return { ok: false, file, reason: `no coverage baseline for ${MAIN_REF} yet` };
    const before = round2(cache.files[file] ?? 0);
    const problem = await this.diffProblem();
    if (problem !== null) return { ok: false, file, reason: problem, before };
    let measured: { tests: RunResult; files: FileCoverage };
    try {
      measured = await this.measure(item.id, resolve(branchResultPath), onSpawn);
    } catch (err) {
      return { ok: false, file, reason: err instanceof Error ? err.message : String(err), before };
    }
    if (!passed(measured.tests)) return { ok: false, file, reason: this.testFailure(measured.tests), before };
    const after = round2(measured.files[file] ?? 0);
    const gain = round2(after - before);
    const min = this.config.coverage.minGainPoints;
    if (gain < min) {
      const reason = `coverage of ${file} went from ${before}% to ${after}% (${gain} points), less than the required gain of ${min} points`;
      return { ok: false, file, reason, before, after, gain };
    }
    return { ok: true, file, before, after, gain };
  }

  // ---- internals ----

  /** Static checks on the branch's changes since it left `origin/main`; null when they pass. */
  private async diffProblem(): Promise<string | null> {
    const base = await this.git.mergeBase(MAIN_REF, "HEAD");
    const changed = (await this.git.diffStat(base, "HEAD")).files;
    const testDir = this.config.testDir;
    const outside = changed.filter((f) => !isUnder(f, testDir));
    if (outside.length > 0) return `changed files outside ${trimTrailingSlashes(testDir)}/: ${outside.join(", ")}`;
    const bare = testsWithoutAssert(await this.git.diff(base, "HEAD"));
    if (bare.length > 0) return `test functions without assert or pytest.raises: ${bare.join(", ")}`;
    return null;
  }

  private testFailure(res: RunResult): string {
    const why = res.timedOut ? `timed out after ${this.config.testTimeoutSec} s` : `exit ${String(res.code)}`;
    return `tests failed (${why}): ${tail(res.stdout || res.stderr)}`;
  }

  /** `coverage run -m pytest` then `coverage json -o <outPath>`, with the data file in `state/cov/`. */
  private async measure(
    label: string,
    outPath: string,
    onSpawn?: (pid: number) => void,
  ): Promise<{ tests: RunResult; files: FileCoverage }> {
    mkdirSync(this.covDir, { recursive: true });
    const python = this.config.pythonCmd;
    const env = envWith({ COVERAGE_FILE: join(this.covDir, `.coverage.${label}`) });
    const cwd = this.config.targetDir;
    const tests = await this.runner([...python, "-m", "coverage", "run", "-m", "pytest", "-q", "-p", "no:cacheprovider"], {
      cwd,
      env,
      timeoutMs: this.config.testTimeoutSec * 1000,
      ...(onSpawn ? { onSpawn } : {}),
    });
    const json = await this.runner([...python, "-m", "coverage", "json", "-o", outPath], {
      cwd,
      env,
      timeoutMs: COVERAGE_JSON_TIMEOUT_MS,
    });
    if (!passed(json)) {
      throw new CoverageError(`coverage json failed (exit ${String(json.code)}): ${tail(json.stderr || json.stdout)}`);
    }
    return { tests, files: parseCoverageJson(readFileSync(outPath, "utf8")) };
  }

  private async savedRef(): Promise<SavedRef> {
    const branch = await this.git.currentBranch();
    return branch === "HEAD" ? { sha: await this.git.headSha() } : { branch };
  }

  private async restore(ref: SavedRef): Promise<void> {
    if ("branch" in ref) await this.git.checkout(ref.branch);
    else await this.git.checkoutDetached(ref.sha);
  }
}
