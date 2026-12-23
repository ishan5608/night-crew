/**
 * The shell page's own script (`index.html`, written by `shell.ts`). As in `replaypage.ts`, `shellHtml` copies the source of
 * every function in `SHELL_FUNCTIONS` into the page, so the page and the tests run the same code: each one is a plain
 * function declaration that uses only its arguments and the other functions here. No imports, no module constants.
 *
 * A command's output is rows of text parts, each with a role that says how it looks; a part with `run` runs a command
 * when clicked, one with `href` opens a page. Texts always go in with `textContent`.
 */
import { traceText, type ReplayEvent, type ReplayItem } from "./replaypage.js";

// The replay's own function, so that `show` and the replay's `now` tell an item's steps in the same words.
export { traceText };

export type Role = "plain" | "quiet" | "good" | "wait" | "broke" | "link" | "command";

export interface Part {
  text: string;
  role: Role;
  /** The command a click runs. */
  run?: string;
  href?: string;
  /** `big` is 28px, `large` 18px. */
  size?: "big" | "large";
  /** On the first part of a row: the row stays on one line at any width, cut with an ellipsis, its whole text in `title`. */
  cut?: boolean;
}

export type Row = Part[];

export interface ShellLinks {
  replay: string;
  report: string;
  /** Empty when the config has no address for it. */
  video: string;
  code: string;
  sonar: string;
  fulllog: string;
}

/** A line of the plug run's log, as in its `run.log`. */
export interface PlugLine {
  time: string;
  agent: string;
  item: string;
  text: string;
  event: string;
}

export interface PlugScene {
  /** Like `December 23`. */
  date: string;
  /** From `run_start` to the last line before the restart, at most the last 10. */
  before: PlugLine[];
  /** From `restart_detected` to the first `tirion_start` after it. */
  after: PlugLine[];
  /** What happened to the resumed item later, from the log; absent when nothing did. */
  later?: string;
}

export interface ShellData {
  runId: string;
  /** The night's date, like `2026-12-21`. */
  day: string;
  /** As in the replay data: ISO start, minutes east of UTC, seconds. */
  start: string;
  offset: number;
  length: number;
  events: ReplayEvent[];
  items: ReplayItem[];
  /** Open issues at the start and at the end of the night. */
  open: [number, number] | null;
  restarts: number;
  /** The quality gate on main at the end: `passed`, `failed` or `unknown`. */
  gate: string;
  links: ShellLinks;
  /** The merged fixes that broke callers, and the PR that repaired them. */
  mistakes: { ids: string[]; repair: string };
  plug: PlugScene;
}

/** Where `log` and `more` are in the night's lines. */
export interface LogCursor {
  agent?: string;
  from: number;
}

export interface Session {
  history: string[];
  cursor?: LogCursor;
}

export type Effect = "clear" | "plug" | "sky";

export interface Result {
  rows: Row[];
  chips: string[];
  effect?: Effect;
  /** A page to open in a new tab; its link is in the rows too. */
  open?: string;
  cursor?: LogCursor;
}

export interface CommandInfo {
  name: string;
  /** Like ` <id | #PR>`, with its leading space. */
  args: string;
  help: string;
  group: "look around" | "open" | "try";
  aliases: string[];
}

// ---- small parts ----

export function part(text: string, role: Role, more?: Partial<Part>): Part {
  return { text, role, ...more };
}

export function cmdPart(command: string, text?: string): Part {
  return { text: text ?? command, role: command === "pull the plug" ? "broke" : "command", run: command };
}

export function rowText(row: Row): string {
  return row.map((p) => p.text).join("");
}

/** `HH:MM` of `t` seconds into the night, in its time zone. */
export function clockOf(data: Pick<ShellData, "start" | "offset">, t: number): string {
  return new Date(Date.parse(data.start) + data.offset * 60_000 + Math.floor(t) * 1000).toISOString().slice(11, 16);
}

/** The `t` of a clock time like `23:41`, counted on from the night's start; undefined when it isn't a time. */
export function timeOfDay(data: Pick<ShellData, "start" | "offset">, clock: string): number | undefined {
  const [h = Number.NaN, m = Number.NaN, more] = clock.split(":").map(Number);
  if (more !== undefined || !(h >= 0 && h < 24 && m >= 0 && m < 60)) return undefined;
  const start = (Date.parse(data.start) / 1000 + data.offset * 60) % 86_400;
  return (((h * 3600 + m * 60 - Math.floor(start)) % 86_400) + 86_400) % 86_400;
}

/** The items with a mark in the sky, in the order of the night. */
export function endedOf(data: Pick<ShellData, "items">): ReplayItem[] {
  return data.items.filter((i) => i.end !== undefined && i.end.kind !== "fixed").sort((a, b) => (a.end?.t ?? 0) - (b.end?.t ?? 0));
}

export function signOfKind(kind: string): string {
  if (kind === "merged") return "●";
  return kind === "person" ? "▲" : "×";
}

/** The sky's line about a mark: its time, PR, id and what changed. */
export function markLine(data: ShellData, item: ReplayItem): string {
  const end = item.end;
  if (end === undefined) return item.id;
  return [clockOf(data, end.t), ...(end.pr === undefined ? [] : [`PR #${end.pr}`]), item.id, end.text].join(" · ");
}

export function agentNames(): string[] {
  return ["crew", "scout", "planner", "builder", "gatekeeper", "reporter"];
}

export function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

// ---- the commands ----

