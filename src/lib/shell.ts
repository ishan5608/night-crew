/**
 * The front page (`index.html`): a terminal session about one night. It reads `runs/<id>/REPLAY.html` for the night's
 * items and events, `runs/<id>/metrics.jsonl` for the gate, and the plug run's `run.log.jsonl` for the scene where the
 * crew is killed. It never reads `state/`. What runs inside the page is in `shellpage.ts`.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { escapeHtml } from "./html.js";
import { readEvents, readMetrics } from "./log.js";
import { mask } from "./mask.js";
import { jsonForScript, REPLAY_HTML, safeUrl, SKY_CSS, SKY_PHONE_CSS, skyParts } from "./replay.js";
import type { ReplayData } from "./replaypage.js";
import {
  aboutRows, helpShortRows, noScriptRows, rowText, SHELL_FUNCTIONS, skyHeadline, skyHint,
  type Part, type PlugLine, type PlugScene, type Row, type ShellData, type ShellLinks,
} from "./shellpage.js";
import { BASE_CSS, statusBarHtml, THEME } from "./theme.js";
import type { LogEvent } from "./types.js";

export const SHELL_HTML = "index.html";
/** The fixes of the night that broke callers, and the PR that repaired them (README, "What went wrong"). */
export const MISTAKES = { ids: ["NC-013", "NC-004"], repair: "https://github.com/ishan5608/boltons-nightcrew/pull/146" } as const;
export const SONAR_LINK = "https://sonarcloud.io/summary/overall?id=ishan5608_night-crew";

/** The video and the code, from `siteLinks` in the config, as in the replay and the report; empty when not set. */
export interface SiteLinks {
  video?: string;
  code?: string;
}
/** At most this many lines of the plug run before the restart. */
const BEFORE_LINES = 10;

// ---- reading ----

const point = z.tuple([z.number(), z.number()]);
const replaySchema = z.object({
  runId: z.string(),
  zone: z.string(),
  offset: z.number(),
  start: z.string(),
  end: z.string(),
  length: z.number(),
  events: z.array(z.object({ t: z.number(), agent: z.enum(["crew", "scout", "planner", "builder", "gatekeeper", "reporter"]), item: z.string().optional(), event: z.string(), text: z.string() })),
  items: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      file: z.string(),
      end: z.object({ kind: z.enum(["merged", "skipped", "person", "fixed"]), t: z.number(), pr: z.number().optional(), url: z.string().optional(), text: z.string() }).optional(),
    }),
  ),
  issues: z.array(point),
  costs: z.array(point),
  restarts: z.array(z.number()),
  idle: z.array(point),
  over: z.number().optional(),
});

const DATA_START = '<script type="application/json" id="data">';

/** The data inside a replay page, checked. Throws with a clear message when the page or its data is missing. */
export function readReplayData(runDir: string): ReplayData {
  const path = join(runDir, REPLAY_HTML);
  if (!existsSync(path)) throw new Error(`${path} is missing: write it with npm run replay -- <run-id>`);
  const html = readFileSync(path, "utf8");
  const from = html.indexOf(DATA_START);
  const to = from === -1 ? -1 : html.indexOf("</script>", from);
  if (to === -1) throw new Error(`${path} has no replay data`);
  const parsed = replaySchema.safeParse(JSON.parse(html.slice(from + DATA_START.length, to)));
  if (!parsed.success) throw new Error(`${path} has replay data in an unknown shape: ${parsed.error.issues[0]?.message ?? ""}`);
  return parsed.data as ReplayData;
}

const byTime = (a: LogEvent, b: LogEvent): number => Date.parse(a.ts) - Date.parse(b.ts);

function plugLine(e: LogEvent, env: NodeJS.ProcessEnv): PlugLine {
  return { time: e.ts.slice(11, 19), agent: e.agent, item: e.item ?? "------", text: mask(e.msg, env), event: e.event };
}

