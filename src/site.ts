/**
 * `npm run site -- <run-id> --plug <run-id>`: write `index.html`, the front page, from `runs/<run-id>` (its replay) and
 * the plug run's log, with the video and code links from the config. Reads only those, never `state/`.
 */
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { RUN_ID } from "./agents/reporter.js";
import { DEFAULT_CONFIG_PATH, loadConfig, type CrewConfig } from "./lib/config.js";
import { readNight, SHELL_HTML, shellHtml, type SiteLinks } from "./lib/shell.js";
import { writeTextAtomic } from "./lib/state.js";

export interface SiteCliDeps {
  root?: string;
  out?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  loadConfig?: (path: string) => Partial<Pick<CrewConfig, "siteLinks">>;
}

/** The video and the code from `siteLinks` in the config, as for the replay and the report; none without a config file. */
function siteLinksOf(root: string, deps: SiteCliDeps): SiteLinks {
  const path = resolve(root, DEFAULT_CONFIG_PATH);
  if (deps.loadConfig === undefined && !existsSync(path)) return {};
  return (deps.loadConfig ?? loadConfig)(path).siteLinks ?? {};
}

const USAGE = "usage: npm run site -- <run-id> --plug <run-id>, for example 2026-12-21-2201 --plug 2026-12-23-0032";

/** The two run ids, or undefined when the arguments aren't `<id> --plug <id>`. */
export function siteArgs(argv: readonly string[]): { runId: string; plugId: string } | undefined {
  const at = argv.indexOf("--plug");
  const plugId = at === -1 ? undefined : argv[at + 1];
  const rest = argv.filter((_, i) => i !== at && i !== at + 1);
  const [runId] = rest;
  if (runId === undefined || plugId === undefined || rest.length !== 1) return undefined;
  return { runId, plugId };
}

/** Returns the exit code: 0 written, 2 wrong arguments or a missing run, replay or restart. */
export async function siteMain(argv: readonly string[], deps: SiteCliDeps = {}): Promise<number> {
  const root = resolve(deps.root ?? process.cwd());
  const out = deps.out ?? ((l: string) => console.log(l));
  const args = siteArgs(argv);
  if (args === undefined) {
    out(USAGE);
    return 2;
  }
  const bad = [args.runId, args.plugId].find((id) => !RUN_ID.test(id));
  if (bad !== undefined) {
    out(`${bad} is not a run id like 2026-12-21-2201.`);
    return 2;
  }
  try {
    const night = readNight(join(root, "runs", args.runId), join(root, "runs", args.plugId), deps.env ?? process.env, siteLinksOf(root, deps));
    const path = join(root, SHELL_HTML);
    writeTextAtomic(path, shellHtml(night));
    out(`Wrote ${path} (${Math.round(statSync(path).size / 1024)} KB).`);
    return 0;
  } catch (err) {
    out(`Could not write the site: ${err instanceof Error ? err.message : String(err)}.`);
    return 2;
  }
}