export function commandList(): CommandInfo[] {
  const c = (group: CommandInfo["group"], name: string, args: string, help: string, aliases: string[] = []): CommandInfo => ({ name, args, help, group, aliases });
  return [
    c("look around", "help", "", "all commands; help --short for a few"),
    c("look around", "about", "", "what Night Crew is", ["night-crew"]),
    c("look around", "agents", "", "the five agents and what each did that night"),
    c("look around", "show", " <id | #PR>", "one item: its steps, its result and its PR", ["why"]),
    c("look around", "log", " [agent] [HH:MM]", "12 lines of the night's log"),
    c("look around", "more", "", "the next 12 lines"),
    c("look around", "merged", "", "every pull request that merged"),
    c("look around", "failed", "", "every item the crew gave up, and why"),
    c("look around", "mistakes", "", "what went wrong, and what changed"),
    c("look around", "tools", "", "what Tirion, SonarQube and Omega do here"),
    c("look around", "sky", "", "the night sky again"),
    c("open", "replay", "", "the night, played back from the log"),
    c("open", "report", "", "the morning report"),
    c("open", "video", "", "the demo video"),
    c("open", "code", "", "the code on GitHub"),
    c("open", "sonar", "", "the SonarQube project"),
    c("open", "fulllog", "", "the whole log of the night"),
    c("try", "kill", "", "kill the crew in the middle of a fix", ["pull the plug", "plug"]),
    c("try", "history", "", "what you typed"),
    c("try", "clear", "", "an empty screen  [ctrl+l]"),
  ];
}

/** Every name and alias, as typed. */
export function commandWords(): string[] {
  return commandList().flatMap((c) => [c.name, ...c.aliases]);
}

/** The command's name for a name or an alias, or for the whole line (`pull the plug`). */
export function commandOf(line: string): string | undefined {
  const lower = line.toLowerCase();
  const first = lower.split(" ")[0] ?? "";
  if (lower === "night-crew --about") return "about";
  const found = commandList().find((c) => c.name === first || c.aliases.includes(lower) || (c.aliases.includes(first) && !first.includes(" ")));
  return found?.name;
}

export function jokeFor(line: string): string | undefined {
  const lower = line.toLowerCase();
  const jokes: [boolean, string][] = [
    [lower === "sudo" || lower.startsWith("sudo "), "Nice try. Not even the crew can merge without SonarQube."],
    [lower.startsWith("git push"), "remote: main is protected. The crew has never pushed to it."],
    [lower.startsWith("rm -rf"), "Blocked. Tests can't be deleted either."],
    [lower === "coffee", "Brewing. Your morning report is ready when it is."],
    [lower === "exit", "The crew works until 05:01. You can close the tab."],
    [lower === "whoami", "Someone who should be asleep."],
  ];
  return jokes.find(([match]) => match)?.[1];
}

export function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      const swap = (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      next[j] = Math.min((row[j] ?? 0) + 1, (next[j - 1] ?? 0) + 1, swap);
    }
    row = next;
  }
  return row[b.length] ?? 0;
}

/** The nearest command name, at most 2 edits away. */
export function nearestCommand(word: string): string | undefined {
  let best: [string, number] | undefined;
  for (const name of commandWords().filter((w) => !w.includes(" "))) {
    const d = editDistance(word.toLowerCase(), name);
    if (d <= 2 && (best === undefined || d < best[1])) best = [name, d];
  }
  return best?.[0];
}

/** The words of a line, with runs of spaces as one. */
export function wordsOf(line: string): string[] {
  return line.split(" ").filter((w) => w !== "");
}

/** Run one line. `session` is read, never changed: the result says what changes. */
export function runCommand(data: ShellData, line: string, session: Session): Result {
  const words = wordsOf(line.trim());
  const text = words.join(" ");
  if (text === "") return { rows: [], chips: chipsFor(data, "") };
  const joke = jokeFor(text);
  if (joke !== undefined) return { rows: [[part(joke, "plain")]], chips: chipsFor(data, "") };
  const name = commandOf(text);
  if (name === undefined) return unknownResult(data, words[0] ?? "");
  return commandResult(data, name, words.slice(1), session);
}

export function commandResult(data: ShellData, name: string, args: string[], session: Session): Result {
  switch (name) {
    case "help":
      return { rows: args[0] === "--short" ? helpShortRows() : helpRows(), chips: chipsFor(data, "help") };
    case "about":
      return { rows: aboutRows(), chips: chipsFor(data, "about") };
    case "agents":
      return { rows: agentRows(data), chips: chipsFor(data, "agents") };
    case "show":
      return showResult(data, args.join(" "));
    case "log":
      return logResult(data, args);
    case "more":
      return logPage(data, session.cursor ?? { from: 0 });
    case "merged":
    case "failed":
      return { rows: listRows(data, name), chips: chipsFor(data, name) };
    case "mistakes":
      return { rows: mistakeRows(data), chips: chipsFor(data, "mistakes") };
    case "tools":
      return { rows: toolRows(), chips: chipsFor(data, "tools") };
    case "history":
      return { rows: historyRows(session.history), chips: chipsFor(data, "") };
    case "clear":
      return { rows: [], chips: chipsFor(data, ""), effect: "clear" };
    case "sky":
      return { rows: [], chips: chipsFor(data, "sky"), effect: "sky" };
    case "kill":
      return { rows: [], chips: [], effect: "plug" };
    default:
      return openResult(data, name);
  }
}

export function unknownResult(data: ShellData, word: string): Result {
  const near = nearestCommand(word);
  const row = near === undefined
    ? [part("Type ", "plain"), cmdPart("help"), part(" to see what works here.", "plain")]
    : [part(`${word}: not a command. Did you mean `, "plain"), cmdPart(near), part("?", "plain")];
  return { rows: [row], chips: chipsFor(data, "") };
}

