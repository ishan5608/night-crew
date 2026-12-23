import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readNight } from "../../src/lib/shell.js";
import {
  agentDeeds, chipsFor, commandOf, completions, editDistance, endedOf, findItem, ghostFor, helpShortRows, historyRows, historyStep, logResult, markLine,
  mistakeRows, nearestCommand, noScriptRows, plugRow, rowText, runCommand, sceneAnswer, showResult, skyHeadline, skyHint, startShell, tabComplete, timeOfDay,
  traceText,
  type Result, type Session, type ShellData,
} from "../../src/lib/shellpage.js";
import { FakeDocument, FakeWindow, type FakeElement, type FakeWindowOptions } from "../fixtures/fake-dom.js";
import { writeSite } from "../fixtures/shell.js";

const root = mkdtempSync(join(tmpdir(), "nc-shellpage-"));
const { runDir, plugDir } = writeSite(root);
const data: ShellData = readNight(runDir, plugDir, {}, { video: "https://v.example/demo", code: "https://c.example/code" }).data;
afterAll(() => rmSync(root, { recursive: true, force: true }));

const fresh = (): Session => ({ history: [] });
const run = (line: string, session = fresh()): Result => runCommand(data, line, session);
const lines = (r: Result): string[] => r.rows.map(rowText);
const DEFAULT_CHIPS = ["show NC-001", "agents", "mistakes", "pull the plug"];

