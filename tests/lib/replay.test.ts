import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cut, homeOf, hourLabels, linksOf, markHeights, replayData, replayHtml, safeUrl, SKY, starSizes, writeReplay } from "../../src/lib/replay.js";
import type { ReplayData } from "../../src/lib/replaypage.js";
import { THEME } from "../../src/lib/theme.js";
import { ITEMS, logLine, PR, REPLAY_RUN, stamp, writeNight } from "../fixtures/replay.js";

let root: string;
let runDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nc-replay-"));
  runDir = writeNight(root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const min = (n: number): number => n * 60;
/** Replace the log by these lines. */
const relog = (...rows: Parameters<typeof logLine>[0][]): void => writeFileSync(join(runDir, "run.log.jsonl"), rows.map(logLine).join("\n"));
const textsOf = (dir = runDir): string[] => replayData(dir, { items: ITEMS }).events.map((e) => e.text);

describe("replayData", () => {
  it("reads the night, its length and its values over time", () => {
    const d = replayData(runDir, { items: ITEMS, timezone: "Asia/Kolkata" });
    expect(d).toMatchObject({ runId: REPLAY_RUN, zone: "Asia/Kolkata", offset: 330, start: stamp("23:00"), end: stamp("00:30:10"), length: min(90) + 10, over: min(90) });
    expect(d.issues).toEqual([[min(1), 20], [min(59), 18]]);
    expect(d.costs).toEqual([[min(5), 0.1], [min(9), 0.3]]);
    expect(d.restarts).toEqual([min(30)]);
    expect(d.idle).toEqual([[min(40), min(90)]]);
  });

  it("says what happened in plain words, without heartbeats, warnings and repeats", () => {
    const texts = textsOf();
    expect(texts).toEqual(
      expect.arrayContaining(["Wrote the plan for NC-001", "Tirion is fixing NC-001", "Tirion is fixing NC-001 (try 2)", "SonarQube said no: new coverage 15.8%, new maintainability rating C (NC-001)", "Merged PR #7 (NC-001)", "NC-003 was already fixed by another merge", "Wrote the morning report"]),
    );
    expect(texts.filter((t) => t.includes("not</b> this"))).toEqual(["The Verifier said no to NC-002: </script><b>not</b> this", "Gave up on NC-002: </script><b>not</b> this"]);
    expect(replayData(runDir).events.map((e) => e.event)).not.toEqual(expect.arrayContaining(["heartbeat"]));
    expect(texts.join()).not.toContain("Non-required");
  });

  it("gives each item its end, in the report's words when it has them", () => {
    const d = replayData(runDir, { items: ITEMS, words: new Map([["NC-001", "Dropped the return in a()."]]) });
    expect(d.items).toEqual([
      { id: "NC-001", title: "Remove this <b>redundant</b> return.", file: "boltons/a.py:5", end: { kind: "merged", t: min(12), pr: 7, url: `${PR}7`, text: "Dropped the return in a()." } },
      { id: "NC-002", title: "boltons/a.py:5 Title of NC-002", file: "boltons/a.py:5", end: { kind: "skipped", t: min(32), pr: 8, text: "</script><b>not</b> this" } },
      expect.objectContaining({ id: "NC-003", end: expect.objectContaining({ kind: "fixed" }) }),
    ]);
  });

  it("works without the items and shows the log's offset as the zone", () => {
    const d = replayData(runDir);
    expect(d.zone).toBe("UTC+05:30");
    expect(d.items[0]).toMatchObject({ id: "NC-001", title: "", file: "", end: { text: "PR #7", pr: 7 } });
  });

  it("ends with the night: a report written again or a run abandoned days later is not part of it", () => {
    const later = { ts: "2026-12-23T10:00:00+05:30" };
    writeNight(root, [
      ["00:31", "reporter", "report_written", "Again.", later],
      ["00:31", "crew", "run_end", "Run abandoned.", { ...later, data: { abandoned: true } }],
    ]);
    expect(replayData(runDir).end).toBe(stamp("00:30:10"));
  });

  it("plays a run without an end up to its last line", () => {
    relog(["23:00", "crew", "run_start", "Run started."], ["23:10", "crew", "queue_empty", "Queue empty."], ["23:20", "reporter", "heartbeat", "Idle."]);
    const d = replayData(runDir);
    expect(d.over).toBeUndefined();
    expect(d).toMatchObject({ length: min(20), idle: [[min(10), min(20) + 1]] });
  });

  it("counts merges found after a restart and items handed to a person", () => {
    relog(
      ["23:00", "crew", "reconciled", "NC-001 moved from PR_OPEN to MERGED: PR #7 is merged.", { item: "NC-001" }],
      ["23:01", "gatekeeper", "reconciled", "PR #8 for nightcrew/NC-002 is already open.", { item: "NC-002" }],
      ["23:02", "builder", "needs_person", "Needs a person: false alarm", { item: "NC-002" }],
    );
    const d = replayData(runDir, { items: ITEMS });
    expect(d.items.map((i) => i.end?.kind)).toEqual(["merged", "person"]);
    expect(d.events.map((e) => e.text)).toEqual(["Found PR #7 already merged (NC-001)", "NC-002 needs a person: false alarm"]);
    expect(replayHtml(d)).toContain("<i>▲</i> needs a person</span>");
  });

  it("has words for the other steps", () => {
    const on = { item: "NC-001" };
    relog(
      ["23:00", "builder", "tirion_end", "Tirion ended: error (timeout).", on],
      ["23:01", "gatekeeper", "gate_fail", "Gate failed: failed checks: Linux", on],
      ["23:02", "gatekeeper", "gate_fail", "Gate failed: SonarQube quality gate failed on the PR", on],
      ["23:03", "gatekeeper", "pr_opened", `Opened PR #7: ${PR}7`, on],
      ["23:04", "gatekeeper", "pr_closed", "Closed it", on],
      ["23:05", "scout", "scout_scan", "Scan done."],
      ...(["plan_fallback", "tirion_retryable", "rule_check_fail", "tests_pass", "tests_fail", "retry", "pushed", "gate_wait", "gate_pass", "item_verified", "item_refreshed", "analysis_wait"].map(
        (event): Parameters<typeof logLine>[0] => ["23:06", "builder", event, "Said: why", on],
      )),
    );
    const texts = textsOf();
    expect(texts.slice(0, 6)).toEqual([
      "Tirion stopped on NC-001: error (timeout).",
      "The gate said no: failed checks: Linux (NC-001)",
      "SonarQube said no (NC-001)",
      "Opened PR #7 for NC-001, waiting for the checks",
      "Closed the PR (NC-001)",
      "Scanned the project",
    ]);
    expect(texts).toHaveLength(18);
    expect(texts.slice(6).every((t) => t.includes("NC-001"))).toBe(true);
  });

  it("refuses a log without events", () => {
    writeFileSync(join(runDir, "run.log.jsonl"), "");
    expect(() => replayData(runDir)).toThrow("no events");
  });
});

describe("texts and links", () => {
  it("cuts at 140 characters, on one line", () => {
    expect(cut("a\n  b")).toBe("a b");
    expect(cut("x".repeat(140))).toHaveLength(140);
    expect(cut("x".repeat(141))).toBe(`${"x".repeat(139)}…`);
    relog(["23:00", "gatekeeper", "verifier_reject", `Verifier rejected the change: ${"long ".repeat(80)}`, { item: "NC-001" }], ["23:01", "gatekeeper", "gate_fail", `Gate: ${"z".repeat(300)}`, { item: "NC-002" }]);
    for (const t of textsOf()) expect(t).toHaveLength(140);
  });

  it("takes only http(s) URLs", () => {
    expect(safeUrl(`${PR}7`)).toBe(`${PR}7`);
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "/pull/7", 7, undefined]) expect(safeUrl(bad)).toBeUndefined();
  });
});

