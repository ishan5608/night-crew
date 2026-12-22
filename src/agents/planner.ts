/**
 * Planner (SPEC 5.2): orders the queue (pure code) and writes a fix brief per item with an Omega agent.
 * Two invalid model outputs (a model error after retries counts as one) fall back to the template brief.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import type { CrewConfig } from "../lib/config.js";
import type { RunLog } from "../lib/log.js";
import { callStructured, defaultProviderFromModel, recordUsage, type ProviderFromModel, type UsageCrew } from "../lib/omega.js";
import type { Brief, ItemKind, ItemState, WorkItem } from "../lib/types.js";
import { briefFromTemplate, findingLines, renderBrief, severalFindings } from "./builder.js";
import { matchesAny, originOf } from "./scout.js";

export const PLANNER_DESCRIPTION = "Orders the queue and writes a fix brief per item";
export const CONTEXT_LINES = 30;
/** Lines shown for an item without a line range (coverage items). */
export const HEAD_LINES = 60;
export const MAX_PLAN_TRIES = 2;

// ---- ordering ----

const KIND_ORDER: readonly ItemKind[] = ["security", "hotspot", "bug", "complexity", "coverage", "smell"];

/** Blocker and high first; unknown severity sits with major/medium. */
const SEVERITY_RANK: Readonly<Record<string, number>> = {
  BLOCKER: 0,
  CRITICAL: 1,
  HIGH: 1,
  MAJOR: 2,
  MEDIUM: 2,
  MINOR: 3,
  LOW: 3,
  INFO: 4,
};

function severityRank(severity: string | undefined): number {
  return severity === undefined ? 2 : (SEVERITY_RANK[severity.toUpperCase()] ?? 2);
}

/** SPEC 5.2 ordering: kind, then severity, then fan-in (more importers first), then id. Returns a new array. */
export function prioritize(items: readonly WorkItem[], fanIn: ReadonlyMap<string, number>): WorkItem[] {
  return [...items].sort(
    (a, b) =>
      KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
      severityRank(a.severity) - severityRank(b.severity) ||
      (fanIn.get(b.file) ?? 0) - (fanIn.get(a.file) ?? 0) ||
      a.id.localeCompare(b.id),
  );
}

// ---- fan-in ----

const SKIP_DIRS = new Set(["node_modules", "__pycache__", "venv"]);

/** Every `.py` file under `dir`, relative and with `/`, skipping hidden folders, virtualenvs and caches. */
export function listPyFiles(dir: string): string[] {
  const root = resolve(dir);
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith(".") && !SKIP_DIRS.has(entry.name)) walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".py")) {
        out.push(relative(root, full).split(sep).join("/"));
      }
    }
  };
  walk(root);
  return out.sort((a, b) => a.localeCompare(b));
}

/** `boltons/strutils.py` → `boltons.strutils`; a package's `__init__.py` is the package. */
export function moduleName(file: string): string {
  const noExt = file.endsWith(".py") ? file.slice(0, -3) : file;
  const mod = noExt.endsWith("/__init__") ? noExt.slice(0, -"/__init__".length) : noExt;
  return mod.split("/").join(".");
}

function firstWord(part: string): string {
  return part.trim().split(" ")[0] ?? "";
}

/** `from ..x import` inside `a/b/c.py` → `a.x`. */
function resolveRelative(base: string, file: string): string {
  let dots = 0;
  while (base.charAt(dots) === ".") dots++;
  if (dots === 0) return base;
  const pkg = dirname(file).split("/").filter((p) => p !== "" && p !== ".");
  const parent = pkg.slice(0, Math.max(0, pkg.length - (dots - 1)));
  const rest = base.slice(dots);
  return [...parent, ...(rest === "" ? [] : [rest])].join(".");
}