export function openResult(data: ShellData, name: string): Result {
  const href = data.links[name as keyof ShellLinks];
  if (href === "") return { rows: [[part(`This site has no address for the ${name}.`, "quiet")]], chips: chipsFor(data, "open") };
  return { rows: [[part("Opening ", "plain"), part(href, "link", { href })]], chips: chipsFor(data, "open"), open: href };
}

export function aboutRows(): Row[] {
  return [
    [part("NIGHT CREW", "plain", { size: "big" })],
    [part("You sleep. Five AI agents fix your SonarQube findings, one small pull request at a time.", "plain", { size: "large" })],
    [part("Tirion writes every fix. Nothing merges until SonarQube passes. The team runs on Omega.", "quiet")],
  ];
}

export function helpRows(): Row[] {
  const rows: Row[] = [];
  for (const group of ["look around", "open", "try"]) {
    rows.push([part(group, "quiet")]);
    for (const c of commandList().filter((x) => x.group === group)) {
      const run = c.args === "" ? c.name : `${c.name} `;
      rows.push([part("  ", "plain"), cmdPart(run.trim(), c.name), part(c.args.padEnd(18 - c.name.length), "quiet"), part(c.help, "plain")]);
    }
  }
  return rows;
}

/** An item to show first: NC-018 when the night has it, else its first mark. */
export function sampleId(data: ShellData): string {
  return data.items.some((i) => i.id === "NC-018") ? "NC-018" : (endedOf(data)[0]?.id ?? data.items[0]?.id ?? "NC-001");
}

/** The choices are the row above the prompt, so this only points at them. */
export function helpShortRows(): Row[] {
  return [[part("Type a command, or pick one below. ", "plain"), cmdPart("help"), part(" lists them all.", "plain")]];
}

/** Without JavaScript there is no prompt: links to the pages instead, those with an address. */
export function noScriptRows(data: ShellData): Row[] {
  const pages: [string, string][] = [
    ["the replay", data.links.replay],
    ["the report", data.links.report],
    ["the video", data.links.video],
    ["the code", data.links.code],
  ];
  const links = pages.filter(([, href]) => href !== "").flatMap(([text, href], i) => [...(i === 0 ? [] : [part("  ", "plain")]), part(text, "link", { href })]);
  return [[part("This shell needs JavaScript. Open:", "plain")], links];
}

/** `44 merged  8 given up  260 → 187 open issues  7 h, nobody watching`. */
export function skyHeadline(data: ShellData): Row {
  const ended = endedOf(data);
  const merged = ended.filter((i) => i.end?.kind === "merged").length;
  const open = data.open === null ? [] : [part(`  ${data.open[0]} → ${data.open[1]} open issues`, "plain")];
  const hours = `  ${Math.round(data.length / 3600)} h${data.restarts === 0 ? ", nobody watching" : ""}`;
  return [part(`${merged} merged`, "good"), part(`  ${ended.length - merged} given up`, "wait"), ...open, part(hours, "quiet")];
}

/** `touch`: the main pointer is a finger. */
export function skyHint(touch = false): string {
  return `Every star is a pull request that merged. ${touch ? "Tap" : "Point at"} one.`;
}

// ---- agents, tools, mistakes ----

export function countEvents(data: ShellData, agent: string, events: string[]): number {
  return data.events.filter((e) => e.agent === agent && events.includes(e.event)).length;
}

/** What each agent did that night, counted from the log. */
export function agentDeeds(data: ShellData): Record<string, string> {
  const n = (agent: string, ...events: string[]): number => countEvents(data, agent, events);
  const reports = n("reporter", "report_written");
  return {
    scout: `scanned SonarQube ${plural(n("scout", "scout_scan"), "time", "times")}`,
    planner: `wrote ${plural(n("planner", "plan_written", "plan_fallback"), "brief", "briefs")}`,
    builder: `ran Tirion ${plural(n("builder", "tirion_start"), "time", "times")}`,
    gatekeeper: `merged ${plural(n("gatekeeper", "merged"), "pull request", "pull requests")} and said no ${plural(n("gatekeeper", "gate_fail", "verifier_reject"), "time", "times")}`,
    reporter: reports === 1 ? "wrote the morning report" : `wrote ${plural(reports, "report", "reports")}`,
  };
}

export function agentJobs(): [string, string][] {
  return [
    ["scout", "Reads SonarQube, queues the findings, and checks after each merge that they are really gone"],
    ["planner", "Picks the next item and writes a short brief: what to fix, what not to touch, when it's done"],
    ["builder", "Makes a branch, has Tirion write the fix, and runs the full test suite"],
    ["gatekeeper", "Opens the PR, waits for the tests and the SonarQube gate, has a Verifier model read the diff, and merges"],
    ["reporter", "Writes the morning report, including what went wrong"],
  ];
}

export function agentRows(data: ShellData): Row[] {
  const deeds = agentDeeds(data);
  return agentJobs().flatMap(([name, job]): Row[] => [
    [cmdPart(`log ${name}`, name), part(" ".repeat(12 - name.length), "plain"), part(job, "plain")],
    [part(" ".repeat(12), "plain"), part(`that night: ${deeds[name] ?? ""}`, "good")],
  ]);
}

export function toolRows(): Row[] {
  return [
    [part("Tirion     ", "command"), part("writes every fix from the Planner's brief, and says in a note what it changed.", "plain")],
    [part("SonarQube  ", "command"), part("finds the work, and its quality gate decides whether a pull request may merge.", "plain")],
    [part("Omega      ", "command"), part("runs the five agents and saves each item's steps, so a killed crew goes on where it was.", "plain")],
  ];
}

export function prLink(item: ReplayItem | undefined): Part[] {
  const end = item?.end;
  if (end?.url === undefined || end.pr === undefined) return [];
  return [part(`PR #${end.pr}`, "link", { href: end.url })];
}