describe("commands", () => {
  it("knows every name and alias", () => {
    expect(commandOf("pull the plug")).toBe("kill");
    expect(commandOf("PLUG")).toBe("kill");
    expect(commandOf("kill")).toBe("kill");
    expect(commandOf("why NC-001")).toBe("show");
    expect(commandOf("night-crew --about")).toBe("about");
    expect(commandOf("night-crew")).toBe("about");
    expect(commandOf("nope")).toBeUndefined();
  });

  it("prints help in three groups, and a short help that only points at the chips below", () => {
    const help = lines(run("help"));
    expect(help).toContain("look around");
    expect(help).toContain("open");
    expect(help).toContain("try");
    expect(help.some((l) => l.includes("show <id | #PR>"))).toBe(true);
    const short = run("help --short");
    expect(lines(short)).toEqual(["Type a command, or pick one below. help lists them all."]);
    expect(short.rows[0]?.flatMap((p) => (p.run === undefined ? [] : [p.run]))).toEqual(["help"]);
    expect(short.rows).toEqual(helpShortRows());
  });

  it("links the pages that have an address when there is no JavaScript", () => {
    const rows = noScriptRows(data);
    expect(rowText(rows[0] ?? [])).toBe("This shell needs JavaScript. Open:");
    expect(rows[1]?.flatMap((p) => (p.href === undefined ? [] : [p.href]))).toEqual([
      "runs/2026-12-20-2300/REPLAY.html",
      "runs/2026-12-20-2300/MORNING_REPORT.html",
      "https://v.example/demo",
      "https://c.example/code",
    ]);
    const bare = noScriptRows({ ...data, links: { ...data.links, video: "", code: "" } });
    expect(rowText(bare[1] ?? [])).toBe("the replay  the report");
  });

  it("tells about the crew", () => {
    const about = run("night-crew --about");
    expect(about.rows[0]?.[0]).toMatchObject({ text: "NIGHT CREW", size: "big" });
    expect(lines(about)[1]).toBe("You sleep. Five AI agents fix your SonarQube findings, one small pull request at a time.");
    expect(about.rows[2]?.[0]?.role).toBe("quiet");
  });

  it("counts what each agent did from the log", () => {
    expect(agentDeeds(data)).toEqual({
      scout: "scanned SonarQube 2 times",
      planner: "wrote 1 brief",
      builder: "ran Tirion 3 times",
      gatekeeper: "merged 1 pull request and said no 2 times",
      reporter: "wrote the morning report",
    });
    const agents = run("agents");
    expect(lines(agents)[0]).toContain("Reads SonarQube");
    expect(agents.chips).toEqual(["log builder", "merged", "mistakes", "pull the plug"]);
  });

  it("lists merged and given up items, with why", () => {
    const merged = run("merged");
    expect(lines(merged)[0]).toBe("1 pull request merged:");
    expect(lines(merged)[1]).toContain("● 23:12  NC-001  PR #7");
    expect(merged.chips).toEqual(["show NC-001", "failed", "mistakes", "replay"]);
    const failed = run("failed");
    expect(lines(failed)[0]).toBe("1 item given up:");
    expect(lines(failed)[1]).toContain("× 23:32  NC-002");
    expect(lines(failed)[1]).toContain("not");
    expect(failed.chips[0]).toBe("show NC-002");
  });

  it("tells the mistakes, with the repair", () => {
    const rows = mistakeRows({ ...data, mistakes: { ids: ["NC-001", "NC-002"], repair: "https://x/pull/146" } });
    expect(rowText(rows[0] ?? [])).toBe("Two merged fixes renamed a public parameter and broke callers. All 765 tests had passed.");
    expect(rows[1]?.map((p) => p.run).filter(Boolean)).toEqual(["show NC-001", "show NC-002"]);
    expect(rowText(rows[2] ?? [])).toBe("The crew now compares the public API before and after every fix.");
    expect(rows[3]?.map((p) => p.href).filter(Boolean)).toEqual(["https://github.com/o/r/pull/7", "https://x/pull/146"]);
    expect(run("mistakes").chips).toEqual(["show NC-013", "show NC-004", "tools", "code"]);
  });

  it("opens pages and prints their link first", () => {
    const replay = run("replay");
    expect(replay.open).toBe("runs/2026-12-20-2300/REPLAY.html");
    expect(lines(replay)).toEqual(["Opening runs/2026-12-20-2300/REPLAY.html"]);
    expect(run("report").open).toBe("runs/2026-12-20-2300/MORNING_REPORT.html");
    expect(run("video").open).toBe("https://v.example/demo");
    expect(run("code").open).toBe("https://c.example/code");
    expect(run("sonar").open).toBe("https://sonarcloud.io/summary/overall?id=ishan5608_night-crew");
    expect(run("fulllog").open).toBe("runs/2026-12-20-2300/run.log");
    expect(run("tools").rows).toHaveLength(3);
    const bare = runCommand({ ...data, links: { ...data.links, video: "" } }, "video", fresh());
    expect(bare.open).toBeUndefined();
    expect(lines(bare)).toEqual(["This site has no address for the video."]);
  });

  it("has effects for clear, sky and kill, and keeps quiet on an empty line", () => {
    expect(run("clear").effect).toBe("clear");
    expect(run("sky").effect).toBe("sky");
    for (const alias of ["kill", "pull the plug", "plug"]) expect(run(alias)).toEqual({ rows: [], chips: [], effect: "plug" });
    expect(run("   ")).toEqual({ rows: [], chips: DEFAULT_CHIPS });
  });

  it("shows the history", () => {
    expect(lines(run("history"))).toEqual(["Nothing typed yet."]);
    expect(lines(run("history", { history: ["agents", "log"] }))).toEqual(["   1  agents", "   2  log"]);
    expect(historyRows(["a"])[0]?.[2]?.run).toBe("a");
  });

  it("answers the jokes in one line", () => {
    expect(lines(run("sudo merge"))).toEqual(["Nice try. Not even the crew can merge without SonarQube."]);
    expect(lines(run("git push --force"))).toEqual(["remote: main is protected. The crew has never pushed to it."]);
    expect(lines(run("rm -rf /"))).toEqual(["Blocked. Tests can't be deleted either."]);
    expect(lines(run("coffee"))).toEqual(["Brewing. Your morning report is ready when it is."]);
    expect(lines(run("exit"))).toEqual(["The crew works until 05:01. You can close the tab."]);
    expect(lines(run("whoami"))).toEqual(["Someone who should be asleep."]);
  });

  it("suggests a command at most two edits away", () => {
    expect(editDistance("kitten", "sitting")).toBe(3);
    expect(editDistance("", "ab")).toBe(2);
    expect(lines(run("lgo"))).toEqual(["lgo: not a command. Did you mean log?"]);
    expect(nearestCommand("agnts")).toBe("agents");
    expect(nearestCommand("xyzzyq")).toBeUndefined();
    expect(lines(run("xyzzyq"))).toEqual(["Type help to see what works here."]);
    expect(run("lgo").chips).toEqual(DEFAULT_CHIPS);
  });
});

