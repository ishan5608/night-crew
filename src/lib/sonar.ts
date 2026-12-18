/** SonarQube Cloud Web API client (SPEC 11.2). Read-only; paged; retries network errors, 5xx and 429. */
import { z } from "zod";

export const PAGE_SIZE = 500;
const PR_PAGE_SIZE = 100;
/** Waits between tries, in ms: 3 retries after the first request, then `SonarUnavailableError`. */
export const RETRY_DELAYS_MS: readonly number[] = [2000, 4000, 8000];
const REQUEST_TIMEOUT_MS = 30_000;

export type FetchLike = (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) => Promise<Response>;

export interface SonarClientOptions {
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  warn?: (msg: string) => void;
}

export class SonarUnavailableError extends Error {
  constructor(
    readonly url: string,
    readonly reason: string,
  ) {
    super(`SonarQube unavailable after ${RETRY_DELAYS_MS.length + 1} tries: ${reason} (${url})`);
    this.name = "SonarUnavailableError";
  }
}

export class SonarApiError extends Error {
  constructor(
    readonly url: string,
    readonly status: number,
  ) {
    super(`SonarQube answered HTTP ${status} for ${url}`);
    this.name = "SonarApiError";
  }
}

// ---- response shapes (only the fields we use; unknown fields pass through) ----

const pagingSchema = z.object({ pageIndex: z.number().optional(), pageSize: z.number().optional(), total: z.number() });

const impactSchema = z.object({ softwareQuality: z.string(), severity: z.string().optional() });

const issueSchema = z.object({
  key: z.string(),
  rule: z.string(),
  severity: z.string().optional(),
  message: z.string().optional(),
  component: z.string(),
  type: z.string().optional(),
  impacts: z.array(impactSchema).optional(),
  line: z.number().optional(),
  textRange: z.object({ startLine: z.number(), endLine: z.number() }).optional(),
});

const issuesPageSchema = z.object({
  total: z.number().optional(),
  paging: pagingSchema.optional(),
  issues: z.array(issueSchema),
});

/** One issue looked up by key, whatever its status (`refreshIssue`). */
const issueStatusSchema = issueSchema.extend({
  status: z.string().optional(),
  issueStatus: z.string().optional(),
  resolution: z.string().optional(),
  updateDate: z.string().optional(),
});

const issueStatusPageSchema = z.object({ issues: z.array(issueStatusSchema) });

const analysesSchema = z.object({
  analyses: z.array(z.object({ key: z.string(), date: z.string(), revision: z.string().optional() })),
});

const hotspotSchema = z.object({
  key: z.string(),
  component: z.string(),
  message: z.string().optional(),
  ruleKey: z.string().optional(),
  vulnerabilityProbability: z.string().optional(),
  securityCategory: z.string().optional(),
  line: z.number().optional(),
  textRange: z.object({ startLine: z.number(), endLine: z.number() }).optional(),
});

const hotspotsPageSchema = z.object({ paging: pagingSchema, hotspots: z.array(hotspotSchema) });

const measureSchema = z.object({ metric: z.string(), value: z.string().optional() });

const treePageSchema = z.object({
  paging: pagingSchema,
  components: z.array(z.object({ key: z.string(), measures: z.array(measureSchema).default([]) })),
});

const componentSchema = z.object({
  component: z.object({ key: z.string(), measures: z.array(measureSchema).default([]) }),
});

const gateSchema = z.object({ projectStatus: z.object({ status: z.string() }) });

const gateConditionSchema = z.object({
  status: z.string(),
  metricKey: z.string(),
  comparator: z.string().optional(),
  errorThreshold: z.string().optional(),
  actualValue: z.string().optional(),
});

const gateConditionsSchema = z.object({
  projectStatus: z.object({ status: z.string(), conditions: z.array(gateConditionSchema).optional() }),
});

const ruleSchema = z.object({
  rule: z.object({
    key: z.string(),
    name: z.string(),
    htmlDesc: z.string().optional(),
    mdDesc: z.string().optional(),
    descriptionSections: z.array(z.object({ key: z.string().optional(), content: z.string() })).optional(),
  }),
});

export type SonarIssue = z.infer<typeof issueSchema>;
export type SonarHotspot = z.infer<typeof hotspotSchema>;

export interface FileCoverage {
  path: string;
  coverage: number | null;
  uncoveredLines: number | null;
}

export interface ProjectMeasures {
  bugs: number | null;
  vulnerabilities: number | null;
  codeSmells: number | null;
  hotspots: number | null;
  coverage: number | null;
}

export type GateStatus = "OK" | "ERROR" | "NONE";

/** One failing quality gate condition, e.g. `new_coverage` 18.2 `LT` 80. */
export interface GateCondition {
  metricKey: string;
  /** `LT` or `GT` (the condition fails when the actual value is less / greater than the threshold). */
  comparator: string;
  threshold: string;
  actual: string;
}

const COMPARATOR_SIGNS: Readonly<Record<string, string>> = { LT: "<", GT: ">", EQ: "=", NE: "!=" };