export function mistakeRows(data: ShellData): Row[] {
  const items = data.mistakes.ids.map((id) => data.items.find((i) => i.id === id));
  const links = items.flatMap((i) => [...prLink(i), part("  ", "plain")]);
  return [
    [part("Two merged fixes renamed a public parameter and broke callers. All 765 tests had passed.", "broke")],
    data.mistakes.ids.flatMap((id, i) => [...(i === 0 ? [] : [part("  ", "plain")]), cmdPart(`show ${id}`)]),
    [part("The crew now compares the public API before and after every fix.", "plain")],
    [part("The two PRs: ", "quiet"), ...links, part("repaired in ", "quiet"), part(data.mistakes.repair, "link", { href: data.mistakes.repair })],
  ];
}

export function historyRows(history: string[]): Row[] {
  if (history.length === 0) return [[part("Nothing typed yet.", "quiet")]];
  return history.map((h, i) => [part(String(i + 1).padStart(4), "quiet"), part("  ", "plain"), cmdPart(h)]);
}

// ---- items ----

/** `NC-18`, `nc-018` and `#102` (the PR) all find their item. */
export function findItem(data: ShellData, arg: string): ReplayItem | undefined {
  const text = arg.trim().toUpperCase();
  if (text.startsWith("#")) return data.items.find((i) => i.end?.pr !== undefined && `#${i.end.pr}` === text);
  const digits = text.startsWith("NC-") ? text.slice(3) : text.replace("NC", "");
  const id = digits !== "" && Number.isInteger(Number(digits)) ? `NC-${digits.padStart(3, "0")}` : text;
  return data.items.find((i) => i.id === id);
}

export function resultRow(data: ShellData, item: ReplayItem): Row {
  const end = item.end;
  if (end === undefined) return [part("Still open when the night ended.", "quiet")];
  if (end.kind === "fixed") return [part(`Already fixed by another merge: ${end.text}`, "quiet")];
  const words: Record<string, string> = { merged: "merged", skipped: "given up", person: "needs a person" };
  const role: Role = end.kind === "merged" ? "good" : "wait";
  return [part(`${signOfKind(end.kind)} ${words[end.kind] ?? end.kind} at ${clockOf(data, end.t)}`, role), part(" · ", "quiet"), part(end.text, "plain")];
}

export function unknownItemRows(data: ShellData, arg: string): Row[] {
  const ended = endedOf(data);
  const merged = ended.find((i) => i.end?.kind === "merged");
  const given = ended.find((i) => i.end?.kind !== "merged");
  const ids = [...new Set([sampleId(data), merged?.id, given?.id, ended.at(-1)?.id].filter((i) => i !== undefined))].slice(0, 3);
  return [
    [part(arg === "" ? "show needs an item." : `No item ${arg} in this night.`, "plain")],
    [part("Ids look like NC-018, or #102 for a pull request. Three real ones:", "quiet")],
    ids.flatMap((id, i) => [...(i === 0 ? [] : [part("  ", "plain")]), cmdPart(`show ${id}`)]),
  ];
}

export function showResult(data: ShellData, arg: string): Result {
  const item = findItem(data, arg);
  if (item === undefined) return { rows: unknownItemRows(data, arg), chips: chipsFor(data, "") };
  const events = data.events.filter((e) => e.item === item.id);
  const trace = events.map((e) => [part(clockOf(data, e.t), "quiet"), part(`  ${e.agent.padEnd(10)}  `, "quiet"), part(traceText(e, item.id), "plain")]);
  const broke: Row[] = data.mistakes.ids.includes(item.id)
    ? [[part("It renamed a public parameter and broke callers. Repaired in ", "broke"), part(data.mistakes.repair, "link", { href: data.mistakes.repair })]]
    : [];
  const from = clockOf(data, events[0]?.t ?? 0);
  const links = [...prLink(item), part("  ", "plain"), part("replay from here", "link", { href: `${data.links.replay}#at=${from}&play` })];
  const rows: Row[] = [
    [part(item.id, item.end?.kind === "merged" ? "good" : "plain"), part("  ", "plain"), part(item.title, "plain")],
    ...(item.file === "" ? [] : [[part(item.file, "quiet")]]),
    ...trace,
    resultRow(data, item),
    ...broke,
    links,
  ];
  return { rows, chips: showChips(data, item, from) };
}

export function showChips(data: ShellData, item: ReplayItem, from: string): string[] {
  const ended = endedOf(data);
  const next = ended[ended.findIndex((i) => i.id === item.id) + 1] ?? ended[0];
  const list = item.end?.kind === "merged" ? "merged" : "failed";
  return [...(next === undefined || next.id === item.id ? [] : [`show ${next.id}`]), `log ${from}`, list, "pull the plug"];
}

export function listRows(data: ShellData, which: "merged" | "failed"): Row[] {
  const items = endedOf(data).filter((i) => (i.end?.kind === "merged") === (which === "merged"));
  const head = which === "merged" ? plural(items.length, "pull request merged:", "pull requests merged:") : plural(items.length, "item given up:", "items given up:");
  return [
    [part(head, "plain")],
    ...items.map((i): Row => {
      const end = i.end;
      const pr = end?.pr === undefined ? "" : `PR #${end.pr}  `;
      return [
        part(signOfKind(end?.kind ?? ""), which === "merged" ? "good" : "wait"),
        part(` ${clockOf(data, end?.t ?? 0)}  `, "quiet"),
        cmdPart(`show ${i.id}`, i.id),
        part(`  ${pr}`, "quiet"),
        part(end?.text ?? "", "plain"),
      ];
    }),
  ];
}

// ---- the log ----

