/** Scout (SPEC 5.1): turns SonarQube findings into work items, verifies merged items, records metrics. */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { CrewConfig } from "../lib/config.js";
import { run } from "../lib/exec.js";
import type { Git } from "../lib/git.js";
import type { RunLog } from "../lib/log.js";
import { signatureOwners } from "../lib/publicapi.js";
import type { AnalysisInfo, FileCoverage, GateStatus, IssueState, ProjectMeasures, SonarHotspot, SonarIssue } from "../lib/sonar.js";
import { filePathOf, trimTrailingSlashes } from "../lib/sonar.js";
import { nowIso } from "../lib/time.js";
import type { Runner } from "../lib/tirion.js";
import type { CrewState, Finding, ItemKind, ItemState, MetricsSnapshot, WorkItem } from "../lib/types.js";

/** The parts of `SonarClient` the Scout uses (a fake in tests). */
export interface SonarReader {
  searchIssues(opts: { projectKey: string }): Promise<SonarIssue[]>;
  searchHotspots(projectKey: string): Promise<SonarHotspot[]>;
  fileCoverage(projectKey: string): Promise<FileCoverage[]>;
  projectMeasures(projectKey: string): Promise<ProjectMeasures>;
  qualityGate(opts: { projectKey: string }): Promise<GateStatus>;
  /** Without it, findings a merge left open stay with the merged item. */
  lastAnalysis?(projectKey: string): Promise<AnalysisInfo | null>;
}

/** The parts of `ItemStore` the Scout uses. */
export interface ItemsPort {
  list(): WorkItem[];
  upsert(item: WorkItem): WorkItem;
  transition(id: string, to: ItemState, note?: string): WorkItem;
}

/** The parts of `CrewStateStore` the Scout uses. */
export interface CrewPort {
  load(): CrewState | undefined;
  update(patch: Partial<CrewState>): CrewState;
}

export interface ScanOptions {
  config: CrewConfig;
  sonar: SonarReader;
  items: ItemsPort;
  crew: CrewPort;
  log?: RunLog;
  runDir?: string;
  now?: () => Date;
  /**
   * Reads the target's sources for the public-parameter check; without it those findings are queued. `fetch` and
   * `mergeBase` tell whether an analysed commit the crew didn't merge itself contains an item's merge.
   */
  git?: Pick<Git, "showFile"> & Partial<Pick<Git, "fetch" | "mergeBase">>;
  /** Runs the public API script (`exec.run` by default). */
  runner?: Runner;
}

export interface ScanResult {
  added: WorkItem[];
  verified: WorkItem[];
  metrics?: MetricsSnapshot;
}

/** A work item before it gets an id and timestamps. */
export type Draft = Pick<WorkItem, "kind" | "title" | "sonarKeys" | "file" | "priority" | "state"> &
  Partial<Pick<WorkItem, "rule" | "severity" | "message" | "lines" | "coverageBefore" | "needsPersonReason" | "findings" | "leftoverFrom" | "retryOf" | "refreshedAt">>;

const COMPLEXITY_RULE = "python:S3776";
const PARAMETER_NAME_RULE = "python:S117";
export const PUBLIC_PARAMETER_REASON = "renaming a public parameter changes the API";
const MAX_KEYS_PER_ITEM = 3;
const TITLE_MAX = 90;

const KIND_PRIORITY: Record<ItemKind, number> = {
  security: 10,
  hotspot: 20,
  bug: 30,
  complexity: 40,
  coverage: 50,
  smell: 60,
};

const SEVERITY_OFFSET: Record<string, number> = {
  BLOCKER: 0,
  CRITICAL: 1,
  HIGH: 1,
  MAJOR: 2,
  MEDIUM: 2,
  MINOR: 3,
  LOW: 3,
  INFO: 4,
};

/** States in which a coverage item still counts against `coverage.maxQueued`. */
const INACTIVE: readonly ItemState[] = ["MERGED", "VERIFIED", "SKIPPED", "NEEDS_PERSON"];

// ---- filters ----

/** Minimal glob: `**` any path, `*` within one segment, `?` one character. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob.charAt(i);
    if (c === "*" && glob[i + 1] === "*") {
      const slash = glob[i + 2] === "/";
      re += slash ? "(?:.*/)?" : ".*";
      i += slash ? 2 : 1;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

export function matchesAny(path: string, globs: readonly string[]): boolean {
  return globs.some((g) => globToRegExp(g).test(path));
}

const TEST_FILE = /(^|\/)(tests?|__tests__)\/|(^|\/)test_[^/]*\.py$|_test\.py$|\.(test|spec)\.[jt]sx?$|(^|\/)conftest\.py$/;

export function isTestFile(path: string, testDir?: string): boolean {
  if (testDir && (path === testDir || path.startsWith(`${trimTrailingSlashes(testDir)}/`))) return true;
  return TEST_FILE.test(path);
}

