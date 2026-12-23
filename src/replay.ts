/** `npm run replay -- <run-id>`: write `runs/<run-id>/REPLAY.html` from the run's log, which it only reads. */
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildFacts, notesIn, RUN_ID, writeRunReplay } from "./agents/reporter.js";
import { DEFAULT_CONFIG_PATH, loadConfig, type CrewConfig } from "./lib/config.js";
import { maskItems } from "./lib/mask.js";
import { linksOf } from "./lib/replay.js";
import { readJson } from "./lib/state.js";
import type { WorkItem } from "./lib/types.js";

export interface ReplayCliDeps {
  root?: string;
  loadConfig?: (path: string) => Pick<CrewConfig, "timezone"> & Partial<Pick<CrewConfig, "reportBaseUrl" | "siteLinks">>;
  out?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
}

/** Returns the exit code: 0 written, 2 no such run. */
export async function replayMain(argv: readonly string[], deps: ReplayCliDeps = {}): Promise<number> {
  const root = resolve(deps.root ?? process.cwd());
  const out = deps.out ?? ((l: string) => console.log(l));
  const [runId] = argv;
  if (runId === undefined) {
    out("usage: npm run replay -- <run-id>, for example 2026-12-21-2201");
    return 2;
  }
  const runDir = join(root, "runs", runId);
  if (!RUN_ID.test(runId) || !existsSync(join(runDir, "run.log.jsonl"))) {
    out(`No run log for ${runId} in runs/.`);
    return 2;
  }
  const { timezone, reportBaseUrl, siteLinks } = (deps.loadConfig ?? loadConfig)(resolve(root, DEFAULT_CONFIG_PATH));
  const stateDir = join(root, "state");
  const env = deps.env ?? process.env;
  const items = maskItems(readJson<{ items: WorkItem[] }>(join(stateDir, "items.json"), { items: [] }).items, env);
  const facts = buildFacts(runDir, items, { timezone, notesOf: (id) => notesIn(stateDir, id, env) });
  const path = writeRunReplay(runDir, facts, { items, timezone, env, ...linksOf({ reportBaseUrl, siteLinks }) });
  out(`Wrote ${path} (${Math.round(statSync(path).size / 1024)} KB).`);
  return 0;
}