export function logResult(data: ShellData, args: string[]): Result {
  const agent = args.find((a) => agentNames().includes(a.toLowerCase()))?.toLowerCase();
  const clock = args.find((a) => a.includes(":"));
  const t = clock === undefined ? 0 : timeOfDay(data, clock);
  const extra = args.filter((a) => a.toLowerCase() !== agent && a !== clock);
  if (t === undefined || extra.length > 0) {
    return { rows: [[part("log takes an agent and a time, like ", "plain"), cmdPart("log builder 02:14"), part(".", "plain")]], chips: chipsFor(data, "") };
  }
  const list = data.events.filter((e) => agent === undefined || e.agent === agent);
  const from = list.findIndex((e) => e.t >= t);
  return logPage(data, { ...(agent === undefined ? {} : { agent }), from: from === -1 ? list.length : from });
}

export function logRow(data: ShellData, e: ReplayEvent): Row {
  const id = e.item === undefined ? [part("------", "quiet")] : [cmdPart(`show ${e.item}`, e.item)];
  const role: Role = e.event === "merged" ? "good" : "plain";
  return [part(clockOf(data, e.t), "quiet"), part(`  ${e.agent.padEnd(10)}  `, "plain"), ...id, part("  ", "plain"), part(e.text, role)];
}

/** 12 lines from the cursor, and `more` when there are more. */
export function logPage(data: ShellData, cursor: LogCursor): Result {
  const list = data.events.filter((e) => cursor.agent === undefined || e.agent === cursor.agent);
  const page = list.slice(cursor.from, cursor.from + 12);
  const rows = page.map((e) => logRow(data, e));
  const next = cursor.from + 12;
  if (next < list.length) {
    rows.push([cmdPart("more"), part(`  ${list.length - next} lines left`, "quiet")]);
    return { rows, chips: chipsFor(data, "log"), cursor: { ...cursor, from: next } };
  }
  rows.push([part(page.length === 0 ? "Nothing in the log after that time." : "That was the end of the night's log.", "quiet")]);
  return { rows, chips: chipsFor(data, "") };
}

// ---- suggestions ----

/** Three or four commands that make sense after `after`. */
export function chipsFor(data: ShellData, after: string): string[] {
  const sample = `show ${sampleId(data)}`;
  const ended = endedOf(data);
  switch (after) {
    case "log":
      return ["more", "agents", "merged", "pull the plug"];
    case "agents":
      return ["log builder", "merged", "mistakes", "pull the plug"];
    case "merged":
      return [`show ${ended.find((i) => i.end?.kind === "merged")?.id ?? sampleId(data)}`, "failed", "mistakes", "replay"];
    case "failed":
      return [`show ${ended.find((i) => i.end?.kind !== "merged")?.id ?? sampleId(data)}`, "merged", "mistakes", "report"];
    case "mistakes":
      return [...data.mistakes.ids.map((id) => `show ${id}`), "tools", "code"].slice(0, 4);
    case "tools":
      return ["agents", "code", "sonar", "pull the plug"];
    case "plug":
      return ["log crew", "agents", "report"];
    case "open":
      return [sample, "agents", "pull the plug"];
    default:
      return [sample, "agents", "mistakes", "pull the plug"];
  }
}

// ---- completion and history ----

export function argOptions(data: ShellData, command: string): string[] {
  if (command === "log") return agentNames();
  if (command !== "show" && command !== "why") return [];
  const prs = endedOf(data).flatMap((i) => (i.end?.pr === undefined ? [] : [`#${i.end.pr}`]));
  return [...data.items.map((i) => i.id).sort((a, b) => a.localeCompare(b)), ...prs];
}

/** Whole lines that complete `line`: commands, then ids and agents after `show`, `why` and `log`. */
export function completions(data: ShellData, line: string): string[] {
  const lower = line.toLowerCase();
  if (lower.trim() === "") return [];
  const space = line.indexOf(" ");
  const options = space === -1 ? [] : argOptions(data, lower.slice(0, space));
  if (options.length === 0) return [...new Set(commandWords().filter((w) => w.startsWith(lower)))];
  const tail = lower.slice(space + 1);
  return options.filter((o) => o.toLowerCase().startsWith(tail)).map((o) => `${line.slice(0, space + 1)}${o}`);
}

export function commonStart(list: string[]): string {
  const [first = "", ...rest] = list;
  let n = first.length;
  for (const s of rest) while (n > 0 && s.slice(0, n).toLowerCase() !== first.slice(0, n).toLowerCase()) n--;
  return first.slice(0, n);
}

/** What Tab does: the one completion (with a space after a command that takes one), or the common start and the choices. */
export function tabComplete(data: ShellData, line: string): { line: string; choices: string[] } {
  const all = completions(data, line);
  if (all.length === 0) return { line, choices: [] };
  if (all.length === 1) {
    const only = all[0] ?? line;
    return { line: ["show", "why", "log"].includes(only) ? `${only} ` : only, choices: [] };
  }
  const start = commonStart(all);
  return { line: start.length > line.length ? start : line, choices: all };
}

/** The rest of the best completion, shown in slate behind the cursor. */
export function ghostFor(data: ShellData, line: string): string {
  const best = completions(data, line)[0];
  return best !== undefined && best.length > line.length ? best.slice(line.length) : "";
}

/** Up (-1) or down (1) through the history; `at` is `history.length` for the line being typed. */
export function historyStep(history: string[], at: number, step: number): number {
  return Math.min(history.length, Math.max(0, at + step));
}

// ---- pull the plug ----