function isExcluded(path: string, config: CrewConfig): boolean {
  return isTestFile(path, config.testDir) || matchesAny(path, config.skipPaths);
}

// ---- kind mapping ----

export function kindOf(issue: Pick<SonarIssue, "rule" | "type" | "impacts">): ItemKind {
  if (issue.rule === COMPLEXITY_RULE) return "complexity";
  const qualities = new Set((issue.impacts ?? []).map((i) => i.softwareQuality));
  if (issue.type === "VULNERABILITY" || qualities.has("SECURITY")) return "security";
  if (issue.type === "BUG" || qualities.has("RELIABILITY")) return "bug";
  return "smell";
}

function severityOf(issue: SonarIssue): string | undefined {
  return issue.severity ?? issue.impacts?.[0]?.severity;
}

function priorityOf(kind: ItemKind, severity: string | undefined): number {
  return KIND_PRIORITY[kind] + (severity === undefined ? 2 : (SEVERITY_OFFSET[severity] ?? 2));
}

function linesOf(ranges: ReadonlyArray<[number, number] | undefined>): [number, number] | undefined {
  const known = ranges.filter((r): r is [number, number] => r !== undefined);
  if (known.length === 0) return undefined;
  return [Math.min(...known.map((r) => r[0])), Math.max(...known.map((r) => r[1]))];
}

function rangeOf(f: { line?: number; textRange?: { startLine: number; endLine: number } }): [number, number] | undefined {
  if (f.textRange) return [f.textRange.startLine, f.textRange.endLine];
  return f.line === undefined ? undefined : [f.line, f.line];
}

/** What an issue, a hotspot and a re-read issue have in common. */
type Located = { key: string; message?: string } & Parameters<typeof rangeOf>[0];

function findingOf(f: Located): Finding {
  const line = rangeOf(f)?.[0];
  return { key: f.key, ...(line === undefined ? {} : { line }), ...(f.message === undefined ? {} : { message: f.message }) };
}

/** Which older item this one continues, for the log and the report; undefined for an ordinary item. */
export function originOf(item: Pick<WorkItem, "leftoverFrom" | "retryOf">): string | undefined {
  if (item.retryOf !== undefined) return `retry of ${item.retryOf}`;
  return item.leftoverFrom === undefined ? undefined : `left over from ${item.leftoverFrom}`;
}

function shorten(text: string): string {
  return text.length <= TITLE_MAX ? text : `${text.slice(0, TITLE_MAX - 1)}…`;
}

function titleOf(file: string, lines: [number, number] | undefined, message: string | undefined, rule?: string): string {
  const where = lines ? `${file}:${lines[0]}` : file;
  return shorten(`${where} ${message ?? rule ?? "finding"}`);
}

// ---- drafts ----

function needsPersonReason(rule: string | undefined, config: CrewConfig): string | undefined {
  return rule !== undefined && config.needsPersonRules.includes(rule) ? `rule needs a person: ${rule}` : undefined;
}

/** Issue keys that need a person for another reason than their rule, with that reason. */
export type PersonReasons = ReadonlyMap<string, string>;

function issuePersonReason(issue: SonarIssue, config: CrewConfig, reasons: PersonReasons): string | undefined {
  return needsPersonReason(issue.rule, config) ?? reasons.get(issue.key);
}

function issueGroupDraft(group: SonarIssue[], config: CrewConfig, reasons: PersonReasons): Draft {
  const first = group[0] as SonarIssue;
  const file = filePathOf(first.component);
  const kind = kindOf(first);
  const severity = severityOf(first);
  const lines = linesOf(group.map(rangeOf));
  const reason = issuePersonReason(first, config, reasons);
  const draft: Draft = {
    kind,
    title: titleOf(file, lines, first.message, first.rule),
    sonarKeys: group.map((i) => i.key),
    findings: group.map(findingOf),
    rule: first.rule,
    file,
    priority: priorityOf(kind, severity),
    state: reason === undefined ? "QUEUED" : "NEEDS_PERSON",
  };
  if (severity !== undefined) draft.severity = severity;
  if (first.message !== undefined) draft.message = first.message;
  if (lines) draft.lines = lines;
  if (reason !== undefined) draft.needsPersonReason = reason;
  return draft;
}

function byLocation(a: { component: string; key: string }, b: { component: string; key: string }): number {
  return a.component.localeCompare(b.component) || a.key.localeCompare(b.key);
}

function startLine(issue: SonarIssue): number {
  return rangeOf(issue)?.[0] ?? 0;
}

