/**
 * `MORNING_REPORT.html`: the morning report as a handover to work through (`docs/DESIGN.md`, SPEC 8.3). The reader
 * decides each item of `your turn` and leaves with one command to paste. One file without requests, like the replay;
 * what runs inside the page is in `src/lib/reportpage.ts`. The texts come from the same facts as the Markdown report.
 */
import { escapeHtml } from "../lib/html.js";
import { jsonForScript, PAGE_CSP, pageScript, REPLAY_HTML, REPORT_PAGE, windowsOf, type PageLinks } from "../lib/replay.js";
import { choicesOf, decidedText, handoverEnd, progressTitle, REPORT_PAGE_FUNCTIONS, type CaseKind, type MergedRow, type ReportData } from "../lib/reportpage.js";
import { BASE_CSS, keyHtml, panelHtml, statusBarHtml, THEME } from "../lib/theme.js";
import {
  adviceFor, apiProblemText, codeSpans, consistencyWarning, greeting, hm, idText, inFlightTable, money, nightLabel, OPEN_MERGED_MAX, oneLine, pct, quote,
  reasonText, ruleCounts, runLine, setAsideNote, smallPrint, tirionSide, titleLine, WATCH, wrongText,
  type Dispute, type Facts, type ItemFact, type RuleCount, type Show, type Words,
} from "./reporter.js";

const e = escapeHtml;

// ---- texts as HTML ----

const prHtml = (f: ItemFact): string =>
  f.prNumber === undefined ? "-" : f.prUrl ? `<a href="${e(f.prUrl)}">#${f.prNumber}</a>` : `#${f.prNumber}`;

/** Escaped text whose item ids never break at their hyphen. */
const idsHtml = (text: string): string => e(text).replace(/NC-\d+/g, '<span class="id">$&</span>');
const codeHtml = (text: string): string => `<code>${idsHtml(text)}</code>`;
export const textHtml = (text: string): string =>
  codeSpans(oneLine(text))
    .map((p) => (p.code ? codeHtml(p.text) : idsHtml(p.text)))
    .join("");
const commandHtml = (text: string): string => `<code class="cmd">${idsHtml(text)}</code>`;

export const HTML: Show = { text: textHtml, code: codeHtml, command: commandHtml, pr: prHtml };

/** `text` on one line, cut at a word at about `max` characters. */
export function shortText(text: string, max = 90): string {
  const chars = Array.from(oneLine(text));
  if (chars.length <= max) return chars.join("");
  const head = chars.slice(0, max).join("");
  const space = head.lastIndexOf(" ");
  return `${space > max / 2 ? head.slice(0, space) : head}…`;
}

/** What each rule of the night of 2026-12-21 means, in plain words. Other rules show only their id. */
export const RULE_WORDS: ReadonlyMap<string, string> = new Map([
  ["python:S3626", "a return that does nothing"],
  ["python:S117", "names of parameters and variables"],
  ["python:S1481", "an unused variable"],
  ["python:S1940", "a comparison turned around"],
  ["python:S7498", "a literal instead of dict() or list()"],
  ["python:S7496", "a generator instead of a list"],
  ["python:S2737", "an except that only raises again"],
  ["python:S7492", "a comprehension to unpack"],
  ["python:S9407", "yield from instead of a loop"],
  ["python:S9154", "nested with statements"],
  ["python:S7504", "a list() that isn't needed"],
  ["python:S6659", "startswith instead of a slice"],
]);

// ---- your turn ----

export const API_WHY = "It passed every test and the SonarQube gate and was merged, but code that uses the library can break.";

interface Case {
  f: ItemFact;
  kind: CaseKind;
  /** `!` for a changed public API, `▲` for a person, `×` for didn't make it. */
  mark: string;
  short: string;
  /** HTML. */
  body: string;
}

const said = (label: string, html: string): string => `<p><span class="quiet">${e(label)}</span> ${html}</p>`;

function sidesHtml(verifier: string, tirion: string): string {
  const side = (who: string, text: string): string => `<div><h3>${who}</h3><p>${textHtml(text)}</p></div>`;
  return `<div class="sides">${side("The Verifier says", verifier)}${side("Tirion says", tirion)}</div>`;
}