/** A line of the plug run: in slate and on one line, except `resume`, which may wrap and stands out. */
export function plugRow(line: PlugLine): Row {
  const resume = line.event === "resume";
  const who = part(`  ${line.agent.padEnd(10)}  ${line.item.padEnd(6)}  `, resume ? "plain" : "quiet");
  return [part(line.time, "quiet", resume ? {} : { cut: true }), who, part(line.text, resume ? "good" : "quiet")];
}

export interface Scene {
  intro: Row;
  before: Row[];
  dead: Row[];
  after: Row[];
  end: Row[];
}

export function sceneOf(data: ShellData): Scene {
  const later = data.plug.later === undefined ? [] : [[part(data.plug.later, "quiet")]];
  return {
    intro: [part(`Replay of a real test, from the crew's log of ${data.plug.date}.`, "quiet")],
    before: data.plug.before.map(plugRow),
    dead: [[part("^C", "broke")], [part("The crew is dead. Its pull request is still open.", "broke")], [part("Start it again.", "plain")]],
    after: data.plug.after.map(plugRow),
    end: [[part("It asked git and GitHub what had already happened, and went on from there. In our drills: 15 kills, 15 clean restarts, nothing merged twice.", "plain")], ...later],
  };
}

// ---- the page ----

export interface SceneRun {
  phase: "before" | "dead" | "after";
  timers: number[];
}

export interface Shell {
  doc: Document;
  win: Window;
  data: ShellData;
  session: Session;
  /** `prefers-reduced-motion`. */
  calm: boolean;
  /** The main pointer is a finger. */
  touch?: boolean;
  /** Where Up and Down are in the history, and the line typed before. */
  at: number;
  draft: string;
  /** The block with the night sky; `clear` takes it out of the page, `sky` puts it back. */
  sky: HTMLElement | null;
  scene?: SceneRun;
}

export function partElement(doc: Document, p: Part): HTMLElement {
  let el: HTMLElement;
  if (p.run !== undefined) {
    el = doc.createElement("button");
    el.setAttribute("type", "button");
    el.setAttribute("data-run", p.run);
  } else if (p.href === undefined) {
    el = doc.createElement("span");
  } else {
    el = doc.createElement("a");
    el.setAttribute("href", p.href);
    el.setAttribute("target", "_blank");
    el.setAttribute("rel", "noopener");
  }
  el.className = `r-${p.role}${p.size === undefined ? "" : ` ${p.size}`}`;
  el.textContent = p.text;
  return el;
}

export function rowElement(doc: Document, row: Row): HTMLElement {
  const p = doc.createElement("p");
  const cut = row[0]?.cut === true;
  p.className = cut ? "row cut" : "row";
  if (cut) p.setAttribute("title", rowText(row));
  p.append(...row.map((x) => partElement(doc, x)));
  return p;
}

/** A command and its output, at the end of the scrollback, scrolled to its start. Without a command, output only. */
export function printBlock(shell: Shell, command: string | null, rows: Row[]): HTMLElement {
  const { doc } = shell;
  const block = doc.createElement("section");
  block.className = "block";
  if (command !== null) {
    const line = doc.createElement("p");
    line.className = "cmd";
    const ps1 = doc.createElement("span");
    ps1.className = "ps1";
    ps1.textContent = "you@night-crew:~$";
    const typed = doc.createElement("span");
    typed.textContent = ` ${command}`;
    line.append(ps1, typed);
    block.append(line);
  }
  block.append(...rows.map((r) => rowElement(doc, r)));
  doc.getElementById("scrollback")?.append(block);
  block.scrollIntoView({ block: "start" });
  return block;
}

export function setChips(shell: Shell, chips: string[]): void {
  const box = shell.doc.getElementById("chips");
  box?.replaceChildren(...chips.map((c) => partElement(shell.doc, cmdPart(c))));
}

export function inputOf(shell: Shell): HTMLInputElement {
  return shell.doc.getElementById("input") as HTMLInputElement;
}

/** The typed text, the block cursor and the best completion behind it. */
export function drawPrompt(shell: Shell): void {
  const input = inputOf(shell);
  const caret = input.selectionStart ?? input.value.length;
  const typed = shell.doc.getElementById("typed");
  const ghost = shell.doc.getElementById("ghost");
  if (typed !== null) typed.textContent = input.value.slice(0, caret);
  if (ghost !== null) ghost.textContent = caret === input.value.length && shell.scene === undefined ? ghostFor(shell.data, input.value) : "";
}

export function setLine(shell: Shell, line: string): void {
  const input = inputOf(shell);
  input.value = line;
  input.setSelectionRange(line.length, line.length);
  drawPrompt(shell);
}

/** Run a line as if typed: from the prompt, a chip, a clicked command or a star. */
export function submit(shell: Shell, line: string): void {
  setLine(shell, "");
  if (shell.scene !== undefined) {
    sceneSubmit(shell, line);
    return;
  }
  const text = line.trim();
  if (text !== "") shell.session.history.push(text);
  shell.at = shell.session.history.length;
  shell.draft = "";
  const result = runCommand(shell.data, text, shell.session);
  if (result.cursor === undefined) delete shell.session.cursor;
  else shell.session.cursor = result.cursor;
  applyResult(shell, text, result);
}

export function applyResult(shell: Shell, text: string, result: Result): void {
  const { doc, win } = shell;
  if (result.effect === "clear") {
    doc.getElementById("scrollback")?.replaceChildren();
  } else {
    const block = printBlock(shell, text, result.rows);
    if (result.effect === "sky") moveSky(shell, block);
    if (result.open !== undefined) win.open(result.open, "_blank", "noopener");
  }
  if (result.effect === "plug") startScene(shell);
  else setChips(shell, result.chips);
}

/** `sky`: the night sky, moved to the end of the scrollback (or back, after `clear`). */
export function moveSky(shell: Shell, block: HTMLElement): void {
  const sky = shell.sky;
  if (sky === null) return;
  block.append(sky);
  sky.scrollIntoView({ block: "start" });
}