/** Smells with the same rule in the same file share an item (up to 3 keys); everything else is one item each. */
export function groupIssues(issues: readonly SonarIssue[], config: CrewConfig, reasons: PersonReasons = new Map()): SonarIssue[][] {
  const sorted = [...issues].sort((a, b) => byLocation(a, b) || startLine(a) - startLine(b));
  const groups: SonarIssue[][] = [];
  const open = new Map<string, SonarIssue[]>();
  for (const issue of sorted) {
    const groupable = kindOf(issue) === "smell" && issuePersonReason(issue, config, reasons) === undefined;
    const id = `${issue.rule}\u0000${issue.component}`;
    const current = groupable ? open.get(id) : undefined;
    if (current && current.length < MAX_KEYS_PER_ITEM) {
      current.push(issue);
      continue;
    }
    const group = [issue];
    groups.push(group);
    if (groupable) open.set(id, group);
  }
  return groups;
}

function wanted(rule: string | undefined, file: string, config: CrewConfig, known: ReadonlySet<string>, key: string): boolean {
  if (known.has(key)) return false;
  if (rule !== undefined && config.skipRules.includes(rule)) return false;
  return !isExcluded(file, config);
}

function freshIssues(issues: readonly SonarIssue[], config: CrewConfig, known: ReadonlySet<string>): SonarIssue[] {
  return issues.filter((i) => wanted(i.rule, filePathOf(i.component), config, known, i.key));
}

export function issueDrafts(
  issues: readonly SonarIssue[],
  config: CrewConfig,
  known: ReadonlySet<string>,
  reasons: PersonReasons = new Map(),
): Draft[] {
  return groupIssues(freshIssues(issues, config, known), config, reasons).map((g) => issueGroupDraft(g, config, reasons));
}

/** Where the public-parameter check reads the sources. */
interface SourceRef {
  git: Pick<Git, "showFile">;
  ref: string;
}

/** Keys of `issues` (all in `file`) that are in a public function's signature at `ref`. */
async function publicParameterKeys(opts: ScanOptions, { git, ref }: SourceRef, file: string, issues: readonly SonarIssue[]): Promise<string[]> {
  const source = await git.showFile(ref, file);
  if (source === null) throw new Error(`${ref} has no such file`);
  const owners = await signatureOwners({ config: opts.config, runner: opts.runner ?? run }, source, issues.map(startLine));
  return issues.filter((i) => owners.has(startLine(i))).map((i) => i.key);
}

/** S117 findings on public parameters need a person. A file that can't be checked is queued: the rule checks still guard it. */
async function publicParameterReasons(
  opts: ScanOptions,
  issues: readonly SonarIssue[],
  known: ReadonlySet<string>,
  ref = "origin/main",
): Promise<PersonReasons> {
  const reasons = new Map<string, string>();
  if (opts.git === undefined) return reasons;
  const byFile = new Map<string, SonarIssue[]>();
  for (const issue of freshIssues(issues, opts.config, known).filter((i) => i.rule === PARAMETER_NAME_RULE)) {
    const file = filePathOf(issue.component);
    byFile.set(file, [...(byFile.get(file) ?? []), issue]);
  }
  for (const [file, inFile] of byFile) {
    try {
      for (const key of await publicParameterKeys(opts, { git: opts.git, ref }, file, inFile)) reasons.set(key, PUBLIC_PARAMETER_REASON);
    } catch (err) {
      const error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      opts.log?.event("scout", "warn", `Could not check ${file} for public parameters, queueing its findings: ${error}`, { data: { level: "warn", error } });
    }
  }
  return reasons;
}

function hotspotDraft(h: SonarHotspot, config: CrewConfig): Draft {
  const file = filePathOf(h.component);
  const lines = rangeOf(h);
  const reason = needsPersonReason(h.ruleKey, config);
  const severity = h.vulnerabilityProbability;
  const draft: Draft = {
    kind: "hotspot",
    title: titleOf(file, lines, h.message, h.ruleKey),
    sonarKeys: [h.key],
    findings: [findingOf(h)],
    file,
    priority: priorityOf("hotspot", severity),
    state: reason === undefined ? "QUEUED" : "NEEDS_PERSON",
  };
  if (h.ruleKey !== undefined) draft.rule = h.ruleKey;
  if (severity !== undefined) draft.severity = severity;
  if (h.message !== undefined) draft.message = h.message;
  if (lines) draft.lines = lines;
  if (reason !== undefined) draft.needsPersonReason = reason;
  return draft;
}

export function hotspotDrafts(hotspots: readonly SonarHotspot[], config: CrewConfig, known: ReadonlySet<string>): Draft[] {
  return [...hotspots]
    .sort(byLocation)
    .filter((h) => wanted(h.ruleKey, filePathOf(h.component), config, known, h.key))
    .map((h) => hotspotDraft(h, config));
}

