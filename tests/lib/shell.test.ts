import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dayText, gateOf, laterWords, linksOf, plugScene, readNight, readReplayData, rowsHtml, shellHtml } from "../../src/lib/shell.js";
import type { LogEvent } from "../../src/lib/types.js";
import { PLUG_ROWS, plugLine, writePlug, writeSite } from "../fixtures/shell.js";

let root: string;
let runDir: string;
let plugDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nc-shell-"));
  ({ runDir, plugDir } = writeSite(root));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const events = (rows = PLUG_ROWS): LogEvent[] => rows.map((r) => JSON.parse(plugLine(r)) as LogEvent);

describe("readNight", () => {
  it("takes the items from the replay page and the gate from the metrics", () => {
    const { data } = readNight(runDir, plugDir, {});
    expect(data.runId).toBe("2026-12-20-2300");
    expect(data.day).toBe("2026-12-20");
    expect(data.items.map((i) => [i.id, i.end?.kind])).toEqual([["NC-001", "merged"], ["NC-002", "skipped"], ["NC-003", "fixed"]]);
    expect(data.open).toEqual([20, 18]);
    expect(data.restarts).toBe(1);
    expect(data.gate).toBe("passed");
    expect(data.links).toMatchObject({ replay: "runs/2026-12-20-2300/REPLAY.html", report: "runs/2026-12-20-2300/MORNING_REPORT.html", fulllog: "runs/2026-12-20-2300/run.log" });
  });

  it("fails clearly without the run folder, the replay or the plug log", () => {
    expect(() => readNight(join(root, "runs", "nope"), plugDir)).toThrow("there is no run folder");
    expect(() => readNight(runDir, join(root, "runs", "nope"))).toThrow("there is no run log in");
    rmSync(join(runDir, "REPLAY.html"));
    expect(() => readNight(runDir, plugDir)).toThrow("REPLAY.html is missing: write it with npm run replay -- <run-id>");
  });
});

describe("readReplayData", () => {
  it("refuses a page without data or with data of another shape", () => {
    const dir = join(root, "other");
    mkdirSync(dir);
    writeFileSync(join(dir, "REPLAY.html"), "<html></html>");
    expect(() => readReplayData(dir)).toThrow("has no replay data");
    writeFileSync(join(dir, "REPLAY.html"), '<script type="application/json" id="data">{"runId":1}</script>');
    expect(() => readReplayData(dir)).toThrow("unknown shape");
  });
});

describe("plugScene", () => {
  it("takes the last 10 lines from run_start to the restart, then up to the next Tirion run", () => {
    const scene = plugScene(events(), { MY_TOKEN: "hunter2secret" });
    expect(scene.date).toBe("December 23");
    expect(scene.before).toHaveLength(10);
    expect(scene.before[0]).toEqual({ time: "00:32:32", agent: "scout", item: "NC-102", text: "NC-102 queued.", event: "item_added" });
    expect(scene.before.at(-1)?.event).toBe("pr_opened");
    expect(scene.after.map((l) => l.event)).toEqual(["restart_detected", "resume", "gate_fail", "tirion_start"]);
    expect(scene.after[0]?.item).toBe("------");
    expect(scene.later).toBe("NC-176 itself was given up later: SonarQube said no twice.");
  });

  it("starts at run_start even when it is the first line, and masks secrets", () => {
    const rows = PLUG_ROWS.slice(1).map((r) => (r[2] === "resume" ? ([r[0], r[1], r[2], "Resuming with hunter2secret", r[4]] as typeof r) : r));
    const scene = plugScene(events(rows), { MY_TOKEN: "hunter2secret" });
    expect(scene.after[1]?.text).toBe("Resuming with ***");
  });

  it("fails clearly for a run without a restart", () => {
    expect(() => plugScene(events(PLUG_ROWS.filter((r) => r[2] !== "restart_detected")))).toThrow("has no restart in its log");
  });

  it("says what became of the resumed item only when the log says it was given up", () => {
    const all = events();
    expect(laterWords(all, undefined)).toBeUndefined();
    expect(laterWords(all, "NC-182")).toBeUndefined();
    expect(laterWords(all.filter((e) => e.event !== "gate_fail"), "NC-176")).toBe("NC-176 itself was given up later.");
    expect(laterWords(all.filter((e) => !e.ts.includes("00:36:36")), "NC-176")).toBe("NC-176 itself was given up later: SonarQube said no once.");
    const three = [...all, { ...all.find((e) => e.event === "gate_fail") } as LogEvent];
    expect(laterWords(three, "NC-176")).toContain("3 times");
    const plain = plugScene(events(PLUG_ROWS.filter((r) => r[2] !== "skipped")));
    expect(plain.later).toBeUndefined();
  });
});