function disputeCase(f: ItemFact, d: Dispute, mark: string, skipped: boolean): Case {
  const tirion = skipped ? tirionSide(f, d) : quote(d.tirion) || "(no note)";
  return { f, kind: "dispute", mark, short: "Tirion and the Verifier disagree.", body: sidesHtml(quote(d.verifier), tirion) };
}

function apiCases(facts: Facts): Case[] {
  const byId = new Map(facts.merged.map((m) => [m.id, m]));
  return facts.apiChanges.flatMap((c) => {
    const f = byId.get(c.id);
    if (f === undefined) return [];
    const what = c.problems.map(apiProblemText).join("; ");
    return [{ f, kind: "api" as const, mark: "!", short: shortText(what), body: said("What changed:", textHtml(what)) + said("Why it matters:", e(API_WHY)) }];
  });
}

function personCase(f: ItemFact): Case {
  if (f.dispute) return disputeCase(f, f.dispute, "▲", false);
  const body = said("Why:", textHtml(reasonText(f))) + said("Advice:", adviceFor(f, HTML));
  return { f, kind: "person", mark: "▲", short: shortText(reasonText(f)), body };
}

function skippedCase(f: ItemFact): Case {
  if (f.dispute) return disputeCase(f, f.dispute, "×", true);
  return { f, kind: "saidno", mark: "×", short: shortText(wrongText(f)), body: said("What went wrong:", textHtml(wrongText(f))) };
}

/** "Look at these first", "Needs a person" and "Didn't make it", in that order. */
export function casesOf(facts: Facts): Case[] {
  return [...apiCases(facts), ...facts.needsPerson.map(personCase), ...facts.skipped.map(skippedCase)];
}

function caseHtml(c: Case, i: number): string {
  const choices = choicesOf(c.kind).map(
    (label, n) => `<label><input type="radio" name="choice-${i}" id="choice-${i}-${n}" value="${n}"><span class="dot" aria-hidden="true"></span>${e(label)}</label>`,
  );
  const head =
    `<button type="button" class="case-head" id="case-head-${i}" aria-expanded="true" aria-controls="case-body-${i}">` +
    `<span class="mark" id="case-mark-${i}">${e(c.mark)}</span><span class="case-id">${textHtml(idText(c.f))}</span><span class="short">${textHtml(c.short)}</span></button>`;
  const pr = c.f.prNumber === undefined ? "" : `<span class="case-pr">${prHtml(c.f)}</span>`;
  const fieldset = `<fieldset class="choices js"><legend class="said">What to do with ${e(c.f.id)}</legend>${choices.join("")}<button type="button" class="undo" id="undo-${i}" hidden>Undo</button></fieldset>`;
  return `<li class="case" id="case-${i}" data-kind="${c.kind}" data-mark="${e(c.mark)}" data-decided="no"><div class="case-top">${head}${pr}</div><div class="case-body" id="case-body-${i}">${c.body}${fieldset}</div></li>`;
}

function handoverHtml(total: number): string {
  const copy = `<button type="button" id="copy"><span id="copy-text">Copy command</span> ${keyHtml("c")}</button>`;
  return (
    `<div class="handover js" id="handover" tabindex="-1"><h3>handover</h3><p id="handover-cmd" hidden><code id="cmd"></code> ${copy}</p>` +
    `<p class="quiet" id="copy-note" role="status"></p><p id="handover-words"></p><p class="coffee" id="handover-end">${e(handoverEnd(0, total))}</p></div>`
  );
}

function turnHtml(facts: Facts, cases: readonly Case[]): string {
  const aside = setAsideNote(facts, HTML);
  const rows = cases.length === 0 ? `<p class="coffee">${e(handoverEnd(0, 0))}</p>` : `<ol class="cases">${cases.map(caseHtml).join("")}</ol>${handoverHtml(cases.length)}`;
  const body = `${rows}${aside === undefined ? "" : `<p class="quiet aside">${aside}</p>`}`;
  return panelHtml({ id: "turn", title: progressTitle(0, cases.length), label: "Your turn", body });
}

// ---- the top ----

