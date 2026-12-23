import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import dotenv from "dotenv";
import { z } from "zod";

export const DEFAULT_CONFIG_PATH = "config/crew.config.json";

const nonEmpty = z.string().min(1);
const command = z.array(nonEmpty).min(1);
const posInt = z.number().int().positive();
const nonNegInt = z.number().int().nonnegative();
const repoName = z.string().regex(/^[\w.-]+\/[\w.-]+$/, "expected owner/name");

export const configSchema = z
  .object({
    timezone: nonEmpty,
    targetRepo: repoName,
    upstreamRepo: repoName,
    targetDir: nonEmpty,
    testDir: nonEmpty,
    branchPrefix: nonEmpty,
    pythonCmd: command,
    testCmd: command,
    testTimeoutSec: posInt,
    sonar: z
      .object({
        baseUrl: z.url(),
        organization: nonEmpty,
        targetProjectKey: nonEmpty,
      })
      .strict(),
    tirion: z.object({ command, timeoutSec: posInt }).strict(),
    models: z.object({ planner: nonEmpty, verifier: nonEmpty, reporter: nonEmpty }).strict(),
    maxHours: z.number().positive(),
    maxAttemptsPerItem: posInt,
    gateWaitMinutes: posInt,
    maxChangedLines: posInt,
    budgetUsd: z.number().nonnegative(),
    budgetStopFraction: z.number().gt(0).max(1),
    /** Planner + Verifier (+ Reporter) model calls per run; at the cap they fall back to templates. */
    maxModelCallsPerRun: posInt.default(300),
    /** Reporter model calls per run (Gemini Flash allows 20 a day). */
    maxReporterCalls: nonNegInt.default(5),
    pauseAfterFailures: posInt,
    pauseMinutes: nonNegInt,
    stopAfterFailures: posInt,
    scoutIntervalMinutes: posInt,
    minMinutesPerItem: z.number().nonnegative(),
    minQueueToStart: nonNegInt,
    maxGapMinutes: posInt,
    requireVortex: z.boolean().default(false),
    skipRules: z.array(nonEmpty),
    needsPersonRules: z.array(nonEmpty).default([]),
    skipPaths: z.array(nonEmpty),
    flakyTests: z.array(nonEmpty),
    briefConstraints: z.array(nonEmpty).default([]),
    coverage: z
      .object({
        fileThreshold: z.number().min(0).max(100),
        minUncoveredLines: nonNegInt,
        minGainPoints: z.number().nonnegative(),
        maxQueued: nonNegInt,
      })
      .strict(),
    report: z.object({ postIssue: z.boolean() }).strict(),
    /** Where `runs/` is served as web pages; the Markdown report then links to its run's pages there. */
    reportBaseUrl: z.union([z.literal(""), z.url()]).default(""),
    /** Addresses for the status bar of the replay and the report: the demo video and the crew's code. */
    siteLinks: z
      .object({ video: z.union([z.literal(""), z.url()]).default(""), code: z.union([z.literal(""), z.url()]).default("") })
      .strict()
      .default({ video: "", code: "" }),
  })
  .strict();

export type CrewConfig = z.infer<typeof configSchema>;

export class ConfigError extends Error {
  constructor(
    message: string,
    readonly fields: string[],
  ) {
    super(message);
    this.name = "ConfigError";
  }
}

interface IssueLike {
  path: ReadonlyArray<PropertyKey>;
  message: string;
}

function formatIssues(file: string, issues: ReadonlyArray<IssueLike>): ConfigError {
  const fields = issues.map((issue) => (issue.path.length > 0 ? issue.path.map(String).join(".") : "(root)"));
  const lines = issues.map((issue, i) => `  - ${fields[i]}: ${issue.message}`);
  return new ConfigError(`Invalid config in ${file}:\n${lines.join("\n")}`, fields);
}

/** Validate an already-parsed config object; throws one ConfigError listing every bad field. */
export function parseConfig(raw: unknown, source = "config"): CrewConfig {
  const result = configSchema.safeParse(raw);
  if (!result.success) throw formatIssues(source, result.error.issues);
  return result.data;
}

/** Load `.env`, then read and validate the config file. */
export function loadConfig(path: string = DEFAULT_CONFIG_PATH): CrewConfig {
  dotenv.config({ quiet: true });
  const file = resolve(path);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new ConfigError(`Cannot read config ${file}: ${reason}`, []);
  }
  return parseConfig(raw, file);
}
