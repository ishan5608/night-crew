import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tirionSummaryPath } from "../src/agents/builder.js";
import { replayMain } from "../src/replay.js";
import { ITEMS, REPLAY_RUN, writeNight } from "./fixtures/replay.js";

let root: string;
let runDir: string;
let lines: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nc-replay-cli-"));
  runDir = writeNight(root);
  lines = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const replay = (argv: string[], env: NodeJS.ProcessEnv = {}): Promise<number> =>
  replayMain(argv, { root, env, out: (l) => lines.push(l), loadConfig: () => ({ timezone: "Asia/Kolkata" }) });

describe("npm run replay", () => {
  it("writes the page with Tirion's masked note and leaves the log unchanged", async () => {
    const logs = () => ["run.log.jsonl", "metrics.jsonl"].map((f) => readFileSync(join(runDir, f), "utf8"));
    const before = logs();
    mkdirSync(join(root, "state"));
    writeFileSync(join(root, "state", "items.json"), JSON.stringify({ items: ITEMS }));
    const note = tirionSummaryPath(join(root, "state"), "NC-001");
    mkdirSync(dirname(note), { recursive: true });
    writeFileSync(note, "I removed the return and kept hunter2secret out of it.");
    expect(await replay([REPLAY_RUN], { MY_TOKEN: "hunter2secret" })).toBe(0);
    expect(lines[0]).toMatch(/^Wrote .*REPLAY\.html \(\d+ KB\)\.$/);
    const html = readFileSync(join(runDir, "REPLAY.html"), "utf8");
    // The mask is `***`; the report's words drop Markdown's `**` from a note.
    expect(html).toContain("NC-001 · PR #7 · I removed the return and kept * out of it.");
    expect(html).not.toContain("hunter2secret");
    expect(logs()).toEqual(before);
  });

  it("refuses an unknown run, a path and a missing id with exit code 2", async () => {
    expect(await replay(["2026-01-01-0000"])).toBe(2);
    expect(lines).toEqual(["No run log for 2026-01-01-0000 in runs/."]);
    expect(await replay([`../runs/${REPLAY_RUN}`])).toBe(2);
    expect(await replay([])).toBe(2);
    expect(lines.at(-1)).toContain("usage: npm run replay -- <run-id>");
    expect(existsSync(join(runDir, "REPLAY.html"))).toBe(false);
  });
});