describe("replayHtml", () => {
  const page = (): string => replayHtml(replayData(runDir, { items: ITEMS }));

  it("keeps markup in the log as text", () => {
    const html = page();
    expect(html.match(/<\/script>/g)).toHaveLength(2);
    expect(html).not.toMatch(/<b>/);
    const json = /id="data">([^<]*)<\/script>/.exec(html)?.[1] ?? "";
    expect(JSON.parse(json)).toEqual(replayData(runDir, { items: ITEMS }));
  });

  it("links a mark to its PR, never to a javascript: URL, and asks for nothing from outside", () => {
    const html = page();
    expect(html).toContain(`href="${PR}7"`);
    expect(html).not.toContain("javascript:");
    expect(html).toMatch(/<button type="button" class="mark skipped"[^>]*aria-label="23:32 · PR #8 · NC-002 · /);
    const own = [' href="REPLAY.html"', ' href="MORNING_REPORT.html"', ' href="run.log"'];
    expect(html.match(/ (?:src|href)="[^"]*"/g)).toEqual([' href="data:,"', ` href="${PR}7"`, ...own]);
    expect(html).toContain("default-src 'none'");
    expect(html).not.toMatch(/@import|url\(/);
  });

  it("has a mark per merge and skip, none for an item fixed by another merge, and a line per restart", () => {
    const html = page();
    expect(html.match(/ class="mark (?:merged|skipped)/g)).toHaveLength(2);
    expect(html.match(/<i class="restart" data-t="1800"/g)).toHaveLength(1);
    expect(html).toMatch(/20\s?–\s?21 December 2026/);
  });

  it("labels the hours, and shorter steps in a short run", () => {
    const d = replayData(runDir);
    expect(hourLabels(d).map((l) => l.text)).toEqual(["23:00", "23:10", "23:20", "23:30", "23:40", "23:50", "00:00", "00:10", "00:20"]);
    expect(hourLabels({ ...d, start: "2026-12-20T22:01:00+05:30", length: 7 * 3600 }).map((l) => l.text)).toEqual(["22:01", "23:00", "00:00", "01:00", "02:00", "03:00", "04:00"]);
  });

  it("shows the shell in the status bar only when its address is known, and video and code only with it", () => {
    const d = replayData(runDir, { items: ITEMS });
    const windows = (links = {}): string[] => [...replayHtml(d, links).matchAll(/<a href="([^"]*)"[^>]*>(\d:\w+\*?)</g)].map((m) => `${m[2]} ${m[1]}`);
    const own = ["2:replay* REPLAY.html", "3:report MORNING_REPORT.html", "4:log run.log"];
    expect(windows()).toEqual(own);
    expect(windows({ video: "https://v.example/1", code: "https://c.example/2" })).toEqual(own);
    expect(windows({ home: "https://h.example/", video: "https://v.example/1" })).toEqual(["1:shell https://h.example/", ...own, "5:video https://v.example/1"]);
    expect(windows({ home: "https://h.example/", code: "javascript:alert(1)" })).toEqual(["1:shell https://h.example/", ...own]);
    expect(replayHtml(d)).toContain("1 merged · 1 given up</span></nav>");
  });

  it("takes the status bar's addresses from the config", () => {
    expect(linksOf({ reportBaseUrl: "https://o.example/nc/runs", siteLinks: { video: "https://v.example/", code: "" } })).toEqual({ home: "https://o.example/nc/", video: "https://v.example/", code: "" });
    expect(linksOf({})).toEqual({ home: undefined, video: undefined, code: undefined });
  });

  it("puts a space between a step's mark and its word, and the steps at 18px where the panel has room", () => {
    const html = page();
    expect(html).toContain('<li id="step-0" data-state="waiting"><span id="sign-0" aria-hidden="true">·</span> plan<span class="said" id="said-0"></span></li>');
    expect(html).toContain("#now{container:now/inline-size}");
    // 70ch of the 15px base, about 630px: wider than the six steps at 18px; the panel at 1280×640 is narrower, so it keeps 15px there.
    expect(html).toContain("@container now (min-width:70ch){#pipeline{font-size:1.2rem}}");
  });

  it("has room for the item's trace between the result and the counters, empty in the last picture and none on small screens", () => {
    const html = page();
    const trace = Array.from({ length: 12 }, (_, i) => `<li id="trace-${i}" hidden></li>`).join("");
    expect(html).toContain(`<p id="now-result" class="clamp"></p><ol id="trace" aria-label="This item's last steps, newest first">${trace}</ol><dl class="counters">`);
    expect(html).toContain("#trace{flex:1;min-height:0;display:flex;flex-flow:column-reverse wrap;align-content:flex-start;overflow:hidden;color:#7D99AA}");
    expect(html).toContain("@media(max-height:600px){#trace{display:none}}");
    expect(html).toMatch(/@media\(max-width:800px\)\{[^\n]*\n[^\n]*#now\{min-height:21rem\}#trace\{display:none\}/);
  });

  it("starts the playhead under the sky's legend, the found lines at the top, and keeps the buttons left with speeds and keys at the right", () => {
    const html = page();
    expect(html).toContain("#playhead{position:absolute;top:1.9rem;bottom:0;");
    expect(html).toContain("#log[data-find=yes] #rows{justify-content:flex-end}");
    expect(html).toContain(".controls{grid-area:keys;display:flex;align-items:center;justify-content:flex-start;gap:.4rem;white-space:nowrap}.speeds{margin-left:auto}");
    expect(html).toMatch(/<fieldset class="speeds"[^\n]*<\/fieldset><button type="button" id="keys">Keys <kbd>\[\?\]<\/kbd><\/button><\/div>/);
  });

  it("finds the shell one folder above reportBaseUrl", () => {
    expect(homeOf("https://o.example/night-crew/runs")).toBe("https://o.example/night-crew/");
    expect(homeOf("https://o.example/night-crew/runs//")).toBe("https://o.example/night-crew/");
    expect(homeOf("")).toBeUndefined();
    expect(homeOf(undefined)).toBeUndefined();
  });

  it("is written as the last picture, for a visitor without JavaScript", () => {
    const html = page();
    expect(html).toContain('<span id="clock">00:30:10</span>');
    expect(html).toContain("The night is over: 1 merged, 1 given up.");
    expect(html).toContain("Wrote the morning report</span></button></li>");
    expect(html).toContain("<noscript><style>.js{display:none!important}</style></noscript>");
  });

  it("raises a panel without a flash: less than 10% of white between dark and lit", () => {
    const luminance = (hex: string): number => {
      const [r = 0, g = 0, b = 0] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    expect(luminance(THEME.raised) - luminance(THEME.panel)).toBeLessThan(0.1);
  });
});

describe("the marks", () => {
  /** `n` merges, spread evenly over a night of 7 hours. */
  const night = (n: number): ReplayData => {
    const length = 7 * 3600;
    const items = Array.from({ length: n }, (_, i) => ({ id: `NC-${String(i + 1).padStart(3, "0")}`, title: "", file: "", end: { kind: "merged" as const, t: ((i + 1) * length) / (n + 1), text: "" } }));
    const events = items.map((i, n) => ({ t: i.end.t - 60 - n, agent: "builder" as const, item: i.id, event: "tirion_start", text: "" }));
    return { ...replayData(runDir), length, items, events };
  };

  it("keeps 60 marks apart at 1280 pixels, at the same heights every time", () => {
    const d = night(60);
    const heights = markHeights(d);
    expect(markHeights(d)).toEqual(heights);
    // An item that ends later doesn't move the ones before it.
    expect([...markHeights({ ...d, items: d.items.slice(0, 30) })]).toEqual([...heights].slice(0, 30));
    const boxes = d.items.map((i) => ({ x: (i.end?.t ?? 0) / d.length * SKY.width, y: (heights.get(i.id) ?? Number.NaN) / 100 * SKY.height }));
    const overlaps = boxes.flatMap((a, i) => boxes.slice(i + 1).filter((b) => Math.abs(a.x - b.x) < SKY.mark && Math.abs(a.y - b.y) < SKY.mark));
    expect(overlaps).toEqual([]);
    // Not a line: they use the whole height.
    expect(Math.max(...heights.values()) - Math.min(...heights.values())).toBeGreaterThan(60);
    expect(new Set(heights.values()).size).toBeGreaterThan(40);
  });

  it("still places every mark when there is no room", () => {
    const d = night(30);
    const crowded = { ...d, items: d.items.map((i) => ({ ...i, end: { kind: "merged" as const, t: 100, text: "" } })) };
    for (const y of markHeights(crowded).values()) expect(y >= 9 && y <= 91).toBe(true);
    expect(markHeights(crowded).size).toBe(30);
  });

  it("has three sizes, by how long the item took", () => {
    expect([...starSizes(night(6)).values()]).toEqual([1, 1, 2, 2, 3, 3]);
  });
});

describe("writeReplay", () => {
  it("writes the page next to the log, which stays as it was", () => {
    const before = readFileSync(join(runDir, "run.log.jsonl"), "utf8");
    expect(writeReplay(runDir)).toBe(join(runDir, "REPLAY.html"));
    expect(readdirSync(runDir).sort()).toEqual(["REPLAY.html", "metrics.jsonl", "run.log.jsonl"]);
    expect(readFileSync(join(runDir, "run.log.jsonl"), "utf8")).toBe(before);
  });

  it("leaves no temp file behind when it fails", () => {
    mkdirSync(join(runDir, "REPLAY.html"));
    expect(() => writeReplay(runDir)).toThrow();
    expect(readdirSync(runDir).filter((f) => f.includes(".tmp-"))).toEqual([]);
  });
});
