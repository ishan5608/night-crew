import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hasToken, listFiles, maskedSnippet, runSecretScan, scanDir, scanText } from "../../src/lib/secretscan.js";

// Built at runtime so this file holds no token-shaped literal.
const GH = `ghp_${"Zz09".repeat(6)}`;
const SQ = `squ_${"ab".repeat(12)}`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nc-secret-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("secret-scan", () => {
  it("detects every mask.ts pattern, repeatedly (no shared lastIndex)", () => {
    for (const s of [GH, SQ, `sk-${"q".repeat(20)}`, `AIza${"w".repeat(30)}`]) {
      expect(hasToken(`x ${s} y`)).toBe(true);
      expect(hasToken(`x ${s} y`)).toBe(true);
    }
    expect(hasToken("ghp_short sk-short nothing here")).toBe(false);
  });

  it("masks the match in the snippet and clips long lines around it", () => {
    expect(maskedSnippet(`token=${GH} end`)).toBe("token=*** end");
    const long = `${"a".repeat(100)} ${GH} ${"b".repeat(100)}`;
    const snip = maskedSnippet(long);
    expect(snip).not.toContain(GH);
    expect(snip.startsWith("…")).toBe(true);
    expect(snip.endsWith("…")).toBe(true);
    expect(snip).toContain("***");
  });

  it("reports file and line for each hit", () => {
    expect(scanText("f.txt", `ok\nleak ${SQ}\nok`)).toEqual([{ file: "f.txt", line: 2, snippet: "leak ***" }]);
  });

  it("finds a planted token in a run's trace and report, and exits 1", () => {
    const run = join(dir, "runs", "2026-12-20-2200");
    mkdirSync(run, { recursive: true });
    writeFileSync(join(run, "run.log.jsonl"), '{"msg":"clean"}\n');
    writeFileSync(join(run, "omega-trace.jsonl"), `{"a":1}\n{"auth":"Bearer ${GH}"}\n`);
    writeFileSync(join(run, "MORNING_REPORT.md"), `# Report\n\nkey ${SQ}\n`);
    expect(listFiles(join(dir, "runs")).map((f) => f.slice(run.length + 1))).toEqual(["MORNING_REPORT.md", "omega-trace.jsonl", "run.log.jsonl"]);
    expect(scanDir(join(dir, "runs")).map((h) => [h.file.split(/[\\/]/).at(-1), h.line])).toEqual([
      ["MORNING_REPORT.md", 3],
      ["omega-trace.jsonl", 2],
    ]);
    const out: string[] = [];
    expect(runSecretScan(join(dir, "runs"), (l) => out.push(l))).toBe(1);
    expect(out.join("\n")).not.toContain(GH);
    expect(out.join("\n")).not.toContain(SQ);
    expect(out[0]).toMatch(/MORNING_REPORT\.md:3: key \*\*\*$/);
    expect(out.at(-1)).toBe("secret-scan: 2 token-like string(s) found.");
  });

  it("passes on a clean folder and on a missing one", () => {
    mkdirSync(join(dir, "runs", "r"), { recursive: true });
    writeFileSync(join(dir, "runs", "r", "run.log"), "22:00  crew  ------  Run started. token=***\n");
    const out: string[] = [];
    expect(runSecretScan(join(dir, "runs"), (l) => out.push(l))).toBe(0);
    expect(out).toEqual([`secret-scan: no token-like strings under ${join(dir, "runs")}.`]);
    expect(runSecretScan(join(dir, "nope"), () => undefined)).toBe(0);
    expect(listFiles(join(dir, "nope"))).toEqual([]);
  });
});