export function isLowCoverage(f: FileCoverage, config: CrewConfig): f is FileCoverage & { coverage: number; uncoveredLines: number } {
  if (f.coverage === null || f.uncoveredLines === null) return false;
  return f.coverage < config.coverage.fileThreshold && f.uncoveredLines >= config.coverage.minUncoveredLines;
}

export function coverageDraft(f: FileCoverage): Draft {
  return {
    kind: "coverage",
    title: shorten(`Raise test coverage of ${f.path} (${f.coverage}%, ${f.uncoveredLines} lines uncovered)`),
    sonarKeys: [],
    file: f.path,
    coverageBefore: f.coverage ?? 0,
    priority: KIND_PRIORITY.coverage,
    state: "QUEUED",
  };
}

/** Low-coverage files, one item per file, at most `coverage.maxQueued` active coverage items in total. */
export function coverageDrafts(files: readonly FileCoverage[], config: CrewConfig, existing: readonly WorkItem[]): Draft[] {
  const coverageItems = existing.filter((i) => i.kind === "coverage");
  const active = coverageItems.filter((i) => !INACTIVE.includes(i.state)).length;
  const room = Math.max(0, config.coverage.maxQueued - active);
  const taken = new Set(coverageItems.filter((i) => i.state !== "VERIFIED").map((i) => i.file));
  return files
    .filter((f) => isLowCoverage(f, config) && !taken.has(f.path) && !isExcluded(f.path, config))
    .sort((a, b) => (b.uncoveredLines ?? 0) - (a.uncoveredLines ?? 0) || a.path.localeCompare(b.path))
    .slice(0, room)
    .map(coverageDraft);
}

// ---- ids and items ----

export function formatId(n: number): string {
  return `NC-${String(n).padStart(3, "0")}`;
}

/** Turn drafts into items with fresh ids (never reusing an id already in the store). */
export function materialize(
  drafts: readonly Draft[],
  firstNumber: number,
  usedIds: ReadonlySet<string>,
  ts: string,
): { items: WorkItem[]; nextNumber: number } {
  let n = firstNumber;
  const items = drafts.map((d) => {
    while (usedIds.has(formatId(n))) n++;
    const item: WorkItem = {
      ...d,
      id: formatId(n++),
      attempts: 0,
      tirionSessionIds: [],
      costUsd: 0,
      omegaRunIds: [],
      createdAt: ts,
      updatedAt: ts,
      history: [],
    };
    return item;
  });
  return { items, nextNumber: n };
}

// ---- verification ----

export function isVerified(item: WorkItem, openKeys: ReadonlySet<string>, coverage: ReadonlyMap<string, number | null>): boolean {
  if (item.kind === "coverage") {
    const now = coverage.get(item.file);
    return now !== undefined && now !== null && now > (item.coverageBefore ?? 100);
  }
  // No keys left means they all moved to a leftover item: this merge fixed nothing there is to verify.
  return item.sonarKeys.length > 0 && item.sonarKeys.every((k) => !openKeys.has(k));
}

// ---- metrics ----

function count(items: readonly WorkItem[], states: readonly ItemState[]): number {
  return items.filter((i) => states.includes(i.state)).length;
}

export function metricsSnapshot(
  ts: string,
  issues: readonly SonarIssue[],
  hotspots: readonly SonarHotspot[],
  measures: ProjectMeasures,
  gate: GateStatus,
  items: readonly WorkItem[],
): MetricsSnapshot {
  return {
    ts,
    openIssues: issues.length,
    bugs: measures.bugs ?? 0,
    vulnerabilities: measures.vulnerabilities ?? 0,
    codeSmells: measures.codeSmells ?? 0,
    hotspotsToReview: hotspots.length,
    coverage: measures.coverage,
    qualityGate: gate,
    merged: count(items, ["MERGED", "VERIFIED"]),
    skipped: count(items, ["SKIPPED"]),
    needsPerson: count(items, ["NEEDS_PERSON"]),
    queued: count(items, ["QUEUED"]),
  };
}

// ---- the scan ----

async function writeMetrics(opts: ScanOptions, runDir: string, ts: string, issues: SonarIssue[], hotspots: SonarHotspot[]) {
  const key = opts.config.sonar.targetProjectKey;
  const [measures, gate] = await Promise.all([opts.sonar.projectMeasures(key), opts.sonar.qualityGate({ projectKey: key })]);
  const snap = metricsSnapshot(ts, issues, hotspots, measures, gate, opts.items.list());
  mkdirSync(runDir, { recursive: true });
  appendFileSync(join(runDir, "metrics.jsonl"), `${JSON.stringify(snap)}\n`);
  opts.log?.event(
    "scout",
    "metrics",
    `${snap.openIssues} open issues, ${snap.hotspotsToReview} hotspots, coverage ${snap.coverage ?? "n/a"}%, gate ${gate}.`,
    { data: { ...snap } },
  );
  return snap;
}

