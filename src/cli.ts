/** Command line entry point (SPEC 12). `tsx src/cli.ts <command>`. */
import { pathToFileURL } from "node:url";
import { reportMain } from "./agents/reporter.js";
import { MemoryCrew, MemoryItems, scan, type SonarReader } from "./agents/scout.js";
import { crewMain } from "./crew.js";
import { DEFAULT_CONFIG_PATH, loadConfig, type CrewConfig } from "./lib/config.js";
import { Git } from "./lib/git.js";
import { SonarClient } from "./lib/sonar.js";
import { readJson } from "./lib/state.js";
import type { Runner } from "./lib/tirion.js";
import { replayMain } from "./replay.js";
import { requeueMain } from "./requeue.js";
import { siteMain } from "./site.js";
import type { CrewState, ItemKind, WorkItem } from "./lib/types.js";

export const ITEMS_PATH = "state/items.json";
export const CREW_PATH = "state/crew.json";
const TOP = 20;

export interface CliDeps {
  loadConfig: (path: string) => CrewConfig;
  makeSonar: (config: CrewConfig) => SonarReader;
  readItems: () => WorkItem[];
  readCrew: () => CrewState | undefined;
  out: (line: string) => void;
  /** Runs the scout's git and python commands (`exec.run` by default). */
  runner?: Runner;
  /** `crew [--hours N] [--max-items N] [--dry-run] [--new-run]`; returns the exit code. */
  crew: (argv: readonly string[]) => Promise<number>;
  /** `report [run-id]`: (re)write the morning report; returns the exit code. */
  report: (argv: readonly string[]) => Promise<number>;
  /** `replay <run-id>`: write the page that plays the run's log; returns the exit code. */
  replay: (argv: readonly string[]) => Promise<number>;
  /** `site <run-id> --plug <run-id>`: write `index.html`, the front page; returns the exit code. */
  site: (argv: readonly string[]) => Promise<number>;
  /** `requeue <id>...`: another try for SKIPPED or NEEDS_PERSON items; returns the exit code. */
  requeue: (argv: readonly string[]) => Promise<number>;
}

export const defaultDeps: CliDeps = {
  loadConfig,
  makeSonar: (config) => new SonarClient(config.sonar.baseUrl, process.env.SONAR_TOKEN),
  readItems: () => readJson<{ items: WorkItem[] }>(ITEMS_PATH, { items: [] }).items,
  readCrew: () => readJson<CrewState | undefined>(CREW_PATH, undefined),
  out: (line) => console.log(line),
  crew: (argv) => crewMain(argv),
  report: (argv) => reportMain(argv),
  replay: (argv) => replayMain(argv),
  site: (argv) => siteMain(argv),
  requeue: (argv) => requeueMain(argv),
};

function itemLine(item: WorkItem): string {
  return [item.id, item.kind.padEnd(10), (item.rule ?? "-").padEnd(22), item.title].join("  ");
}

export function formatScoutReport(items: readonly WorkItem[]): string[] {
  const queued = items.filter((i) => i.state === "QUEUED").sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  const totals = new Map<ItemKind, number>();
  for (const item of queued) totals.set(item.kind, (totals.get(item.kind) ?? 0) + 1);
  const needsPerson = items.filter((i) => i.state === "NEEDS_PERSON").length;
  return [
    `Top ${Math.min(TOP, queued.length)} of ${queued.length} queued items:`,
    ...queued.slice(0, TOP).map(itemLine),
    "",
    "Totals per kind:",
    ...[...totals.entries()].sort((a, b) => b[1] - a[1]).map(([kind, n]) => `  ${kind.padEnd(10)} ${n}`),
    `  ${"total".padEnd(10)} ${queued.length}`,
    `Needs a person: ${needsPerson}`,
  ];
}

/** Git without `fetch`: it would move the target's refs, and fail when a running crew fetches at the same moment. */
function readOnlyGit(config: CrewConfig, opts: { runner?: Runner }): Pick<Git, "showFile" | "mergeBase"> {
  const git = new Git(config, opts);
  return { showFile: (ref, path) => git.showFile(ref, path), mergeBase: (a, b) => git.mergeBase(a, b) };
}

/** `scout`: read-only scan against the existing state; nothing is saved, here or in the target folder. */
export async function scoutCommand(deps: CliDeps, configPath = DEFAULT_CONFIG_PATH): Promise<void> {
  const config = deps.loadConfig(configPath);
  const items = new MemoryItems(deps.readItems());
  const crew = new MemoryCrew(deps.readCrew() ?? { runId: "scout", startedAt: "", restarts: 0, budgetSpentUsd: 0, consecutiveFailures: 0, nextItemNumber: 1 });
  const runner = deps.runner ? { runner: deps.runner } : {};
  const { added } = await scan({ config, sonar: deps.makeSonar(config), items, crew, git: readOnlyGit(config, runner), ...runner });
  deps.out(`Scan added ${added.length} new items (read-only: nothing saved).`);
  for (const line of formatScoutReport(items.list())) deps.out(line);
}

export async function main(argv: readonly string[], deps: CliDeps = defaultDeps): Promise<number> {
  const [command] = argv;
  if (command === "scout") {
    await scoutCommand(deps);
    return 0;
  }
  if (command === "crew") return deps.crew(argv.slice(1));
  if (command === "report") return deps.report(argv.slice(1));
  if (command === "replay") return deps.replay(argv.slice(1));
  if (command === "site") return deps.site(argv.slice(1));
  if (command === "requeue") return deps.requeue(argv.slice(1));
  deps.out(
    `usage: tsx src/cli.ts scout | crew [--hours N] [--max-items N] [--dry-run] [--new-run] | report [run-id] | replay <run-id> | site <run-id> --plug <run-id> | requeue <id>...   (unknown command: ${command ?? "none"})`,
  );
  return 2;
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    },
  );
}