function numberHtml(value: string, label: string, tone = ""): string {
  return `<span class="num"><b${tone === "" ? "" : ` class="${tone}"`}>${e(value)}</b>${label === "" ? "" : ` <span class="quiet">${e(label)}</span>`}</span>`;
}

/** `260 → 187`, or one number when it didn't change; nothing when it isn't known. */
function changeText(c: Facts["coverage"], fmt: (n: number | null) => string): string[] {
  if (c === null || c.last === null) return [];
  return [c.first === null || c.first === c.last ? fmt(c.last) : `${fmt(c.first)} → ${fmt(c.last)}`];
}

/** One row of numbers without boxes; "need a person" and "still in flight" only when they aren't 0. */
export function numbersHtml(facts: Facts): string {
  const counted = (n: number, label: string): string[] => (n > 0 ? [numberHtml(String(n), label, "amber")] : []);
  return [
    numberHtml(String(facts.merged.length), "merged", "cyan"),
    numberHtml(String(facts.skipped.length), "didn't make it", facts.skipped.length > 0 ? "amber" : ""),
    ...counted(facts.needsPerson.length, "need a person"),
    ...counted(facts.open.length, "still in flight"),
    ...changeText(facts.openIssues, (n) => String(n)).map((v) => numberHtml(v, "open issues")),
    ...changeText(facts.coverage, pct).map((v) => numberHtml(v, "coverage")),
    numberHtml(money(facts.spentUsd), ""),
  ].join("");
}

/** The greeting's first sentence large, the rest of it as in the Markdown report, then the numbers. */
function greetingHtml(facts: Facts, replay: boolean): string {
  const g = greeting(facts);
  const at = g.hello.indexOf(". ");
  const [first, rest] = at === -1 ? [g.hello, ""] : [g.hello.slice(0, at + 1), g.hello.slice(at + 2)];
  return [
    `<section class="greeting" aria-label="Greeting"><p class="hello">${textHtml(first)}</p>`,
    rest === "" ? "" : `<p>${textHtml(rest)}</p>`,
    `<p><b>Your turn:</b> ${textHtml(g.turn)}</p>`,
    g.details === "" ? "" : `<p class="quiet">${textHtml(g.details)}</p>`,
    replay ? `<p><a href="${REPLAY_HTML}">${WATCH}</a></p>` : "",
    `<p class="numbers">${numbersHtml(facts)}</p></section>`,
  ].join("");
}

function headerHtml(facts: Facts): string {
  const night = `${nightLabel(facts.start, facts.end)}${facts.dryRun ? " · dry run" : ""}`;
  const warning = consistencyWarning(facts);
  return (
    `<header><h1>night-crew report <span class="quiet">· ${e(night)}</span></h1><p class="quiet">${e(runLine(facts))}</p>` +
    `<p class="js"><button type="button" id="keys">Keys ${keyHtml("?")}</button></p></header>` +
    (warning === null ? "" : `<p class="warn">${textHtml(warning.slice(2))}</p>`)
  );
}

// ---- the other panels ----

function notesHtml(words: Words): string {
  const { scout, gatekeeper, builder } = words.notes;
  const lines = [["scout", scout], ["gatekeeper", gatekeeper], ["builder", builder]].map(([who = "", text = ""]) => `<p><span class="agent">${who}</span> <span class="quiet">›</span> ${textHtml(text)}</p>`);
  return panelHtml({ id: "notes", title: "crew notes", body: lines.join("") });
}

/** One line per hour: a bar of `█`, one per merge (shorter when an hour has more than 40), and the number. */
function hoursHtml(facts: Facts, replay: boolean): string {
  if (facts.hours.length === 0) return panelHtml({ id: "hours", title: "hour by hour", body: `<p class="quiet">No hours recorded.</p>` });
  const top = Math.max(1, ...facts.hours.map((h) => h.merged));
  const width = (n: number): number => (n === 0 ? 0 : Math.max(1, Math.round(n * Math.min(1, 40 / top))));
  const lines = facts.hours.map((h, i) => {
    const link = replay ? `<a class="replay" href="${REPLAY_HTML}#at=${h.hour}:00&amp;play">replay ${h.hour}:00</a>` : "";
    const bar = "█".repeat(width(h.merged)) || "·";
    return `<li><button type="button" class="hour" id="hour-${i}" aria-pressed="false"><span class="quiet">${h.hour}h</span> <span class="bar">${bar}</span> ${h.merged}</button>${link}</li>`;
  });
  return panelHtml({ id: "hours", title: "hour by hour", body: `<ol class="hours">${lines.join("")}</ol>` });
}