describe("show", () => {
  it("shows a merged item with its trace, result, PR and replay link", () => {
    const r = showResult(data, "nc-1");
    const text = lines(r);
    expect(text[0]).toBe("NC-001  Remove this <b>redundant</b> return.");
    expect(text[1]).toBe("boltons/a.py:5");
    expect(text[2]).toBe("23:02  planner     wrote the plan");
    expect(text).toContain("23:03  builder     Tirion is fixing it");
    expect(text.some((l) => l.startsWith("● merged at 23:12 · "))).toBe(true);
    const links = r.rows.at(-1)?.map((p) => p.href).filter(Boolean);
    expect(links).toEqual(["https://github.com/o/r/pull/7", "runs/2026-12-20-2300/REPLAY.html#at=23:02&play"]);
    expect(r.chips).toEqual(["show NC-002", "log 23:02", "merged", "pull the plug"]);
    expect(lines(run("why #7"))).toEqual(text);
  });

  it("shows a given-up item, one fixed by another merge, and a fix that broke callers", () => {
    const given = lines(showResult(data, "NC-002"));
    expect(given.some((l) => l.startsWith("× given up at 23:32 · "))).toBe(true);
    expect(showResult(data, "NC-002").chips).toContain("failed");
    expect(lines(showResult(data, "NC-003")).some((l) => l.startsWith("Already fixed by another merge"))).toBe(true);
    const broke = lines(showResult({ ...data, mistakes: { ids: ["NC-001"], repair: "https://x/146" } }, "NC-001"));
    expect(broke).toContain("It renamed a public parameter and broke callers. Repaired in https://x/146");
  });

  it("tells a look-up again and a give-up in plain words, the give-up without its reason", () => {
    const at = (text: string): string => traceText({ t: 0, agent: "scout", item: "NC-002", event: "x", text }, "NC-002");
    expect(at("Looked up NC-002 again after a merge")).toBe("looked it up again after a merge");
    expect(at("Gave up on NC-002: SonarQube said no: new coverage 15.8%")).toBe("gave up on it");
    expect(at("SonarQube confirms that NC-002 is fixed")).toBe("SonarQube confirms it is fixed");
  });

  it("explains ids for an unknown item and names three real ones", () => {
    const r = run("show NC-999");
    expect(lines(r)[0]).toBe("No item NC-999 in this night.");
    expect(lines(r)[1]).toBe("Ids look like NC-018, or #102 for a pull request. Three real ones:");
    expect(r.rows[2]?.flatMap((p) => (p.run === undefined ? [] : [p.run]))).toEqual(["show NC-001", "show NC-002"]);
    expect(lines(run("show"))[0]).toBe("show needs an item.");
    expect(findItem(data, "#99")).toBeUndefined();
    expect(findItem(data, "nc001")?.id).toBe("NC-001");
  });
});

describe("log", () => {
  it("pages 12 lines from the start with more", () => {
    const first = run("log");
    expect(first.rows).toHaveLength(13);
    expect(lines(first)[0]).toBe("23:00  crew        ------  The night starts");
    expect(lines(first).at(-1)).toBe(`more  ${data.events.length - 12} lines left`);
    expect(first.cursor).toEqual({ from: 12 });
    expect(first.chips).toEqual(["more", "agents", "merged", "pull the plug"]);
    const second = run("more", { history: [], cursor: { from: 12 } });
    expect(second.rows).toHaveLength(data.events.length - 12 + 1);
    expect(lines(second).at(-1)).toBe("That was the end of the night's log.");
    expect(second.cursor).toBeUndefined();
  });

  it("filters by agent and time", () => {
    expect(timeOfDay(data, "23:30")).toBe(1800);
    expect(timeOfDay(data, "00:10")).toBe(4200);
    expect(timeOfDay(data, "25:00")).toBeUndefined();
    const builder = lines(logResult(data, ["builder"]));
    expect(builder.slice(0, -1).every((l) => l.includes("builder"))).toBe(true);
    const late = lines(run("log gatekeeper 23:30"));
    expect(late[0]).toContain("23:31  gatekeeper  NC-002");
    expect(lines(run("log 05:00"))).toEqual(["Nothing in the log after that time."]);
    expect(lines(run("log foo"))).toEqual(["log takes an agent and a time, like log builder 02:14."]);
    expect(lines(run("log 99:99"))[0]).toContain("log takes an agent");
  });
});