function fromImports(rest: string, file: string): string[] {
  const at = rest.indexOf(" import ");
  if (at === -1) return [];
  const base = resolveRelative(rest.slice(0, at).trim(), file);
  const names = rest
    .slice(at + " import ".length)
    .replace("(", "")
    .replace(")", "")
    .split(",")
    .map(firstWord)
    .filter((n) => n !== "" && n !== "*" && n !== "\\");
  return [...(base === "" ? [] : [base]), ...names.map((n) => (base === "" ? n : `${base}.${n}`))];
}

/** Module names a Python file imports, from `import x` and `from x import y` lines (simple text scan). */
export function importsOf(text: string, file: string): Set<string> {
  const found = new Set<string>();
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("import ")) {
      for (const part of line.slice("import ".length).split(",")) found.add(firstWord(part));
    } else if (line.startsWith("from ")) {
      for (const mod of fromImports(line.slice("from ".length), file)) found.add(mod);
    }
  }
  found.delete("");
  return found;
}

/**
 * For each target `.py` file, how many other target files import its module. Read once per scan: the crew
 * recomputes it after each Scout scan and keeps the map until the next one.
 */
export function computeFanIn(targetDir: string, files: readonly string[] = listPyFiles(targetDir)): Map<string, number> {
  const byModule = new Map(files.map((f) => [moduleName(f), f] as const));
  const counts = new Map<string, number>(files.map((f) => [f, 0]));
  for (const importer of files) {
    let text: string;
    try {
      text = readFileSync(join(targetDir, importer), "utf8");
    } catch {
      continue;
    }
    for (const mod of importsOf(text, importer)) {
      const target = byModule.get(mod);
      if (target !== undefined && target !== importer) counts.set(target, (counts.get(target) ?? 0) + 1);
    }
  }
  return counts;
}

// ---- brief ----

/** Model strings become single lines, so they can't add or fake a line (such as `Allowed files:`) in the brief. */
const oneLine = z
  .string()
  .transform((s) => s.split(/\s/).filter((w) => w !== "").join(" "))
  .pipe(z.string().min(1));

export const plannerOutputSchema = z.object({
  title: oneLine,
  do: oneLine,
  dont: z.array(oneLine),
  doneWhen: oneLine,
  allowedFiles: z.array(z.string().min(1)).min(1),
});

export type PlannerOutput = z.infer<typeof plannerOutputSchema>;

/** Why a model's `allowedFiles` isn't a subset of what the item's kind allows; null when it is. */
export function allowedFilesProblem(files: readonly string[], allowed: readonly string[]): string | null {
  const bad = files.filter((f) => {
    const unsafe = f.includes(",") || f.trim() !== f || f.includes(" ") || f.split("/").includes("..");
    return unsafe || !matchesAny(f, allowed);
  });
  return bad.length === 0 ? null : `allowedFiles outside ${allowed.join(", ")}: ${bad.join(", ")}`;
}

/** Numbered source lines: 30 either side of the item's lines, or the first 60 lines without a range. */
export function codeExcerpt(text: string, lines?: [number, number]): string {
  const all = text.split("\n");
  const from = lines ? Math.max(1, lines[0] - CONTEXT_LINES) : 1;
  const to = Math.min(all.length, lines ? lines[1] + CONTEXT_LINES : HEAD_LINES);
  const out: string[] = [];
  for (let n = from; n <= to; n++) out.push(`${n}: ${all[n - 1] ?? ""}`);
  return out.join("\n");
}

