import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { siteArgs, siteMain } from "../src/site.js";
import { PLUG_ROWS, PLUG_RUN, REPLAY_RUN, writePlug, writeSite } from "./fixtures/shell.js";

let root: string;
let lines: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nc-site-"));
  lines = [];
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const site = (argv: string[]): Promise<number> => siteMain(argv, { root, env: {}, out: (l) => lines.push(l) });

describe("npm run site", () => {
  it("writes index.html from the run and the plug run", async () => {
    writeSite(root);
    expect(await site([REPLAY_RUN, "--plug", PLUG_RUN])).toBe(0);
    expect(lines[0]).toMatch(/^Wrote .*index\.html \(\d+ KB\)\.$/);
    expect(readFileSync(join(root, "index.html"), "utf8")).toContain("<title>Night Crew</title>");
  });

  it("takes the video and the code from siteLinks in the config", async () => {
    writeSite(root);
    const paths: string[] = [];
    const loadConfig = (path: string) => (paths.push(path), { siteLinks: { video: "https://v.example/", code: "https://c.example/" } });
    expect(await siteMain([REPLAY_RUN, "--plug", PLUG_RUN], { root, env: {}, out: (l) => lines.push(l), loadConfig })).toBe(0);
    expect(paths).toEqual([join(root, "config", "crew.config.json")]);
    const html = readFileSync(join(root, "index.html"), "utf8");
    expect(html).toContain('<a href="https://v.example/">5:video</a><a href="https://c.example/">6:code</a>');
  });

  it("fails with a clear message when a run folder or its replay is missing", async () => {
    expect(await site([REPLAY_RUN, "--plug", PLUG_RUN])).toBe(2);
    expect(lines.at(-1)).toMatch(/^Could not write the site: there is no run folder .*2026-12-20-2300\.$/);
    const { runDir } = writeSite(root);
    rmSync(join(runDir, "REPLAY.html"));
    expect(await site([REPLAY_RUN, "--plug", PLUG_RUN])).toBe(2);
    expect(lines.at(-1)).toContain("REPLAY.html is missing: write it with npm run replay -- <run-id>");
    expect(await site([REPLAY_RUN, "--plug", "2026-01-01-0000"])).toBe(2);
    expect(lines.at(-1)).toContain("there is no run log in");
    expect(existsSync(join(root, "index.html"))).toBe(false);
  });

  it("fails clearly for a plug run without a restart", async () => {
    writeSite(root);
    writePlug(root, PLUG_ROWS.filter((r) => r[2] !== "restart_detected"));
    expect(await site([REPLAY_RUN, "--plug", PLUG_RUN])).toBe(2);
    expect(lines.at(-1)).toContain("has no restart in its log");
  });

  it("refuses wrong arguments", async () => {
    expect(await site([])).toBe(2);
    expect(lines.at(-1)).toContain("usage: npm run site -- <run-id> --plug <run-id>");
    expect(await site(["../x", "--plug", PLUG_RUN])).toBe(2);
    expect(lines.at(-1)).toBe("../x is not a run id like 2026-12-21-2201.");
    expect(siteArgs(["a", "--plug"])).toBeUndefined();
    expect(siteArgs(["a", "b", "--plug", "c"])).toBeUndefined();
    expect(siteArgs(["--plug", "c", "a"])).toEqual({ runId: "a", plugId: "c" });
  });

  it("is a command of the CLI", async () => {
    const seen: (readonly string[])[] = [];
    const deps = { site: async (argv: readonly string[]) => (seen.push(argv), 0) } as unknown as Parameters<typeof main>[1];
    expect(await main(["site", REPLAY_RUN, "--plug", PLUG_RUN], deps)).toBe(0);
    expect(seen).toEqual([[REPLAY_RUN, "--plug", PLUG_RUN]]);
  });
});