/** A metrics snapshot on its own (the Reporter's hourly metrics): fetch findings and measures, append, log. */
export async function recordMetrics(opts: ScanOptions, runDir: string): Promise<MetricsSnapshot> {
  const ts = nowIso(opts.config.timezone, (opts.now ?? (() => new Date()))());
  const key = opts.config.sonar.targetProjectKey;
  const [issues, hotspots] = await Promise.all([opts.sonar.searchIssues({ projectKey: key }), opts.sonar.searchHotspots(key)]);
  return writeMetrics(opts, runDir, ts, issues, hotspots);
}

// ---- leftovers: findings a merged item's fix left open ----

interface OpenFindings {
  issues: SonarIssue[];
  hotspots: SonarHotspot[];
}

async function openFindings({ sonar, config }: ScanOptions): Promise<OpenFindings> {
  const key = config.sonar.targetProjectKey;
  const [issues, hotspots] = await Promise.all([sonar.searchIssues({ projectKey: key }), sonar.searchHotspots(key)]);
  return { issues, hotspots };
}

function keysOf({ issues, hotspots }: OpenFindings): Set<string> {
  return new Set([...issues, ...hotspots].map((f) => f.key));
}

interface Leftover {
  item: WorkItem;
  keys: ReadonlySet<string>;
}

/** MERGED items with keys still open that never had a second try. A key in any leftover item has had it. */
function leftoversOf(all: readonly WorkItem[], openKeys: ReadonlySet<string>): Leftover[] {
  const requeued = new Set(all.filter((i) => i.leftoverFrom !== undefined).flatMap((i) => i.sonarKeys));
  return all
    .filter((i) => i.state === "MERGED")
    .map((item) => ({ item, keys: new Set(item.sonarKeys.filter((k) => openKeys.has(k) && !requeued.has(k))) }))
    .filter((l) => l.keys.size > 0);
}

/**
 * Whether `analysis` covers `item`'s merge. A commit the crew didn't merge (a person's PR) isn't in `merges`, so git
 * then says whether it contains the merge.
 */
async function coversMerge(opts: ScanOptions, analysis: AnalysisInfo, item: WorkItem, merges: readonly MergeRef[]): Promise<boolean> {
  const merge = merges.find((m) => m.id === item.id);
  if (merge === undefined) return false;
  if (await analysedSince({ lastAnalysis: async () => analysis }, opts.config.sonar.targetProjectKey, merge, merges)) return true;
  if (merge.mergeSha === undefined || analysis.revision === undefined || opts.git?.mergeBase === undefined) return false;
  try {
    return (await opts.git.mergeBase(merge.mergeSha, analysis.revision)) === merge.mergeSha;
  } catch {
    return false;
  }
}

/**
 * The moment on main that `analysis` shows: when the crew merged the analysed commit. A later merge to an item's file
 * means its lines must be read again. Undefined for any other commit: the analysis date is no answer, because the crew
 * can have merged between that commit and its analysis.
 */
export function analysedAt(analysis: AnalysisInfo, merges: readonly MergeRef[]): string | undefined {
  return analysis.revision === undefined ? undefined : merges.find((m) => m.mergeSha === analysis.revision)?.mergedAt;
}

/** Drafts for the findings that merged items left open, through the same filters as new findings. */
async function leftoverDrafts(opts: ScanOptions, openKeys: ReadonlySet<string>): Promise<Draft[]> {
  const { config, sonar, git } = opts;
  const all = opts.items.list();
  const candidates = leftoversOf(all, openKeys);
  const analysis = candidates.length > 0 ? await sonar.lastAnalysis?.(config.sonar.targetProjectKey) : undefined;
  if (!analysis) return [];
  await git?.fetch?.();
  const merges = mergesOf(all);
  const ready: Leftover[] = [];
  for (const c of candidates) if (await coversMerge(opts, analysis, c.item, merges)) ready.push(c);
  if (ready.length === 0) return [];
  // Read again: the scan's own search may be older than the analysis just checked.
  const now = await openFindings(opts);
  const keys = new Set(ready.flatMap((l) => [...l.keys]));
  const reasons = await publicParameterReasons(opts, now.issues.filter((i) => keys.has(i.key)), new Set(), analysis.revision);
  const shown = analysedAt(analysis, merges);
  return ready.flatMap(({ item, keys: own }) => {
    // The analysis covers the item's own merge, so that is the latest moment it surely shows.
    const refreshedAt = shown ?? mergedAtOf(item);
    return [
      ...issueDrafts(now.issues.filter((i) => own.has(i.key)), config, new Set(), reasons),
      ...hotspotDrafts(now.hotspots.filter((h) => own.has(h.key)), config, new Set()),
    ].map((d) => ({ ...d, leftoverFrom: item.id, ...(refreshedAt === undefined ? {} : { refreshedAt }) }));
  });
}