describe("completion and history", () => {
  it("completes commands, ids and agents", () => {
    expect(completions(data, "he")).toEqual(["help", "history"].filter((c) => c.startsWith("he")));
    expect(completions(data, "pull")).toEqual(["pull the plug"]);
    expect(completions(data, "log b")).toEqual(["log builder"]);
    expect(completions(data, "show #")).toEqual(["show #7", "show #8"]);
    expect(completions(data, "")).toEqual([]);
    expect(tabComplete(data, "sh")).toEqual({ line: "show ", choices: [] });
    expect(tabComplete(data, "show nc-001")).toEqual({ line: "show NC-001", choices: [] });
    expect(tabComplete(data, "show NC-00")).toEqual({ line: "show NC-00", choices: ["show NC-001", "show NC-002", "show NC-003"] });
    expect(tabComplete(data, "zz")).toEqual({ line: "zz", choices: [] });
    expect(ghostFor(data, "agen")).toBe("ts");
    expect(ghostFor(data, "agents")).toBe("");
  });

  it("moves through the history within its ends", () => {
    expect(historyStep(["a", "b"], 2, -1)).toBe(1);
    expect(historyStep(["a", "b"], 0, -1)).toBe(0);
    expect(historyStep(["a", "b"], 2, 1)).toBe(2);
  });

  it("knows what restarts the crew", () => {
    for (const line of ["npm run crew", " npm  run crew ", "resume", ""]) expect(sceneAnswer(line)).toBe("restart");
    expect(sceneAnswer("ls")).toBe("refuse");
  });

  it("suggests chips after each command", () => {
    expect(chipsFor(data, "tools")).toEqual(["agents", "code", "sonar", "pull the plug"]);
    expect(chipsFor(data, "open")).toEqual(["show NC-001", "agents", "pull the plug"]);
    expect(run("help").chips).toEqual(DEFAULT_CHIPS);
    for (const c of ["help", "agents", "merged", "failed", "mistakes", "tools", "log", "replay", "history"]) {
      const chips = run(c).chips;
      expect(chips.length).toBeGreaterThanOrEqual(3);
      expect(chips.length).toBeLessThanOrEqual(4);
    }
  });
});