export const PLANNER_INSTRUCTIONS = [
  "You write a short, precise fix brief for a coding agent that fixes one item in a Python repository: one SonarQube finding, or a",
  "few findings of the same rule in the same file.",
  "Answer with one JSON object only, no prose and no code fences:",
  '{"title": string, "do": string, "dont": string[], "doneWhen": string, "allowedFiles": string[]}.',
  "Start from the template brief and make `do` specific to the code shown (name the function, say what to change).",
  "`do` covers only what SonarQube reported, at the reported lines, and never asks for something the constraints forbid.",
  "When the item lists several findings, `do` must cover all of them: name every listed line and say what to change there. Never leave one out.",
  "Before you write `do`, check the rule's usual fix against the code shown. It can change behaviour, for example when an operator",
  "would be defined through itself, a loop changes what it iterates over, a statement updates an object in place, or the name is a",
  "public parameter. Then say so in `do`, and ask for an equivalent change that resolves the finding and keeps behaviour.",
  "Keep behaviour identical. `allowedFiles` must only list files from the allowed set you are given.",
  "Never ask the agent to commit, push or create branches.",
  "The brief always keeps the template's line budget and its rule against copying code blocks between functions; plan a change that fits both.",
].join("\n");

/** What the Planner model reads: item facts, rule text, the template brief, the constraints and the code. */
export function plannerInput(item: WorkItem, template: Brief, constraints: readonly string[], code: string): string {
  const several = severalFindings(item);
  const message = several
    ? [`SonarQube findings (\`do\` must cover all ${several.length}):`, ...findingLines(several)]
    : [`SonarQube message: ${item.message ?? "(none)"}`];
  const facts = [
    `Item: ${item.id} (${item.kind})`,
    `Rule: ${item.rule ?? "(none)"}${item.severity ? `, severity ${item.severity}` : ""}`,
    ...message,
    `File: ${item.file}${item.lines ? `, lines ${item.lines[0]}-${item.lines[1]}` : ""}`,
  ];
  return [
    ...facts,
    "",
    "Rule details:",
    template.ruleSummary ?? "(none)",
    "",
    "Template brief:",
    renderBrief(template, []).trimEnd(),
    "",
    `Allowed files (allowedFiles must be a subset): ${template.allowedFiles.join(", ")}`,
    "",
    "Constraints (copied into the brief as they are):",
    ...(constraints.length > 0 ? constraints.map((c) => `- ${c}`) : ["(none)"]),
    "",
    `Code from ${item.file}:`,
    code,
  ].join("\n");
}

export interface PlannerItems {
  get(id: string): WorkItem | undefined;
  upsert(item: WorkItem): WorkItem;
  transition(id: string, to: ItemState, note?: string): WorkItem;
}

export interface PlannerOptions {
  config: CrewConfig;
  items: PlannerItems;
  crew?: UsageCrew;
  /** Night Crew's `state/` folder; made absolute. */
  stateDir: string;
  log?: RunLog;
  /** Rule text from `api/rules/show` (`ruleTextLookup`); the SonarQube message is used when absent or failing. */
  ruleText?: (rule: string) => Promise<string>;
  providerFromModel?: ProviderFromModel;
  /** False once the run's model-call cap is reached: the Planner then uses the template brief without asking. */
  modelAllowed?: () => boolean;
}

export interface PlanResult {
  brief: Brief;
  fallback: boolean;
  path: string;
}

type Attempt = { brief: Brief } | { error: string };

export class Planner {
  private readonly config: CrewConfig;
  private readonly items: PlannerItems;
  private readonly crew: UsageCrew | undefined;
  private readonly stateDir: string;
  private readonly log: RunLog | undefined;
  private readonly ruleText: ((rule: string) => Promise<string>) | undefined;
  private readonly providerFromModel: ProviderFromModel;
  private readonly modelAllowed: () => boolean;

  constructor(opts: PlannerOptions) {
    this.modelAllowed = opts.modelAllowed ?? (() => true);
    this.config = opts.config;
    this.items = opts.items;
    this.crew = opts.crew;
    this.stateDir = resolve(opts.stateDir);
    this.log = opts.log;
    this.ruleText = opts.ruleText;
    this.providerFromModel = opts.providerFromModel ?? defaultProviderFromModel;
  }

  briefPath(id: string): string {
    return join(this.stateDir, "briefs", `${id}.md`);
  }