/** Take keys that a leftover item now holds off the merged item. Run on every scan, so a crash between the two saves heals. */
function dropMovedKeys(items: ItemsPort): void {
  const all = [...items.list()];
  for (const item of all.filter((i) => i.state === "MERGED")) {
    const moved = new Set(all.filter((i) => i.leftoverFrom === item.id).flatMap((i) => i.sonarKeys));
    if (!item.sonarKeys.some((k) => moved.has(k))) continue;
    const kept: WorkItem = { ...item, sonarKeys: item.sonarKeys.filter((k) => !moved.has(k)) };
    if (item.findings) kept.findings = item.findings.filter((f) => !moved.has(f.key));
    items.upsert(kept);
  }
}

/** Move findings still open after their item's merge to new items. A failure is logged; the next scan tries again. */
async function moveLeftovers(opts: ScanOptions, openKeys: ReadonlySet<string>, ts: string): Promise<WorkItem[]> {
  dropMovedKeys(opts.items);
  let drafts: Draft[];
  try {
    drafts = await leftoverDrafts(opts, openKeys);
  } catch (err) {
    const error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    opts.log?.event("scout", "warn", `Could not requeue findings that merged items left open: ${error}`, { data: { level: "warn", error } });
    return [];
  }
  const added = addItems(opts, drafts, ts);
  dropMovedKeys(opts.items);
  return added;
}

/** Items stored before findings were kept: a queued one gets each finding's line and message from this scan. */
function fillFindings(items: ItemsPort, issues: readonly SonarIssue[]): void {
  const byKey = new Map(issues.map((i) => [i.key, i]));
  for (const item of items.list().filter((i) => i.state === "QUEUED" && i.findings === undefined && i.sonarKeys.length > 1)) {
    const open = item.sonarKeys.flatMap((k) => byKey.get(k) ?? []);
    if (open.length > 0) items.upsert(refreshedItem(item, refreshOf(open)));
  }
}

/** Verify MERGED items whose findings are gone, after moving the findings their merge left open to new items. */
async function verifyMerged(
  opts: ScanOptions,
  openKeys: ReadonlySet<string>,
  coverage: ReadonlyMap<string, number | null>,
  ts: string,
): Promise<{ verified: WorkItem[]; leftovers: WorkItem[] }> {
  const leftovers = await moveLeftovers(opts, openKeys, ts);
  const verified: WorkItem[] = [];
  for (const item of opts.items.list().filter((i) => i.state === "MERGED")) {
    if (!isVerified(item, openKeys, coverage)) continue;
    verified.push(opts.items.transition(item.id, "VERIFIED", "scout: findings gone from SonarQube"));
    opts.log?.event("scout", "item_verified", `${item.id} verified: SonarQube no longer reports it.`, { item: item.id });
  }
  return { verified, leftovers };
}

/** Store `drafts` as new items, in order. */
export function addItems(opts: Pick<ScanOptions, "items" | "crew" | "log">, drafts: readonly Draft[], ts: string): WorkItem[] {
  if (drafts.length === 0) return [];
  const existing = opts.items.list();
  const crew = opts.crew.load();
  const { items, nextNumber } = materialize(drafts, crew?.nextItemNumber ?? 1, new Set(existing.map((i) => i.id)), ts);
  // Reserve the ids before storing the items, so a crash can't hand the same id out twice.
  if (crew) opts.crew.update({ nextItemNumber: nextNumber });
  return items.map((item) => {
    const stored = opts.items.upsert(item);
    const how = item.state === "NEEDS_PERSON" ? `needs a person (${item.needsPersonReason})` : "queued";
    const origin = originOf(item);
    opts.log?.event("scout", "item_added", `${item.id} ${how}${origin ? `, ${origin}` : ""}: ${item.title}`, {
      item: item.id,
      data: {
        kind: item.kind,
        rule: item.rule,
        file: item.file,
        sonarKeys: item.sonarKeys,
        state: item.state,
        ...(item.leftoverFrom === undefined ? {} : { leftoverFrom: item.leftoverFrom }),
      },
    });
    return stored;
  });
}