/** `December 23`, from the date in an ISO timestamp. */
export function dayText(ts: string): string {
  return new Intl.DateTimeFormat("en-US", { day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(`${ts.slice(0, 10)}T12:00:00Z`));
}

function timesText(n: number): string {
  if (n === 1) return "once";
  return n === 2 ? "twice" : `${n} times`;
}

/** What became of the resumed item after the scene, from the log: only when it was given up. */
export function laterWords(events: readonly LogEvent[], item: string | undefined): string | undefined {
  if (item === undefined) return undefined;
  const own = events.filter((e) => e.item === item);
  if (!own.some((e) => e.event === "skipped")) return undefined;
  const sonar = own.filter((e) => e.event === "gate_fail" && e.msg.includes("SonarQube")).length;
  return sonar === 0 ? `${item} itself was given up later.` : `${item} itself was given up later: SonarQube said no ${timesText(sonar)}.`;
}

/** The scene: the plug run's lines before the restart, and after it up to the next Tirion run. Throws without a restart. */
export function plugScene(all: readonly LogEvent[], env: NodeJS.ProcessEnv = process.env): PlugScene {
  const events = [...all].sort(byTime);
  const start = Math.max(0, events.findIndex((e) => e.event === "run_start"));
  const restart = events.findIndex((e, i) => i > start && e.event === "restart_detected");
  if (restart === -1) throw new Error(`the plug run ${events[0]?.run ?? ""} has no restart in its log (no restart_detected after run_start)`);
  const tirion = events.findIndex((e, i) => i > restart && e.event === "tirion_start");
  const after = events.slice(restart, tirion === -1 ? undefined : tirion + 1);
  const later = laterWords(events, after.find((e) => e.event === "resume")?.item);
  return {
    date: dayText(events[start]?.ts ?? ""),
    before: events.slice(start, restart).slice(-BEFORE_LINES).map((e) => plugLine(e, env)),
    after: after.map((e) => plugLine(e, env)),
    ...(later === undefined ? {} : { later: mask(later, env) }),
  };
}

/** The quality gate on main at the end of the night, from its last metrics line. */
export function gateOf(runDir: string): string {
  const last = readMetrics(runDir).at(-1)?.qualityGate;
  if (last === "OK") return "passed";
  return last === "ERROR" ? "failed" : "unknown";
}

export function linksOf(runId: string, site: SiteLinks = {}): ShellLinks {
  const run = `runs/${encodeURIComponent(runId)}`;
  return { replay: `${run}/${REPLAY_HTML}`, report: `${run}/MORNING_REPORT.html`, fulllog: `${run}/run.log`, video: safeUrl(site.video) ?? "", code: safeUrl(site.code) ?? "", sonar: SONAR_LINK };
}

export interface Night {
  data: ShellData;
  /** The replay's own data, for the sky. */
  replay: ReplayData;
}

/** Everything the page needs. Reads only; throws with a clear message when a folder, the replay or the restart is missing. */
export function readNight(runDir: string, plugDir: string, env: NodeJS.ProcessEnv = process.env, site: SiteLinks = {}): Night {
  if (!existsSync(runDir)) throw new Error(`there is no run folder ${runDir}`);
  if (!existsSync(join(plugDir, "run.log.jsonl"))) throw new Error(`there is no run log in ${plugDir}`);
  const replay = readReplayData(runDir);
  const first = replay.issues[0]?.[1];
  const last = replay.issues.at(-1)?.[1];
  const data: ShellData = {
    runId: replay.runId,
    day: new Date(Date.parse(replay.start) + replay.offset * 60_000).toISOString().slice(0, 10),
    start: replay.start,
    offset: replay.offset,
    length: replay.length,
    events: replay.events,
    items: replay.items,
    open: first === undefined || last === undefined ? null : [first, last],
    restarts: replay.restarts.length,
    gate: gateOf(runDir),
    links: linksOf(replay.runId, site),
    mistakes: { ids: [...MISTAKES.ids], repair: MISTAKES.repair },
    plug: plugScene(readEvents(plugDir), env),
  };
  return { data, replay };
}

// ---- the page ----

const T = THEME;

const CSS = `${BASE_CSS}${SKY_CSS}
html,body{height:100%}body{overflow:hidden}
main{display:flex;flex-direction:column;height:100%;padding-bottom:1.8rem}
#scrollback{flex:1;min-height:0;overflow-y:auto;padding:1rem 1rem .4rem;overflow-wrap:anywhere;transition:opacity .15s}
.block{margin:0 0 1.2rem;transition:opacity .15s}.block>*{max-width:120ch}.block>#sky{max-width:none}[data-js] .nojs{display:none}
@media(min-width:800px){.row.cut{white-space:pre;overflow:hidden;text-overflow:ellipsis}}
.row{white-space:pre-wrap;min-height:1.55em}.cmd .ps1,#prompt .ps1{color:${T.cyan}}
.r-quiet{color:${T.slate}}.r-good{color:${T.cyan}}.r-wait{color:${T.amber}}.r-broke{color:${T.coral}}.r-link{color:${T.blue}}.r-command{color:${T.blue}}
.big{font-size:1.87rem;font-weight:700;letter-spacing:.3em;line-height:1.3}.large{font-size:1.2rem}
.row button{padding:0;border:0;background:none;color:${T.blue};text-decoration:underline;text-underline-offset:.2em;white-space:pre-wrap;text-align:left}
.row button.r-broke{color:${T.coral}}.row button:hover{background:${T.raised}}
#sky{height:34vh;min-height:220px;margin:.8rem 0 .4rem;padding:0}#field{position:absolute;inset:1.2rem 1.2rem 1.8rem}.hours{left:1.2rem;right:1.2rem}
#sky-info{min-height:3.1em}
#chips{display:flex;gap:.5rem;padding:.3rem 1rem;overflow-x:auto;white-space:nowrap;min-height:2.4rem}
#chips button{flex:none;color:${T.blue}}#chips .r-broke{color:${T.coral};border-color:${T.coral}}
#prompt{position:relative;display:flex;align-items:center;gap:1ch;padding:.4rem 1rem .5rem;border-top:1px solid ${T.line}}
.field{position:relative;flex:1;min-width:0}
#input{width:100%;padding:0;border:0;background:none;color:${T.text};caret-color:transparent;outline:none}
#mirror{position:absolute;inset:0;pointer-events:none;white-space:pre;overflow:hidden}#typed{visibility:hidden}#ghost{color:${T.slate}}
#prompt:focus-within{outline:2px solid ${T.cyan};outline-offset:-2px}
.said{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
body.dark #scrollback>:not(.lit),body.dark #sky-block,body.dark .status{opacity:.06}
body.dead #prompt{border-color:${T.coral}}body.dead #prompt .ps1{color:${T.coral}}body.dead .cursor{background:${T.coral};animation:none}
@media(max-width:800px){main{padding-bottom:40px}#scrollback{padding:.8rem .8rem .4rem}#chips{padding:.3rem .8rem}#chips button{min-height:40px}#prompt{padding:.4rem .8rem}.big{letter-spacing:.15em}${SKY_PHONE_CSS}}
@media(prefers-reduced-motion:reduce){#scrollback,.block{transition:none}}
`;

function partHtml(p: Part): string {
  const e = escapeHtml;
  const cls = `r-${p.role}${p.size === undefined ? "" : ` ${p.size}`}`;
  if (p.run !== undefined) return `<button type="button" class="${cls}" data-run="${e(p.run)}">${e(p.text)}</button>`;
  if (p.href !== undefined) return `<a class="${cls}" href="${e(p.href)}" target="_blank" rel="noopener">${e(p.text)}</a>`;
  return `<span class="${cls}">${e(p.text)}</span>`;
}

export function rowsHtml(rows: readonly Row[]): string {
  const head = (r: Row): string => (r[0]?.cut === true ? `<p class="row cut" title="${escapeHtml(rowText(r))}">` : `<p class="row">`);
  return rows.map((r) => `${head(r)}${r.map(partHtml).join("")}</p>`).join("");
}

function blockHtml(command: string, body: string, id?: string): string {
  return `<section class="block"${id === undefined ? "" : ` id="${id}"`}><p class="cmd"><span class="ps1">you@night-crew:~$</span><span> ${escapeHtml(command)}</span></p>${body}</section>`;
}

function skyBlockHtml(data: ShellData, replay: ReplayData): string {
  const { restarts, field, hours } = skyParts(replay);
  const sky = `<section class="panel" id="sky" aria-label="Every merge and every item given up, by time"><h2 id="sky-title">sky</h2>${restarts}${field}${hours}</section>`;
  return blockHtml(`sky ${data.day}`, `${rowsHtml([skyHeadline(data)])}${sky}<p class="row r-quiet" id="sky-info">${escapeHtml(skyHint())}</p>`, "sky-block");
}

function promptHtml(): string {
  return [
    `<div id="chips" class="js" aria-label="Commands to try"></div>`,
    `<div id="prompt" class="js"><label class="ps1" for="input">you@night-crew:~$</label><span class="field">`,
    `<input id="input" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go" aria-label="Command">`,
    `<span id="mirror" aria-hidden="true"><span id="typed"></span><span class="cursor"></span><span id="ghost"></span></span></span></div>`,
  ].join("");
}

/** The functions' source; `__name` is a helper that tsx's compiler calls inside them. */
function pageScript(): string {
  return ["const __name = (f) => f;", ...SHELL_FUNCTIONS.map(String), "startShell(document, window);"].join("\n");
}

const DESCRIPTION = "Night Crew: five AI agents that fix SonarQube findings while you sleep, one small pull request at a time.";

/** The whole page, with the three commands that have already run: they show without JavaScript too. */
export function shellHtml({ data, replay }: Night): string {
  const e = escapeHtml;
  const windows = [
    { name: "1:shell", href: SHELL_HTML, current: true },
    { name: "2:replay", href: data.links.replay },
    { name: "3:report", href: data.links.report },
    { name: "4:log", href: data.links.fulllog },
    { name: "5:video", href: data.links.video },
    { name: "6:code", href: data.links.code },
  ].filter((w) => w.href !== "");
  const help = `<div class="js">${rowsHtml(helpShortRows())}</div><div class="nojs">${rowsHtml(noScriptRows(data))}</div>`;
  return [
    `<!doctype html>`,
    `<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`,
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:">`,
    `<link rel="icon" href="data:,"><title>Night Crew</title><meta name="description" content="${e(DESCRIPTION)}">`,
    `<meta property="og:title" content="Night Crew"><meta property="og:description" content="${e(DESCRIPTION)}">`,
    `<style>${CSS}</style><noscript><style>.js{display:none!important}</style></noscript></head><body><main>`,
    `<div id="scrollback" role="log" aria-live="polite" aria-label="Night Crew shell">`,
    blockHtml("night-crew --about", rowsHtml(aboutRows())),
    skyBlockHtml(data, replay),
    blockHtml("help --short", help),
    `</div>${promptHtml()}<p id="said" class="said" role="status"></p></main>`,
    statusBarHtml(windows, `gate on main: ${data.gate}`),
    `<script type="application/json" id="data">${jsonForScript(data)}</script><script>${pageScript()}</script></body></html>`,
    "",
  ].join("\n");
}