describe("the sky's texts", () => {
  it("has the headline and the line about a mark", () => {
    expect(rowText(skyHeadline(data))).toBe("1 merged  1 given up  20 → 18 open issues  2 h");
    expect(rowText(skyHeadline({ ...data, restarts: 0 }))).toContain("2 h, nobody watching");
    expect(rowText(skyHeadline({ ...data, open: null }))).toBe("1 merged  1 given up  2 h");
    const first = endedOf(data)[0];
    expect(first === undefined ? "" : markLine(data, first)).toMatch(/^23:12 · PR #7 · NC-001 · /);
  });
});

// ---- the page ----

function page(opts: FakeWindowOptions = {}) {
  const doc = new FakeDocument();
  const win = new FakeWindow(opts);
  doc.add("data", "script").textContent = JSON.stringify(data);
  const scrollback = doc.add("scrollback");
  const skyBlock = doc.add("sky-block", "section", scrollback);
  const sky = doc.add("sky", "section", skyBlock);
  const field = doc.add("field", "div", sky);
  const marks = endedOf(data).map((i) => {
    const m = doc.createElement("a");
    m.setAttribute("data-item", i.id);
    m.setAttribute("data-t", String(i.end?.t));
    field.append(m);
    return m;
  });
  doc.add("sky-info", "p", skyBlock);
  doc.add("chips");
  const input = doc.add("input", "input");
  doc.add("typed", "span");
  doc.add("ghost", "span");
  doc.add("said", "p");
  const shell = startShell(doc as unknown as Document, win as unknown as Window);
  const type = (text: string): void => {
    input.value = text;
    input.selectionStart = text.length;
    input.fire("input");
  };
  const press = (key: string, rest: Record<string, unknown> = {}): boolean => input.fire("keydown", { key, ...rest });
  const enter = (text: string): boolean => {
    type(text);
    return press("Enter");
  };
  const text = (id: string): string => doc.getElementById(id)?.textContent ?? "";
  const chips = (): string[] => (doc.getElementById("chips")?.children ?? []).map((c) => c.textContent);
  const blocks = (): FakeElement[] => scrollback.children.filter((c) => c.classList.contains("block"));
  const last = (): string => blocks().at(-1)?.textContent ?? "";
  const body = (): string => doc.body.className;
  return { doc, win, shell, input, marks, sky, scrollback, type, press, enter, text, chips, blocks, last, body };
}

describe("startShell", () => {
  it("starts with chips and the prompt focused, but not with a finger, where the sky says Tap", () => {
    const p = page();
    expect(p.chips()).toEqual(DEFAULT_CHIPS);
    expect(p.doc.activeElement).toBe(p.input);
    expect(p.text("sky-info")).toBe("Every star is a pull request that merged. Point at one.");
    expect(p.doc.documentElement.getAttribute("data-js")).toBe("yes");
    const phone = page({ phone: true });
    expect(phone.doc.activeElement).toBeNull();
    expect(phone.text("sky-info")).toBe("Every star is a pull request that merged. Tap one.");
    phone.marks[0]?.fire("pointerover");
    phone.sky.fire("pointerout");
    expect(phone.text("sky-info")).toBe(skyHint(true));
  });

  it("runs a command on Enter, prints it with its output and changes the chips", () => {
    const p = page();
    expect(p.enter("agents")).toBe(true);
    expect(p.last()).toContain("you@night-crew:~$ agents");
    expect(p.last()).toContain("that night: ran Tirion 3 times");
    expect(p.chips()).toEqual(["log builder", "merged", "mistakes", "pull the plug"]);
    expect(p.input.value).toBe("");
    expect(p.blocks().at(-1)?.scrolled).toBe(1);
    expect(p.shell.session.history).toEqual(["agents"]);
  });

  it("runs a clicked chip or command and opens pages", () => {
    const p = page();
    p.doc.getElementById("chips")?.children[0]?.fire("click");
    expect(p.last()).toContain("show NC-001");
    p.enter("replay");
    expect(p.win.opened).toEqual(["runs/2026-12-20-2300/REPLAY.html"]);
  });

  it("pages the log with more", () => {
    const p = page();
    p.enter("log");
    expect(p.shell.session.cursor).toEqual({ from: 12 });
    p.enter("more");
    expect(p.last()).toContain("That was the end of the night's log.");
    expect(p.shell.session.cursor).toBeUndefined();
  });

  it("walks the history with Up and Down and keeps the line being typed", () => {
    const p = page();
    p.enter("agents");
    p.enter("merged");
    p.type("he");
    p.press("ArrowUp");
    expect(p.input.value).toBe("merged");
    p.press("ArrowUp");
    p.press("ArrowUp");
    expect(p.input.value).toBe("agents");
    p.press("ArrowDown");
    p.press("ArrowDown");
    expect(p.input.value).toBe("he");
  });

  it("completes with Tab, shows the choices, and leaves Tab alone on an empty prompt", () => {
    const p = page();
    p.type("agen");
    expect(p.text("ghost")).toBe("ts");
    expect(p.text("typed")).toBe("agen");
    expect(p.press("Tab")).toBe(true);
    expect(p.input.value).toBe("agents");
    p.type("show NC-00");
    p.press("Tab");
    expect(p.last()).toBe("NC-001  NC-002  NC-003");
    p.type("");
    expect(p.press("Tab")).toBe(false);
    expect(p.press("x")).toBe(false);
  });

  it("clears with Ctrl+L, and sky brings the sky back", () => {
    const p = page();
    p.press("l", { ctrlKey: true });
    expect(p.scrollback.children).toHaveLength(0);
    p.enter("sky");
    expect(p.doc.getElementById("sky-block")).not.toBeNull();
    p.enter("clear");
    expect(p.scrollback.children).toHaveLength(0);
  });

  it("sends a printable key to the prompt unless the sky has the focus", () => {
    const p = page();
    p.doc.activeElement = null;
    p.doc.body.fire("keydown", { key: "Enter" });
    expect(p.doc.activeElement).toBeNull();
    p.marks[0]?.fire("keydown", { key: "a" });
    expect(p.doc.activeElement).toBeNull();
    p.doc.body.fire("keydown", { key: "a", ctrlKey: true });
    expect(p.doc.activeElement).toBeNull();
    p.doc.body.fire("keydown", { key: "a" });
    expect(p.doc.activeElement).toBe(p.input);
  });

  it("tells about the star pointed at, moves with arrows, and runs show on a click", () => {
    const p = page();
    const [first, second] = p.marks;
    first?.fire("pointerover");
    expect(p.text("sky-info")).toMatch(/^23:12 · PR #7 · NC-001 · /);
    p.sky.fire("pointerout");
    expect(p.text("sky-info")).toBe("Every star is a pull request that merged. Point at one.");
    expect(first?.fire("keydown", { key: "ArrowRight" })).toBe(true);
    expect(p.doc.activeElement).toBe(second);
    second?.fire("keydown", { key: "ArrowRight" });
    expect(p.doc.activeElement).toBe(second);
    second?.fire("keydown", { key: "ArrowLeft" });
    expect(p.doc.activeElement).toBe(first);
    expect(first?.fire("keydown", { key: "Home" })).toBe(false);
    expect(first?.fire("click", { ctrlKey: true })).toBe(false);
    expect(first?.fire("click")).toBe(true);
    expect(p.last()).toContain("you@night-crew:~$ show NC-001");
  });

  it("brings the stars out one after another on the first visit, all at once on a key", () => {
    const p = page();
    expect(p.marks.map((m) => m.style.visibility)).toEqual(["hidden", "hidden"]);
    p.win.wait(1250);
    expect(p.marks.map((m) => m.style.visibility)).toEqual(["", "hidden"]);
    p.win.wait(1250);
    expect(p.marks.map((m) => m.style.visibility)).toEqual(["", ""]);
    const q = page();
    q.doc.body.fire("keydown", { key: "Shift" });
    expect(q.marks.map((m) => m.style.visibility)).toEqual(["", ""]);
    expect(q.win.pending()).toBe(0);
  });

  it("shows the stars at once on a later visit, without storage, and with reduced motion", () => {
    const storage = new Map([["night-crew-seen", "yes"]]);
    for (const opts of [{ storage }, { storage: null }, { calm: true }]) {
      expect(page(opts).marks.map((m) => m.style.visibility)).toEqual([undefined, undefined]);
    }
  });
});

describe("pull the plug", () => {
  it("plays the lines, dies, refuses other commands, restarts and ends", () => {
    const p = page();
    p.enter("pull the plug");
    expect(p.last()).toBe("Replay of a real test, from the crew's log of December 23.");
    expect(p.chips()).toEqual([]);
    p.win.wait(120);
    expect(p.blocks().at(-1)?.children).toHaveLength(2);
    expect(p.blocks().at(-1)?.getAttribute("aria-hidden")).toBe("true");
    p.enter("agents");
    expect(p.last()).not.toContain("agents");
    p.win.wait(1080);
    expect(p.blocks().at(-1)?.getAttribute("aria-hidden")).toBeNull();
    expect(p.text("said").split("\n")).toHaveLength(10);
    expect(p.body()).toBe("");
    p.win.wait(600);
    expect(p.body()).toBe("dark dead");
    expect(p.last()).toBe("^CThe crew is dead. Its pull request is still open.Start it again.");
    expect(p.chips()).toEqual(["npm run crew"]);
    expect(p.text("ghost")).toBe("");
    p.enter("ls");
    expect(p.last()).toContain("Nothing runs here. Start the crew first.");
    expect(p.body()).toBe("dark dead");
    p.enter("npm run crew");
    expect(p.body()).toBe("");
    p.win.wait(480);
    const end = p.blocks().at(-1);
    expect(end?.textContent).toContain("Restart detected.");
    expect(end?.textContent).toContain("It asked git and GitHub what had already happened, and went on from there. In our drills: 15 kills, 15 clean restarts, nothing merged twice.");
    expect(end?.textContent).toContain("NC-176 itself was given up later: SonarQube said no twice.");
    const resume = end?.all().find((el) => el.textContent.startsWith("Resuming"));
    expect(resume?.className).toBe("r-good");
    expect(p.chips()).toEqual(["log crew", "agents", "report"]);
    expect(p.shell.scene).toBeUndefined();
    p.enter("agents");
    expect(p.last()).toContain("that night:");
  });

  it("keeps each line but resume on one line, in slate, with its whole text in the title", () => {
    const line = { time: "00:32:10", agent: "builder", item: "NC-176", text: "Tirion is fixing NC-176", event: "tirion_start" };
    const plain = plugRow(line);
    expect(plain[0]?.cut).toBe(true);
    expect(plain.every((x) => x.role === "quiet")).toBe(true);
    const resume = plugRow({ ...line, event: "resume", text: "Resuming NC-176 at the gate" });
    expect(resume[0]?.cut).toBeUndefined();
    expect(resume.map((x) => x.role)).toEqual(["quiet", "plain", "good"]);
    const p = page({ calm: true });
    p.enter("kill");
    const cut = p.scrollback.all().filter((el) => el.className === "row cut");
    expect(cut.length).toBeGreaterThan(0);
    expect(cut[0]?.getAttribute("title")).toBe(cut[0]?.textContent);
  });

  it("restarts with Enter on an empty prompt and with resume", () => {
    for (const line of ["", "resume"]) {
      const p = page();
      p.enter("kill");
      p.win.wait(1800);
      p.enter(line);
      p.win.wait(480);
      expect(p.last()).toContain("It asked git and GitHub");
    }
  });

  it("ends the scene with the visitor's npm run crew line scrolled to the top", () => {
    for (const calm of [false, true]) {
      const p = page({ calm });
      p.enter("kill");
      p.win.wait(1800);
      p.enter("");
      const block = p.blocks().at(-1);
      expect(block?.children[0]?.textContent).toBe("you@night-crew:~$ npm run crew");
      if (!calm) {
        expect(block?.scrolled).toBe(1);
        p.win.wait(480);
      }
      expect(p.last()).toContain("It asked git and GitHub");
      expect(block?.scrolled).toBe(2);
    }
  });

  it("leaves the scene with Escape at any point", () => {
    const p = page();
    p.enter("kill");
    p.win.wait(700);
    p.doc.body.fire("keydown", { key: "Escape" });
    expect(p.last()).toBe("Left the scene.");
    expect(p.win.pending()).toBe(0);
    expect(p.body()).toBe("");
    expect(p.chips()).toEqual(DEFAULT_CHIPS);
    p.doc.body.fire("keydown", { key: "Escape" });
    expect(p.last()).toBe("Left the scene.");
    const q = page();
    q.enter("kill");
    q.win.wait(1800);
    q.doc.body.fire("keydown", { key: "Escape" });
    expect(q.body()).toBe("");
  });

  it("shows everything at once and doesn't fade with reduced motion", () => {
    const p = page({ calm: true });
    p.enter("kill");
    expect(p.body()).toBe("dead");
    expect(p.chips()).toEqual(["npm run crew"]);
    p.enter("");
    expect(p.last()).toContain("It asked git and GitHub");
    expect(p.body()).toBe("");
  });
});