describe("gateOf and the small helpers", () => {
  it("reads the last gate of the night", () => {
    expect(gateOf(runDir)).toBe("passed");
    writeFileSync(join(runDir, "metrics.jsonl"), `${JSON.stringify({ ts: "2026-12-21T00:31:00+05:30", qualityGate: "ERROR" })}\n`);
    expect(gateOf(runDir)).toBe("failed");
    writeFileSync(join(runDir, "metrics.jsonl"), "");
    expect(gateOf(runDir)).toBe("unknown");
  });

  it("writes dates, links and rows", () => {
    expect(dayText("2026-01-05T00:10:00+05:30")).toBe("January 5");
    expect(linksOf("a b").replay).toBe("runs/a%20b/REPLAY.html");
    expect(rowsHtml([[{ text: "<i>", role: "quiet" }, { text: "go", role: "command", run: 'show "x"' }, { text: "PR", role: "link", href: "https://x/?a=1&b" }]])).toBe(
      '<p class="row"><span class="r-quiet">&lt;i&gt;</span><button type="button" class="r-command" data-run="show &quot;x&quot;">go</button><a class="r-link" href="https://x/?a=1&amp;b" target="_blank" rel="noopener">PR</a></p>',
    );
    expect(rowsHtml([[{ text: "00:32", role: "quiet", cut: true }, { text: " a<b", role: "quiet" }]])).toBe(
      '<p class="row cut" title="00:32 a&lt;b"><span class="r-quiet">00:32</span><span class="r-quiet"> a&lt;b</span></p>',
    );
  });

  it("takes the video and the code from the config's siteLinks, and only web addresses", () => {
    expect(linksOf("r", { video: "https://v.example/", code: "https://c.example/" })).toMatchObject({ video: "https://v.example/", code: "https://c.example/" });
    expect(linksOf("r")).toMatchObject({ video: "", code: "" });
    expect(linksOf("r", { video: "", code: "javascript:alert(1)" })).toMatchObject({ video: "", code: "" });
  });
});

describe("shellHtml", () => {
  it("is one page with the replay's policy, the three commands and the sky's marks", () => {
    const html = shellHtml(readNight(runDir, plugDir, {}));
    expect(html).toContain(`content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:"`);
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('<meta property="og:title" content="Night Crew">');
    expect(html).toContain('<meta property="og:description" content="Night Crew: five AI agents');
    expect(html).toContain("<span> night-crew --about</span>");
    expect(html).toContain("<span> sky 2026-12-20</span>");
    expect(html).toContain("<span> help --short</span>");
    expect(html).toContain('<span class="r-plain big">NIGHT CREW</span>');
    expect(html).toContain('data-item="NC-001"');
    expect(html).toContain('role="log" aria-live="polite"');
    expect(html).toContain('<a href="index.html" aria-current="page">1:shell*</a>');
    expect(html).toContain('<a href="runs/2026-12-20-2300/REPLAY.html">2:replay</a>');
    expect(html).toContain("gate on main: passed");
    expect(html).toContain("startShell(document, window);");
    expect(html).not.toMatch(/src="http|href="\/\//);
  });

  it("says only where the choices are with JavaScript, and links the pages without it", () => {
    const html = shellHtml(readNight(runDir, plugDir, {}, { video: "https://v.example/", code: "https://c.example/" }));
    expect(html).toContain('<div class="js"><p class="row"><span class="r-plain">Type a command, or pick one below. </span><button type="button" class="r-command" data-run="help">help</button>');
    expect(html).toContain('<div class="nojs"><p class="row"><span class="r-plain">This shell needs JavaScript. Open:</span></p>');
    expect(html).toContain('<a class="r-link" href="https://v.example/" target="_blank" rel="noopener">the video</a>');
    expect(html).toContain("[data-js] .nojs{display:none}");
    expect(html).toContain('<a href="https://v.example/">5:video</a><a href="https://c.example/">6:code</a>');
  });

  it("gives the sky the page's whole width, and cuts the plug scene's lines at every width, phones too", () => {
    const html = shellHtml(readNight(runDir, plugDir, {}));
    expect(html).toContain(".block>#sky{max-width:none}");
    expect(html).toContain("\n.row.cut{white-space:pre;overflow:hidden;text-overflow:ellipsis}\n");
    expect(html).not.toMatch(/@media\([^)]*\)\{\.row\.cut/);
    expect(html).not.toContain("5:video");
    expect(html).not.toContain("6:code");
  });

  it("escapes every text from the log", () => {
    const html = shellHtml(readNight(runDir, plugDir, {}));
    expect(html).not.toContain("<b>not</b>");
    expect(html).not.toContain("<b>https://github.com/o/r/pull/147</b>");
    expect(html.match(/<\/script>/g)).toHaveLength(2);
  });

  it("writes the same page for the same folders", () => {
    expect(shellHtml(readNight(runDir, plugDir, {}))).toBe(shellHtml(readNight(runDir, writePlug(root), {})));
  });
});