/** `new_coverage 18.2 < 80`: the metric, its actual value and the threshold it failed against. */
export function formatCondition(c: GateCondition): string {
  const sign = COMPARATOR_SIGNS[c.comparator.toUpperCase()] ?? c.comparator;
  return `${c.metricKey} ${c.actual} ${sign} ${c.threshold}`;
}

/** An issue's current state from `api/issues/search?issues=<key>`. */
export interface IssueState {
  key: string;
  /** False once SonarQube resolved or closed it. */
  open: boolean;
  status?: string;
  message?: string;
  line?: number;
  textRange?: { startLine: number; endLine: number };
  updateDate?: string;
}

/** The latest analysis of the project's main branch. */
export interface AnalysisInfo {
  key: string;
  date: string;
  revision?: string;
}

const CLOSED_STATUSES: ReadonlySet<string> = new Set(["CLOSED", "RESOLVED", "FIXED", "ACCEPTED", "FALSE_POSITIVE", "WONTFIX"]);

/** Open means no resolution and a status that isn't closed (`issueStatus` is the newer field). */
export function isOpenIssue(issue: { status?: string; issueStatus?: string; resolution?: string }): boolean {
  if (issue.resolution !== undefined && issue.resolution !== "") return false;
  return !CLOSED_STATUSES.has((issue.issueStatus ?? issue.status ?? "OPEN").toUpperCase());
}

export interface RuleDetails {
  key: string;
  name: string;
  description: string;
}

// ---- helpers ----

/** Drop every trailing `/` (a loop, not a regex, to avoid backtracking). */
export function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charAt(end - 1) === "/") end--;
  return s.slice(0, end);
}