/** One Scout pass: fetch findings, verify MERGED items, add new items, and (with `runDir`) record metrics. */
export async function scan(opts: ScanOptions): Promise<ScanResult> {
  const { config, sonar } = opts;
  const ts = nowIso(config.timezone, (opts.now ?? (() => new Date()))());
  const [open, coverage] = await Promise.all([openFindings(opts), sonar.fileCoverage(config.sonar.targetProjectKey)]);
  const { issues, hotspots } = open;
  const { verified, leftovers } = await verifyMerged(opts, keysOf(open), new Map(coverage.map((c) => [c.path, c.coverage])), ts);
  fillFindings(opts.items, issues);

  const existing = opts.items.list();
  const known = new Set(existing.flatMap((i) => i.sonarKeys));
  const drafts = [
    ...issueDrafts(issues, config, known, await publicParameterReasons(opts, issues, known)),
    ...hotspotDrafts(hotspots, config, known),
    ...coverageDrafts(coverage, config, existing),
  ];
  const added = [...leftovers, ...addItems(opts, drafts, ts)];
  opts.log?.event(
    "scout",
    "scout_scan",
    `Scan found ${issues.length} open issues, ${hotspots.length} hotspots; added ${added.length} items, verified ${verified.length}.`,
    { data: { issues: issues.length, hotspots: hotspots.length, files: coverage.length, added: added.length, verified: verified.length } },
  );
  const result: ScanResult = { added, verified };
  if (opts.runDir !== undefined) result.metrics = await writeMetrics(opts, opts.runDir, ts, issues, hotspots);
  return result;
}

// ---- freshness: items whose file an earlier merge changed ----

/** The parts of `SonarClient` the freshness check uses. */
export interface FreshnessSonar {
  refreshIssue(key: string): Promise<IssueState | null>;
  lastAnalysis(projectKey: string): Promise<AnalysisInfo | null>;
}

/** What SonarQube reports for an item's keys now. */
export interface ItemRefresh {
  /** At least one key is still open. */
  open: boolean;
  lines?: [number, number];
  message?: string;
  /** The open keys, each with its current line and message. */
  findings?: Finding[];
}

/** Skip reason for an item SonarQube closed after a merge to its file, before any Tirion call. */
export const ALREADY_FIXED = "already fixed on main";
/** Skip reason the Builder gives when Tirion changed nothing and SonarQube has closed the finding. */
export const STALE_CLOSED = "stale: Tirion finished without changing any file and SonarQube no longer reports the finding (already fixed on main)";

/**
 * A skip that isn't a failure: SonarQube closed the finding (before planning, or after a no-change Tirion run). The
 * crew doesn't count it in the failure streak. A finding still open after a no-change run is a normal failure.
 */
export function isStaleSkip(item: Pick<WorkItem, "state" | "skipReason">): boolean {
  return item.state === "SKIPPED" && (item.skipReason === ALREADY_FIXED || item.skipReason === STALE_CLOSED);
}

/** One merge to main by an item: when, and its merge commit when GitHub reported it. */
export interface MergeRef {
  id: string;
  mergedAt: string;
  mergeSha?: string;
}

/** Items the freshness check covers: SonarQube issues (not hotspots, not coverage items) not yet planned. */
export function needsFreshness(item: WorkItem): boolean {
  return item.state === "QUEUED" && item.sonarKeys.length > 0 && item.kind !== "hotspot";
}

/**
 * When `item` merged: GitHub's `mergedAt` when stored (exact even after a restart), else the time of its move to
 * MERGED in the history. Undefined for items that didn't merge.
 */
export function mergedAtOf(item: WorkItem): string | undefined {
  if (item.state !== "MERGED" && item.state !== "VERIFIED") return undefined;
  return item.mergedAt ?? item.history.filter((h) => h.to === "MERGED").at(-1)?.ts;
}

/** Every merge this run knows of, oldest first. Read from the items, so a restart still knows them. */
export function mergesOf(all: readonly WorkItem[]): MergeRef[] {
  const out: MergeRef[] = [];
  for (const item of all) {
    const mergedAt = mergedAtOf(item);
    if (mergedAt === undefined) continue;
    out.push(item.mergeSha === undefined ? { id: item.id, mergedAt } : { id: item.id, mergedAt, mergeSha: item.mergeSha });
  }
  return out.sort((a, b) => Date.parse(a.mergedAt) - Date.parse(b.mergedAt));
}

/**
 * The latest merge of another item into `item.file` after `item` was scanned (or last refreshed), or undefined. A retry
 * without `refreshedAt` may hold findings from an older analysis than its `createdAt`, so any merge counts for it.
 */
export function lastMergeOnFile(item: WorkItem, all: readonly WorkItem[]): MergeRef | undefined {
  const since = item.refreshedAt === undefined && item.retryOf !== undefined ? -Infinity : Date.parse(item.refreshedAt ?? item.createdAt);
  const onFile = new Set(all.filter((o) => o.id !== item.id && o.file === item.file).map((o) => o.id));
  return mergesOf(all)
    .filter((m) => onFile.has(m.id) && Date.parse(m.mergedAt) > since)
    .at(-1);
}

/**
 * Whether SonarQube's last analysis of main includes `merge`. With both a merge SHA and an analysis revision, the
 * revision must be that merge's commit or the commit of a merge after it (`merges`, e.g. from `mergesOf`): an
 * analysis dated later can still come from a CI run an earlier merge started. Without either, it falls back to
 * comparing the analysis date with the merge time.
 */