// ---- the scene ----

export function setMood(shell: Shell, dark: boolean, dead: boolean): void {
  const body = shell.doc.body;
  body.classList.toggle("dark", dark && !shell.calm);
  body.classList.toggle("dead", dead);
}

/** Add `rows` to `block` one every `gap` ms (all at once when calm), then call `done`. Announced once, as a whole. */
export function playRows(shell: Shell, block: HTMLElement, rows: Row[], gap: number, done: () => void): void {
  const { doc, win, calm } = shell;
  const scene = shell.scene;
  if (calm || rows.length === 0) {
    block.append(...rows.map((r) => rowElement(doc, r)));
    done();
    return;
  }
  block.setAttribute("aria-hidden", "true");
  rows.forEach((r, i) => {
    const timer = win.setTimeout(() => {
      const el = rowElement(doc, r);
      block.append(el);
      el.scrollIntoView({ block: "nearest" });
      if (i < rows.length - 1) return;
      block.removeAttribute("aria-hidden");
      const said = doc.getElementById("said");
      if (said !== null) said.textContent = rows.map(rowText).join("\n");
      done();
    }, gap * (i + 1));
    scene?.timers.push(timer);
  });
}

export function later(shell: Shell, ms: number, fn: () => void): void {
  if (shell.calm) {
    fn();
    return;
  }
  shell.scene?.timers.push(shell.win.setTimeout(fn, ms));
}

/** `kill`: the plug run's last lines, `^C`, and the page goes dark until the crew is started again. */
export function startScene(shell: Shell): void {
  const scene = sceneOf(shell.data);
  shell.scene = { phase: "before", timers: [] };
  setChips(shell, []);
  const block = printBlock(shell, null, [scene.intro]);
  playRows(shell, block, scene.before, 120, () => {
    later(shell, 600, () => {
      setMood(shell, true, true);
      const dead = printBlock(shell, null, scene.dead);
      dead.classList.add("lit");
      if (shell.scene !== undefined) shell.scene.phase = "dead";
      setChips(shell, ["npm run crew"]);
    });
  });
}

export function sceneSubmit(shell: Shell, line: string): void {
  if (shell.scene?.phase !== "dead") return;
  if (sceneAnswer(line) === "refuse") {
    printBlock(shell, line.trim(), [[part("Nothing runs here. Start the crew first.", "broke")]]).classList.add("lit");
    return;
  }
  const scene = sceneOf(shell.data);
  shell.scene.phase = "after";
  setMood(shell, false, false);
  for (const el of shell.doc.querySelectorAll(".lit")) el.classList.remove("lit");
  setChips(shell, []);
  const block = printBlock(shell, line.trim() === "" ? "npm run crew" : line.trim(), []);
  playRows(shell, block, scene.after, 120, () => {
    block.append(...scene.end.map((r) => rowElement(shell.doc, r)));
    // The visitor's `npm run crew` line opens the block: put it at the top, with the restart below it.
    block.scrollIntoView({ block: "start" });
    endScene(shell);
    setChips(shell, chipsFor(shell.data, "plug"));
  });
}

export function endScene(shell: Shell): void {
  for (const t of shell.scene?.timers ?? []) shell.win.clearTimeout(t);
  delete shell.scene;
  setMood(shell, false, false);
  for (const el of shell.doc.querySelectorAll(".lit")) el.classList.remove("lit");
}

/** Escape: out of the scene at any point. */
export function leaveScene(shell: Shell): void {
  if (shell.scene === undefined) return;
  endScene(shell);
  printBlock(shell, null, [[part("Left the scene.", "quiet")]]);
  setChips(shell, chipsFor(shell.data, ""));
}

// ---- keys ----

export function historyKey(shell: Shell, step: number): void {
  const { history } = shell.session;
  if (shell.at === history.length) shell.draft = inputOf(shell).value;
  shell.at = historyStep(history, shell.at, step);
  setLine(shell, history[shell.at] ?? shell.draft);
}

export function tabKey(shell: Shell): void {
  const { line, choices } = tabComplete(shell.data, inputOf(shell).value);
  setLine(shell, line);
  if (choices.length > 1) printBlock(shell, null, [[part(choices.map((c) => c.split(" ").at(-1)).join("  "), "quiet")]]);
}

/** Keys in the prompt. True when the page took the key. */
export function promptKey(shell: Shell, e: KeyboardEvent): boolean {
  const input = inputOf(shell);
  if (e.key === "Enter") submit(shell, input.value);
  else if (e.key === "ArrowUp" || e.key === "ArrowDown") historyKey(shell, e.key === "ArrowUp" ? -1 : 1);
  else if (e.key === "Tab" && input.value !== "" && !e.shiftKey) tabKey(shell);
  else if (e.key === "l" && e.ctrlKey) applyResult(shell, "clear", runCommand(shell.data, "clear", shell.session));
  else return false;
  e.preventDefault();
  return true;
}

/** Keys anywhere: Escape leaves the scene, a printable key goes to the prompt unless an input or the sky has it. */
export function pageKey(shell: Shell, e: KeyboardEvent): void {
  if (e.key === "Escape") {
    leaveScene(shell);
    return;
  }
  const target = e.target as HTMLElement | null;
  const tag = target?.tagName ?? "";
  const inSky = typeof target?.closest === "function" && target.closest("#sky") !== null;
  if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey || tag === "INPUT" || tag === "TEXTAREA" || inSky) return;
  inputOf(shell).focus();
}

// ---- the sky ----