  /** QUEUED → PLANNED: write the brief, then move the item. Other states are left alone. */
  async plan(id: string): Promise<WorkItem> {
    const item = this.mustGet(id);
    if (item.state !== "QUEUED") return item;
    const res = await this.writeBrief(item);
    return this.items.transition(id, "PLANNED", res.fallback ? "template brief" : "model brief");
  }

  /** Ask the model for a brief (two tries), fall back to the template, and write `state/briefs/<id>.md`. */
  async writeBrief(item: WorkItem): Promise<PlanResult> {
    const template = briefFromTemplate(item, await this.ruleSummary(item), this.config.testDir, this.config.maxChangedLines);
    const input = plannerInput(item, template, this.config.briefConstraints, this.code(item));
    const errors: string[] = [];
    let brief: Brief | null = null;
    let tokens = 0;
    for (let i = 0; i < MAX_PLAN_TRIES && brief === null && this.modelAllowed(); i++) {
      const retry = errors.length > 0 ? `\n\nYour previous answer was invalid (${errors.at(-1) ?? ""}). Answer again with the JSON object only.` : "";
      const attempt = await this.askModel(`${input}${retry}`, template);
      tokens += attempt.tokens;
      if ("brief" in attempt.result) brief = attempt.result.brief;
      else errors.push(attempt.result.error);
    }
    recordUsage(this.items, this.crew, item.id, errors.length + (brief ? 1 : 0), tokens);
    const fallback = brief === null;
    if (fallback) {
      const capped = errors.length < MAX_PLAN_TRIES;
      const why = capped ? "Model call cap reached" : `Planner gave ${errors.length} invalid answers`;
      this.emit("plan_fallback", item, `${why}; using the template brief.`, { reasons: capped ? [...errors, "model call cap reached"] : errors });
    }
    const final = brief ?? template;
    const path = this.briefPath(item.id);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, renderBrief(final, this.config.briefConstraints));
    const origin = originOf(item);
    this.emit("plan_written", item, `Brief written for ${item.id} (${fallback ? "template" : "model"})${origin ? `, ${origin}` : ""}.`, {
      source: fallback ? "template" : "model",
      allowedFiles: final.allowedFiles,
    });
    return { brief: final, fallback, path };
  }

  private async askModel(input: string, template: Brief): Promise<{ result: Attempt; tokens: number }> {
    const spec = { id: "planner", description: PLANNER_DESCRIPTION, instructions: PLANNER_INSTRUCTIONS, model: this.config.models.planner };
    const res = await callStructured(spec, input, plannerOutputSchema, this.providerFromModel);
    if (!res.ok) return { result: { error: res.error }, tokens: res.tokens };
    const problem = allowedFilesProblem(res.value.allowedFiles, template.allowedFiles);
    if (problem !== null) return { result: { error: problem }, tokens: res.tokens };
    const { title, dont, doneWhen, allowedFiles } = res.value;
    return { result: { brief: { ...template, title, do: res.value.do, dont, doneWhen, allowedFiles } }, tokens: res.tokens };
  }

  private code(item: WorkItem): string {
    try {
      return codeExcerpt(readFileSync(join(this.config.targetDir, item.file), "utf8"), item.lines);
    } catch {
      return "(file not readable)";
    }
  }

  private async ruleSummary(item: WorkItem): Promise<string> {
    if (item.rule === undefined || this.ruleText === undefined) return item.message ?? "";
    try {
      return await this.ruleText(item.rule);
    } catch {
      return item.message ?? "";
    }
  }

  private mustGet(id: string): WorkItem {
    const item = this.items.get(id);
    if (!item) throw new Error(`unknown item ${id}`);
    return item;
  }

  private emit(event: string, item: WorkItem, msg: string, data?: Record<string, unknown>): void {
    this.log?.event("planner", event, msg, { item: item.id, attempt: item.attempts + 1, ...(data ? { data } : {}) });
  }
}
