/**
 * `npm run requeue -- <id>...`: a person read the report and wants another try. Each SKIPPED or NEEDS_PERSON item gets a
 * new QUEUED item with the same findings and `retryOf`, because its old branch and PR are closed. All ids or none.
 */
import { resolve } from "node:path";
import {
  addItems,
  analysedAt,
  coverageDraft,
  isLowCoverage,
  mergesOf,
  refreshedItem,
  refreshItem,
  refreshOf,
  type Draft,
  type ItemRefresh,
} from "./agents/scout.js";
import { crewPaths, isUnfinished } from "./crew.js";
import { DEFAULT_CONFIG_PATH, loadConfig, type CrewConfig } from "./lib/config.js";
import { acquireLock, AlreadyRunningError, releaseLock } from "./lib/lock.js";
import { SonarClient } from "./lib/sonar.js";
import { CrewStateStore, ItemStore, writeJsonAtomic } from "./lib/state.js";
import { nowIso } from "./lib/time.js";
import type { ItemState, WorkItem } from "./lib/types.js";

export type RequeueSonar = Pick<SonarClient, "refreshIssue" | "searchHotspots" | "fileCoverage" | "lastAnalysis">;

export interface RequeueDeps {
  config: CrewConfig;
  /** Night Crew's repo root. */
  root: string;
  sonar: RequeueSonar;
  out?: (line: string) => void;
  now?: () => Date;
}

const REQUEUEABLE: readonly ItemState[] = ["SKIPPED", "NEEDS_PERSON"];

// ---- refusals ----

/** The first item of a chain of retries; every item of the chain has the same findings. */
function rootOf(item: WorkItem, byId: ReadonlyMap<string, WorkItem>): string {
  let at = item;
  for (;;) {
    const older = at.retryOf === undefined ? undefined : byId.get(at.retryOf);
    if (older === undefined) return at.id;
    at = older;
  }
}

/** Why each id can't be requeued; ids that can are not in the map. */
export function refusals(ids: readonly string[], items: readonly WorkItem[]): Map<string, string> {
  const byId = new Map(items.map((i) => [i.id, i]));
  const retries = items.filter((i) => i.retryOf !== undefined && isUnfinished(i));
  const unfinished = new Map(retries.map((i) => [rootOf(i, byId), i]));
  // A retry that merged can leave a finding to a later item, which `retryOf` doesn't lead to.
  const holders = new Map(items.filter(isUnfinished).flatMap((i) => i.sonarKeys.map((k) => [k, i] as const)));
  const asked = new Map<string, string>();
  const askedKeys = new Map<string, string>();
  const reasonFor = (id: string): string | undefined => {
    const item = byId.get(id);
    if (item === undefined) return "no such item";
    if (!REQUEUEABLE.includes(item.state)) return `it is ${item.state}, and only ${REQUEUEABLE.join(" or ")} items can be requeued`;
    const root = rootOf(item, byId);
    const retry = unfinished.get(root);
    if (retry) return `already requeued as ${retry.id}, which is still ${retry.state}`;
    const [holder] = item.sonarKeys.flatMap((k) => holders.get(k) ?? []);
    if (holder) return `${holder.id} has the same finding and is still ${holder.state}`;
    const twin = asked.get(root);
    const [sharing] = item.sonarKeys.flatMap((k) => askedKeys.get(k) ?? []);
    asked.set(root, id);
    for (const k of item.sonarKeys) askedKeys.set(k, id);
    if (twin !== undefined) return `it has the same findings as ${twin}`;
    return sharing === undefined ? undefined : `it shares a finding with ${sharing}`;
  };
  const out = new Map<string, string>();
  for (const id of ids) {
    const reason = reasonFor(id);
    if (reason !== undefined) out.set(id, reason);
  }
  return out;
}

// ---- what SonarQube still reports ----

/** The new item (absent when nothing is left to fix) and what SonarQube no longer reports. */
interface Retry {
  draft?: Draft;
  gone: string[];
}

async function hotspotRefresh(deps: RequeueDeps, item: WorkItem): Promise<ItemRefresh> {
  const all = await deps.sonar.searchHotspots(deps.config.sonar.targetProjectKey);
  const open = all.filter((h) => item.sonarKeys.includes(h.key));
  return open.length === 0 ? { open: false } : refreshOf(open);
}

async function coverageRetry(deps: RequeueDeps, item: WorkItem): Promise<Retry> {
  const files = await deps.sonar.fileCoverage(deps.config.sonar.targetProjectKey);
  const file = files.find((f) => f.path === item.file);
  if (file === undefined || !isLowCoverage(file, deps.config)) return { gone: [`low coverage of ${item.file}`] };
  return { draft: { ...coverageDraft(file), retryOf: item.id }, gone: [] };
}