function ruleHtml(c: RuleCount, i: number, buttons: boolean): string {
  const more = [RULE_WORDS.get(c.rule), c.skipped > 0 ? `${c.skipped} didn't make it` : undefined].filter((p) => p !== undefined).join(" · ");
  const inner = `<span>${e(c.rule)}</span> <b>${c.merged}</b>${more === "" ? "" : ` <span class="quiet">${e(more)}</span>`}`;
  return buttons ? `<li><button type="button" class="rule" id="rule-${i}" aria-pressed="false">${inner}</button></li>` : `<li class="rule">${inner}</li>`;
}

/** "What it fixed, by rule": buttons that filter the merged list; plain text when nothing merged. */
function rulesHtml(counts: readonly RuleCount[], buttons: boolean): string {
  if (counts.length === 0) return "";
  return `<h3 class="quiet">what it fixed, by rule</h3><ul class="rules">${counts.map((c, i) => ruleHtml(c, i, buttons)).join("")}</ul>`;
}

/** The merged items with the time and the rule that the filter uses. */
export function mergedRows(facts: Facts, words: Words): MergedRow[] {
  return facts.merged.map((m) => {
    const time = m.mergedAt === undefined ? "" : hm(m.mergedAt);
    return { id: m.id, text: oneLine(words.changed.get(m.id) ?? m.title), rule: m.rule ?? m.kind, pr: m.prNumber ?? null, time, hour: time.slice(0, 2) };
  });
}

function mergedHtml(facts: Facts, rows: readonly MergedRow[]): string {
  const counts = ruleCounts(facts);
  const total = rows.length;
  if (total === 0) return panelHtml({ id: "merged", title: "merged (0)", body: `<p class="quiet">Nothing merged tonight.</p>${rulesHtml(counts, false)}` });
  const tools =
    `<div class="tools js"><label class="filter"><span aria-hidden="true">/</span><input id="filter-input" type="search" autocomplete="off" spellcheck="false" ` +
    `placeholder="text, NC-038 or #95" aria-label="Filter the merged fixes" aria-describedby="merged-count"></label>` +
    `<span id="merged-count" role="status"></span><button type="button" id="clear" hidden>Clear</button></div>`;
  const lines = facts.merged.map((m, i) => {
    const r = rows[i];
    return `<tr id="m-${i}"><td class="quiet">${e(r?.time ?? "")}</td><td>${textHtml(idText(m))}</td><td>${textHtml(r?.text ?? "")}</td><td class="quiet">${e(r?.rule ?? "")}</td><td>${prHtml(m)}</td></tr>`;
  });
  const head = ["time", "id", "what changed", "rule", "PR"].map((h) => `<th>${h}</th>`).join("");
  const summary = total === 1 ? "The one merged fix" : `All ${total} merged fixes`;
  const table = `<table><thead><tr>${head}</tr></thead><tbody>${lines.join("")}</tbody></table><p id="merged-empty" class="quiet" hidden>No merged fix matches.</p>`;
  const all = `<details id="merged-all"${total <= OPEN_MERGED_MAX ? " open" : ""}><summary class="nojs">${summary}</summary>${table}</details>`;
  const more = `<button type="button" id="show-all" class="js" hidden>Show all ${total}</button>`;
  return panelHtml({ id: "merged", title: `merged (${total})`, body: `${tools}${rulesHtml(counts, true)}${all}${more}` });
}

function inFlightHtml(facts: Facts): string {
  const table = inFlightTable(facts, HTML).tables[0];
  if (table === undefined) return "";
  const head = table.header.map((h) => `<th>${e(h)}</th>`).join("");
  const rows = table.rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("");
  return panelHtml({ id: "flight", title: `still in flight (${table.rows.length})`, body: `<table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>` });
}