export function markOf(target: EventTarget | null): HTMLElement | null {
  return ((target as HTMLElement | null)?.closest?.("[data-item]") as HTMLElement | null | undefined) ?? null;
}

export function marksOf(shell: Shell): HTMLElement[] {
  return [...shell.doc.querySelectorAll<HTMLElement>("#field [data-item]")].sort((a, b) => Number(a.dataset.t) - Number(b.dataset.t));
}

export function pointAt(shell: Shell, mark: HTMLElement | null): void {
  const item = shell.data.items.find((i) => i.id === mark?.dataset.item);
  const info = shell.doc.getElementById("sky-info");
  if (info !== null) info.textContent = item === undefined ? skyHint(shell.touch === true) : markLine(shell.data, item);
}

/** Arrow keys from star to star while the sky has the focus. */
export function skyKey(shell: Shell, e: KeyboardEvent): void {
  const steps: Record<string, number> = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 };
  const step = steps[e.key];
  if (step === undefined) return;
  const marks = marksOf(shell);
  const at = marks.indexOf(markOf(e.target) as HTMLElement);
  const next = marks[at === -1 ? 0 : Math.min(marks.length - 1, Math.max(0, at + step))];
  e.preventDefault();
  next?.focus();
}

export function wireSky(shell: Shell): void {
  const sky = shell.doc.getElementById("sky");
  if (sky === null) return;
  sky.addEventListener("pointerover", (e) => pointAt(shell, markOf(e.target)));
  sky.addEventListener("focusin", (e) => pointAt(shell, markOf(e.target)));
  sky.addEventListener("pointerout", () => pointAt(shell, null));
  sky.addEventListener("focusout", () => pointAt(shell, null));
  sky.addEventListener("keydown", (e) => skyKey(shell, e));
  sky.addEventListener("click", (e) => {
    const mark = markOf(e.target);
    if (mark === null || e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    submit(shell, `show ${mark.dataset.item ?? ""}`);
  });
}

/** The first time: the stars come out one after another within 2.5 s. A key or a click shows them all. */
export function revealStars(shell: Shell): void {
  const { win, doc } = shell;
  let seen = true;
  try {
    seen = win.localStorage.getItem("night-crew-seen") !== null;
    win.localStorage.setItem("night-crew-seen", "yes");
  } catch {
    // No storage: show them at once.
  }
  const marks = marksOf(shell);
  if (seen || shell.calm || marks.length === 0) return;
  const timers: number[] = [];
  const show = (m: HTMLElement): void => {
    m.style.visibility = "";
  };
  const all = (): void => {
    for (const t of timers) win.clearTimeout(t);
    marks.forEach(show);
    doc.removeEventListener("keydown", all);
    doc.removeEventListener("pointerdown", all);
  };
  marks.forEach((m, i) => {
    m.style.visibility = "hidden";
    timers.push(win.setTimeout(() => show(m), Math.round(((i + 1) * 2500) / marks.length)));
  });
  doc.addEventListener("keydown", all);
  doc.addEventListener("pointerdown", all);
}

export function startShell(doc: Document, win: Window): Shell {
  const data = JSON.parse(doc.getElementById("data")?.textContent ?? "") as ShellData;
  const shell: Shell = { doc, win, data, session: { history: [] }, calm: win.matchMedia("(prefers-reduced-motion: reduce)").matches, touch: win.matchMedia("(pointer: coarse)").matches, at: 0, draft: "", sky: doc.getElementById("sky-block") };
  const input = inputOf(shell);
  input.addEventListener("keydown", (e) => promptKey(shell, e));
  for (const type of ["input", "select", "keyup", "click"]) input.addEventListener(type, () => drawPrompt(shell));
  doc.addEventListener("keydown", (e) => pageKey(shell, e));
  doc.addEventListener("click", (e) => {
    const run = (e.target as HTMLElement | null)?.closest?.("[data-run]")?.getAttribute("data-run");
    if (run !== null && run !== undefined) submit(shell, run);
  });
  doc.documentElement.setAttribute("data-js", "yes");
  wireSky(shell);
  revealStars(shell);
  setChips(shell, chipsFor(data, ""));
  drawPrompt(shell);
  pointAt(shell, null);
  // With a finger the keyboard would cover the page: the chips are the way in there.
  if (shell.touch !== true) input.focus({ preventScroll: true });
  return shell;
}

/** What a line typed while the crew is dead does. */
export function sceneAnswer(line: string): "restart" | "refuse" {
  const text = wordsOf(line.trim().toLowerCase()).join(" ");
  return ["npm run crew", "resume", ""].includes(text) ? "restart" : "refuse";
}

export const SHELL_FUNCTIONS = [
  part, cmdPart, rowText, clockOf, timeOfDay, endedOf, signOfKind, markLine, agentNames, plural,
  commandList, commandWords, commandOf, jokeFor, editDistance, nearestCommand, wordsOf, runCommand, commandResult, unknownResult, openResult,
  aboutRows, helpRows, sampleId, helpShortRows, noScriptRows, skyHeadline, skyHint,
  countEvents, agentDeeds, agentJobs, agentRows, toolRows, prLink, mistakeRows, historyRows,
  findItem, traceText, resultRow, unknownItemRows, showResult, showChips, listRows,
  logResult, logRow, logPage, chipsFor, argOptions, completions, commonStart, tabComplete, ghostFor, historyStep,
  plugRow, sceneOf, sceneAnswer,
  partElement, rowElement, printBlock, setChips, inputOf, drawPrompt, setLine, submit, applyResult, moveSky,
  setMood, playRows, later, startScene, sceneSubmit, endScene, leaveScene,
  historyKey, tabKey, promptKey, pageKey, markOf, marksOf, pointAt, skyKey, wireSky, revealStars, startShell,
];