/** A clean item with the open findings at their current lines: no attempts, branch, PR or decision. */
async function retryFor(deps: RequeueDeps, item: WorkItem, refreshedAt: string | undefined): Promise<Retry> {
  if (item.kind === "coverage") return coverageRetry(deps, item);
  const refresh = item.kind === "hotspot" ? await hotspotRefresh(deps, item) : await refreshItem(deps.sonar, item);
  if (!refresh.open) return { gone: item.sonarKeys };
  const { kind, title, rule, severity, message, file, lines, priority, findings = [] } = refreshedItem(item, refresh);
  const open = new Set(findings.map((f) => f.key));
  const sonarKeys = item.sonarKeys.filter((k) => open.has(k));
  return {
    draft: { kind, title, sonarKeys, findings, rule, severity, message, file, lines, priority, state: "QUEUED", retryOf: item.id, ...(refreshedAt === undefined ? {} : { refreshedAt }) },
    gone: item.sonarKeys.filter((k) => !open.has(k)),
  };
}

function resultLine(id: string, gone: readonly string[], added: WorkItem | undefined): string {
  const left = `SonarQube no longer reports ${gone.join(", ")}`;
  if (added === undefined) return `${id}: nothing to requeue, ${left}.`;
  const n = added.sonarKeys.length;
  const what = added.kind === "coverage" ? "coverage" : `${n} ${n === 1 ? "finding" : "findings"}`;
  return `${id}: queued again as ${added.id} (${what})${gone.length > 0 ? `; ${left}` : ""}.`;
}

// ---- the command ----

function refusalLine(id: string, refused: ReadonlyMap<string, string>): string {
  const reason = refused.get(id);
  return reason === undefined ? `${id}: not requeued, because another id was refused.` : `${id}: refused, ${reason}.`;
}

async function requeueLocked(ids: readonly string[], deps: RequeueDeps, out: (line: string) => void): Promise<number> {
  const { config, sonar } = deps;
  const paths = crewPaths(deps.root);
  const items = new ItemStore(paths.items, config.timezone).load();
  const all = items.list();
  const refused = refusals(ids, all);
  if (refused.size > 0) {
    for (const id of ids) out(refusalLine(id, refused));
    return 1;
  }
  // Every read comes before the first write, so a SonarQube error changes nothing. The analysis is read first, so the
  // findings are never older than `refreshedAt` says.
  const analysis = await sonar.lastAnalysis(config.sonar.targetProjectKey);
  const refreshedAt = analysis ? analysedAt(analysis, mergesOf(all)) : undefined;
  const retries: { id: string; retry: Retry }[] = [];
  for (const id of ids) {
    const item = items.get(id);
    if (item) retries.push({ id, retry: await retryFor(deps, item, refreshedAt) });
  }
  const drafts = retries.flatMap(({ retry }) => retry.draft ?? []);
  const added = addItems({ items, crew: new CrewStateStore(paths.crew) }, drafts, nowIso(config.timezone, deps.now?.()));
  for (const { id, retry } of retries) out(resultLine(id, retry.gone, added.find((i) => i.retryOf === id)));
  return 0;
}

/** Requeue `argv`'s ids while holding the crew's lock. Returns the exit code: 0 done, 1 refused, 2 no ids. */
export async function requeue(argv: readonly string[], deps: RequeueDeps): Promise<number> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const ids = [...new Set(argv)];
  if (ids.length === 0) {
    out("usage: npm run requeue -- <id>...   (ids of SKIPPED or NEEDS_PERSON items, e.g. NC-072)");
    return 2;
  }
  const { lock } = crewPaths(deps.root);
  let stale: ReturnType<typeof acquireLock>["stale"];
  try {
    ({ stale } = acquireLock(lock, "requeue", deps.config.timezone));
  } catch (err) {
    if (!(err instanceof AlreadyRunningError)) throw err;
    out(`${err.message}. Nothing requeued: try again when the run has ended.`);
    return 1;
  }
  try {
    return await requeueLocked(ids, deps, out);
  } finally {
    // A killed crew's lock goes back: its next start needs it to log the restart.
    if (stale) writeJsonAtomic(lock, stale);
    else releaseLock(lock);
  }
}

/** `requeue` subcommand: real config and SonarQube client. */
export async function requeueMain(argv: readonly string[], root = process.cwd(), configPath = DEFAULT_CONFIG_PATH): Promise<number> {
  const config = loadConfig(resolve(root, configPath));
  return requeue(argv, { config, root, sonar: new SonarClient(config.sonar.baseUrl, process.env.SONAR_TOKEN) });
}