function upNextHtml(facts: Facts): string {
  const lines = facts.upNext.map((f) => `<li>${textHtml(idText(f))} · ${e(f.rule ?? f.kind)} · ${textHtml(f.title)}</li>`);
  const body = lines.length === 0 ? "<p>The queue is empty: the Scout looks again when the next run starts.</p>" : `<p>The next ${lines.length} items in the queue:</p><ul>${lines.join("")}</ul>`;
  return panelHtml({ id: "next", title: "up next tonight", body: `<div class="quiet">${body}</div>` });
}

function smallHtml(facts: Facts, words: Words): string {
  const lines = smallPrint(facts, words).map((n) => `<p>${textHtml(n)}</p>`);
  return lines.length === 0 ? "" : panelHtml({ id: "small", title: "small print", body: `<div class="quiet small">${lines.join("")}</div>` });
}

const KEYS: readonly [string, string][] = [
  ["j k ↑ ↓", "move between the rows of your turn"],
  ["enter", "open or close the row"],
  ["1 to 6", "open a window of the status bar"],
  ["/", "filter the merged fixes"],
  ["c", "copy the command"],
  ["esc", "close this list, or clear the filter"],
  ["?", "this list"],
];

function keysHtml(): string {
  const rows = KEYS.map(([key, does]) => `<dt>[${e(key)}]</dt><dd>${e(does)}</dd>`);
  return `<dialog id="keys-box" aria-labelledby="keys-title"><h2 id="keys-title">Keys</h2><dl>${rows.join("")}</dl><button type="button" id="keys-close">Close ${keyHtml("esc")}</button></dialog>`;
}

// ---- the page ----

const T = THEME;

const CSS = `${BASE_CSS}
main{max-width:104ch;margin:0 auto;padding:1.2rem 1rem calc(1.8rem + 2.4rem);display:flex;flex-direction:column;gap:1.6rem}
header{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:.2rem 1rem}header h1 span{font-weight:400}header p.quiet{flex-basis:100%;order:3}
h3{margin:0;font-size:1rem;font-weight:400}.warn{color:${T.amber}}
.greeting{display:flex;flex-direction:column;gap:.4rem;max-width:84ch}.hello{font-size:1.2rem;font-weight:700}
.numbers{display:flex;flex-wrap:wrap;gap:.3rem 3ch;margin-top:.4rem}.cyan{color:${T.cyan}}.amber{color:${T.amber}}
code{font:inherit;color:${T.blue};overflow-wrap:anywhere}.id,.case-id{color:${T.blue};white-space:nowrap}.agent{color:${T.blue};font-weight:700}
.case{border-bottom:1px solid ${T.line}}.case:last-child{border-bottom:0}
.case-top{display:flex;align-items:baseline;gap:1ch}.case-pr{flex:none}
.case-head{flex:1;min-width:0;display:flex;align-items:baseline;gap:1.2ch;padding:.35rem .2rem;border:0;background:none;text-align:left}.case-head:hover{background:${T.raised}}
.mark{flex:none;width:1ch;font-weight:700;color:${T.amber}}[data-mark="!"] .mark{color:${T.coral}}[data-decided=yes] .mark{color:${T.cyan}}
.short{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.case-body{display:flex;flex-direction:column;gap:.5rem;max-width:88ch;padding:.2rem 0 .9rem 3.4ch}
.sides{display:grid;grid-template-columns:1fr 1fr;gap:1rem 2ch}.sides h3{color:${T.slate};font-size:.87rem}
.choices{display:flex;flex-wrap:wrap;align-items:center;gap:.3rem 2ch;border:0}
.choices label{position:relative;display:inline-flex;gap:.8ch;padding:.15rem .3rem;border-radius:2px;cursor:pointer}.choices label:hover{background:${T.raised}}
.choices input{position:absolute;inset:0;margin:0;opacity:0;cursor:pointer}.choices label:has(:focus-visible){outline:2px solid ${T.cyan};outline-offset:1px}
.dot::before{content:"( )";color:${T.slate}}.choices input:checked+.dot::before{content:"(•)";color:${T.cyan}}
.said{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
.handover{display:flex;flex-direction:column;gap:.4rem;margin-top:.6rem;padding-top:.6rem;border-top:1px solid ${T.line}}.handover h3{color:${T.slate}}
.coffee{color:${T.cyan}}.aside{margin-top:.6rem}.small{font-size:.87rem}
.hours li{display:flex;align-items:baseline;gap:2ch}.hour{padding:.05rem .2rem;border:0;background:none;text-align:left}.hour .bar{color:${T.cyan}}
.hour[aria-pressed=true]{background:${T.raised};outline:1px solid ${T.cyan}}.replay{font-size:.87rem}
.tools{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem 2ch;margin-bottom:.6rem}.filter{display:flex;align-items:center;gap:.8ch}.filter span{color:${T.cyan}}
.rules{display:flex;flex-wrap:wrap;gap:.4rem;margin:.3rem 0 .8rem}.rule[aria-pressed=true]{border-color:${T.cyan};background:${T.raised}}li.rule{padding:.2rem .6rem;border:1px solid ${T.line};border-radius:2px}
table{width:100%;border-collapse:collapse}th,td{padding:.2rem 1.2ch .2rem 0;text-align:left;vertical-align:top}th{color:${T.slate};font-weight:400;border-bottom:1px solid ${T.line}}td:first-child{white-space:nowrap}
summary{color:${T.slate};cursor:pointer}[data-js] .nojs{display:none}#show-all{margin-top:.6rem}
.panel ul{display:flex;flex-direction:column;gap:.2rem}
#keys-box{max-width:min(40rem,calc(100vw - 2rem));padding:1rem 1.2rem;color:${T.text};background:${T.panel};border:1px solid ${T.cyan};border-radius:2px}#keys-box::backdrop{background:${T.night};opacity:.7}
#keys-box dl{display:grid;grid-template-columns:auto 1fr;gap:.2rem 1.2rem;margin:.6rem 0 1rem}#keys-box dt{color:${T.slate}}
@media(max-width:800px){main{padding:.8rem .8rem calc(40px + 1.6rem)}.sides{grid-template-columns:1fr}.short{white-space:normal}.case-head,.hour,.choices label{min-height:40px}
.case-body{padding-left:0}table{display:block;overflow-x:auto}}
`;