export async function analysedSince(
  sonar: Pick<FreshnessSonar, "lastAnalysis">,
  projectKey: string,
  merge: MergeRef,
  merges: readonly MergeRef[],
): Promise<boolean> {
  const analysis = await sonar.lastAnalysis(projectKey);
  if (analysis === null) return false;
  if (merge.mergeSha === undefined || analysis.revision === undefined) return Date.parse(analysis.date) >= Date.parse(merge.mergedAt);
  const since = Date.parse(merge.mergedAt);
  const accepted = new Set([merge.mergeSha, ...merges.filter((m) => Date.parse(m.mergedAt) >= since).map((m) => m.mergeSha)]);
  return accepted.has(analysis.revision);
}

/** What the item's open findings (at least one) say now. */
export function refreshOf(open: readonly Located[]): ItemRefresh {
  const out: ItemRefresh = { open: true, findings: open.map(findingOf) };
  const lines = linesOf(open.map(rangeOf));
  if (lines) out.lines = lines;
  const message = open[0]?.message;
  if (message !== undefined) out.message = message;
  return out;
}

/** Re-read every key of the item. A key SonarQube no longer knows counts as closed. */
export async function refreshItem(sonar: Pick<FreshnessSonar, "refreshIssue">, item: Pick<WorkItem, "sonarKeys">): Promise<ItemRefresh> {
  const states = await Promise.all(item.sonarKeys.map((key) => sonar.refreshIssue(key)));
  const open = states.filter((s): s is IssueState => s !== null && s.open);
  return open.length === 0 ? { open: false } : refreshOf(open);
}

/** One of the item's findings closed, moved or changed its message. An item without stored findings can't tell. */
function findingsChanged(before: readonly Finding[] | undefined, now: readonly Finding[] | undefined): boolean {
  if (before === undefined || now === undefined) return false;
  const byKey = new Map(before.map((f) => [f.key, f]));
  const differs = (f: Finding): boolean => {
    const old = byKey.get(f.key);
    return (f.line !== undefined && f.line !== old?.line) || (f.message !== undefined && f.message !== old?.message);
  };
  return before.length !== now.length || now.some(differs);
}

/** Whether SonarQube now reports the item at other lines or with another message. */
export function refreshChanged(item: Pick<WorkItem, "lines" | "message" | "findings">, refresh: ItemRefresh): boolean {
  const linesMoved = refresh.lines !== undefined && (refresh.lines[0] !== item.lines?.[0] || refresh.lines[1] !== item.lines[1]);
  return linesMoved || (refresh.message !== undefined && refresh.message !== item.message) || findingsChanged(item.findings, refresh.findings);
}

/** The item with SonarQube's current lines, message and open findings, and a title to match. */
export function refreshedItem(item: WorkItem, refresh: ItemRefresh): WorkItem {
  const lines = refresh.lines ?? item.lines;
  const message = refresh.message ?? item.message;
  const out: WorkItem = { ...item, title: titleOf(item.file, lines, message, item.rule) };
  if (lines !== undefined) out.lines = lines;
  if (message !== undefined) out.message = message;
  if (refresh.findings) {
    const old = new Map(item.findings?.map((f) => [f.key, f]));
    out.findings = refresh.findings.map((f) => ({ ...old.get(f.key), ...f }));
  }
  return out;
}

/** In-memory item store for read-only scans (`npm run scout`). */
export class MemoryItems implements ItemsPort {
  private readonly items: WorkItem[];

  constructor(items: readonly WorkItem[] = []) {
    this.items = items.map((i) => ({ ...i, history: [...i.history] }));
  }

  list(): WorkItem[] {
    return [...this.items];
  }

  upsert(item: WorkItem): WorkItem {
    const index = this.items.findIndex((i) => i.id === item.id);
    if (index === -1) this.items.push(item);
    else this.items[index] = item;
    return item;
  }

  transition(id: string, to: ItemState, note?: string): WorkItem {
    const item = this.items.find((i) => i.id === id);
    if (!item) throw new Error(`unknown item ${id}`);
    const entry: WorkItem["history"][number] = { ts: item.updatedAt, from: item.state, to };
    if (note !== undefined) entry.note = note;
    item.history.push(entry);
    item.state = to;
    return item;
  }
}

/** In-memory crew state for read-only scans. */
export class MemoryCrew implements CrewPort {
  constructor(private state: CrewState | undefined) {}

  load(): CrewState | undefined {
    return this.state;
  }

  update(patch: Partial<CrewState>): CrewState {
    if (!this.state) throw new Error("no crew state");
    this.state = { ...this.state, ...patch };
    return this.state;
  }
}