/** Trim each line, drop empty lines and join with `\n` (collapses blank lines and edge whitespace). */
function tidyLines(text: string): string {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

/** `project:path/to/file.py` → `path/to/file.py` (everything up to the first `:` is dropped). */
export function filePathOf(componentKey: string): string {
  const i = componentKey.indexOf(":");
  return i === -1 ? componentKey : componentKey.slice(i + 1);
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

/** HTML → plain text: drop tags, decode common entities, collapse whitespace. */
export function stripHtml(html: string): string {
  const text = html
    .replace(/<(br|\/p|\/li|\/h\d|\/pre|\/div)[^>]*>/gi, "\n")
    .replace(/<[^<>]*>/g, "")
    .replace(/&(#39|amp|lt|gt|quot|apos|nbsp);/g, (_m, name: string) => ENTITIES[name] ?? "")
    .replace(/[ \t]+/g, " ");
  return tidyLines(text);
}

function measureNumber(measures: ReadonlyArray<z.infer<typeof measureSchema>>, metric: string): number | null {
  const value = measures.find((m) => m.metric === metric)?.value;
  if (value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type Params = Record<string, string | number | undefined>;

export class SonarClient {
  private readonly baseUrl: string;
  private readonly fetchFn: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly token: string | undefined;

  constructor(baseUrl: string, token?: string, opts: SonarClientOptions = {}) {
    this.baseUrl = trimTrailingSlashes(baseUrl);
    this.token = token && token.length > 0 ? token : undefined;
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.sleep = opts.sleep ?? defaultSleep;
    if (!this.token) {
      (opts.warn ?? console.warn)("SONAR_TOKEN is empty: sending anonymous SonarQube requests (public projects only)");
    }
  }

  private url(path: string, params: Params): string {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) qs.set(k, String(v));
    return `${this.baseUrl}${path}?${qs.toString()}`;
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    return headers;
  }

  /** GET with retries; parses the body with `schema`. */
  async get<T>(path: string, params: Params, schema: z.ZodType<T>): Promise<T> {
    const url = this.url(path, params);
    let reason = "";
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
      if (attempt > 0) await this.sleep(RETRY_DELAYS_MS[attempt - 1] ?? 0);
      let res: Response;
      try {
        res = await this.fetchFn(url, { headers: this.headers(), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      } catch (err) {
        reason = err instanceof Error ? err.message : String(err);
        continue;
      }
      if (res.ok) return schema.parse(await res.json());
      if (!isRetryableStatus(res.status)) throw new SonarApiError(url, res.status);
      reason = `HTTP ${res.status}`;
    }
    throw new SonarUnavailableError(url, reason);
  }

  /** Fetch every page: `p = 1..` until `p * ps >= total`. */
  private async paged<P, I>(
    path: string,
    params: Params,
    pageSize: number,
    schema: z.ZodType<P>,
    pick: (page: P) => { items: I[]; total: number },
  ): Promise<I[]> {
    const out: I[] = [];
    for (let p = 1; ; p++) {
      const { items, total } = pick(await this.get(path, { ...params, ps: pageSize, p }, schema));
      out.push(...items);
      if (p * pageSize >= total || items.length === 0) return out;
    }
  }

  /** Open issues; `inNewCodePeriod` keeps only the new ones (on a PR: the ones the PR adds). */
  searchIssues(opts: { projectKey: string; pullRequest?: string | number; inNewCodePeriod?: boolean }): Promise<SonarIssue[]> {
    const pageSize = opts.pullRequest === undefined ? PAGE_SIZE : PR_PAGE_SIZE;
    const params = {
      componentKeys: opts.projectKey,
      pullRequest: opts.pullRequest,
      resolved: "false",
      inNewCodePeriod: opts.inNewCodePeriod ? "true" : undefined,
    };
    return this.paged("/api/issues/search", params, pageSize, issuesPageSchema, (page) => ({
      items: page.issues,
      total: page.paging?.total ?? page.total ?? 0,
    }));
  }

  searchHotspots(projectKey: string): Promise<SonarHotspot[]> {
    const params = { projectKey, status: "TO_REVIEW" };
    return this.paged("/api/hotspots/search", params, PAGE_SIZE, hotspotsPageSchema, (page) => ({
      items: page.hotspots,
      total: page.paging.total,
    }));
  }

  async fileCoverage(projectKey: string): Promise<FileCoverage[]> {
    const params = { component: projectKey, metricKeys: "coverage,uncovered_lines", qualifiers: "FIL" };
    const components = await this.paged("/api/measures/component_tree", params, PAGE_SIZE, treePageSchema, (page) => ({
      items: page.components,
      total: page.paging.total,
    }));
    return components.map((c) => ({
      path: filePathOf(c.key),
      coverage: measureNumber(c.measures, "coverage"),
      uncoveredLines: measureNumber(c.measures, "uncovered_lines"),
    }));
  }

  async projectMeasures(projectKey: string): Promise<ProjectMeasures> {
    const metricKeys = "bugs,vulnerabilities,code_smells,coverage,security_hotspots";
    const { component } = await this.get("/api/measures/component", { component: projectKey, metricKeys }, componentSchema);
    return {
      bugs: measureNumber(component.measures, "bugs"),
      vulnerabilities: measureNumber(component.measures, "vulnerabilities"),
      codeSmells: measureNumber(component.measures, "code_smells"),
      hotspots: measureNumber(component.measures, "security_hotspots"),
      coverage: measureNumber(component.measures, "coverage"),
    };
  }

  async qualityGate(opts: { projectKey: string; pullRequest?: string | number }): Promise<GateStatus> {
    const params = { projectKey: opts.projectKey, pullRequest: opts.pullRequest };
    const { projectStatus } = await this.get("/api/qualitygates/project_status", params, gateSchema);
    if (projectStatus.status === "OK" || projectStatus.status === "ERROR") return projectStatus.status;
    return "NONE";
  }

  /** The quality gate conditions in ERROR (`api/qualitygates/project_status`), on a PR when `pullRequest` is set. */
  async failedConditions(opts: { projectKey: string; pullRequest?: string | number }): Promise<GateCondition[]> {
    const params = { projectKey: opts.projectKey, pullRequest: opts.pullRequest };
    const { projectStatus } = await this.get("/api/qualitygates/project_status", params, gateConditionsSchema);
    return (projectStatus.conditions ?? [])
      .filter((c) => c.status === "ERROR")
      .map((c) => ({
        metricKey: c.metricKey,
        comparator: c.comparator ?? "",
        threshold: c.errorThreshold ?? "?",
        actual: c.actualValue ?? "?",
      }));
  }

  /** The issue's current status, line and message; null when SonarQube no longer knows the key. */
  async refreshIssue(key: string): Promise<IssueState | null> {
    const { issues } = await this.get("/api/issues/search", { issues: key }, issueStatusPageSchema);
    const found = issues.find((i) => i.key === key);
    if (!found) return null;
    const state: IssueState = { key, open: isOpenIssue(found) };
    const status = found.issueStatus ?? found.status;
    if (status !== undefined) state.status = status;
    if (found.message !== undefined) state.message = found.message;
    if (found.line !== undefined) state.line = found.line;
    if (found.textRange !== undefined) state.textRange = found.textRange;
    if (found.updateDate !== undefined) state.updateDate = found.updateDate;
    return state;
  }

  /** The newest analysis of the project's main branch (`api/project_analyses/search`), or null when there is none. */
  async lastAnalysis(projectKey: string): Promise<AnalysisInfo | null> {
    const { analyses } = await this.get("/api/project_analyses/search", { project: projectKey, ps: 1 }, analysesSchema);
    const first = analyses[0];
    if (!first) return null;
    return first.revision === undefined ? { key: first.key, date: first.date } : { key: first.key, date: first.date, revision: first.revision };
  }

  async ruleDetails(key: string, organization: string): Promise<RuleDetails> {
    const { rule } = await this.get("/api/rules/show", { key, organization }, ruleSchema);
    const html = rule.htmlDesc ?? rule.descriptionSections?.map((s) => s.content).join("\n") ?? rule.mdDesc ?? "";
    return { key: rule.key, name: rule.name, description: stripHtml(html) };
  }

  /** `api/authentication/validate`: whether SonarQube accepts the token (false when there is none). */
  async validateToken(): Promise<boolean> {
    if (!this.token) return false;
    const { valid } = await this.get("/api/authentication/validate", {}, validateSchema);
    return valid;
  }
}

const validateSchema = z.object({ valid: z.boolean() });