export interface HtmlOptions {
  /** `REPLAY.html` was written next to the report. */
  replay?: boolean;
  /** Addresses for the status bar. */
  links?: PageLinks;
}

/** What the page's script needs. */
export function reportData(facts: Facts, words: Words): ReportData {
  return {
    runId: facts.runId,
    cases: casesOf(facts).map((c) => ({ id: c.f.id, kind: c.kind })),
    merged: mergedRows(facts, words),
    rules: facts.merged.length === 0 ? [] : ruleCounts(facts).map((c) => c.rule),
    hours: facts.hours.map((h) => h.hour),
  };
}

/** `MORNING_REPORT.html`: one self-contained page, under the replay's Content-Security-Policy, with the same facts. */
export function renderHtml(facts: Facts, words: Words, opts: HtmlOptions = {}): string {
  const replay = opts.replay === true;
  const cases = casesOf(facts);
  const data = reportData(facts, words);
  const status = statusBarHtml(windowsOf(opts.links ?? {}, REPORT_PAGE, replay), decidedText(0, cases.length));
  return [
    "<!doctype html>",
    `<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`,
    `<meta http-equiv="Content-Security-Policy" content="${PAGE_CSP}">`,
    `<link rel="icon" href="data:,"><title>${e(titleLine(facts).slice(2))}</title><style>${CSS}</style><noscript><style>.js{display:none!important}</style></noscript></head><body><main>`,
    headerHtml(facts),
    greetingHtml(facts, replay),
    turnHtml(facts, cases),
    notesHtml(words),
    hoursHtml(facts, replay),
    mergedHtml(facts, data.merged),
    inFlightHtml(facts),
    upNextHtml(facts),
    smallHtml(facts, words),
    `</main>${keysHtml()}${status}<script type="application/json" id="data">${jsonForScript(data)}</script><script>${pageScript(REPORT_PAGE_FUNCTIONS, "startReport(document, window);")}</script></body></html>`,
    "",
  ].join("\n");
}
