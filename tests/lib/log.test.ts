import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RunLog, humanLine } from "../../src/lib/log.js";
import type { LogEvent } from "../../src/lib/types.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nc-log-"));
  process.env.FAKE_TOKEN = "fake-token-value-123";
});

afterEach(() => {
  delete process.env.FAKE_TOKEN;
  rmSync(dir, { recursive: true, force: true });
});

/** A clock that starts at `startIso` and moves on by the given minutes on each `advance`. */
function clock(startIso: string) {
  let t = Date.parse(startIso);
  return {
    now: () => new Date(t),
    advance: (minutes: number) => {
      t += minutes * 60_000;
    },
  };
}

function read(file: string): string[] {
  return readFileSync(file, "utf8").trimEnd().split("\n");
}

describe("RunLog", () => {
  it("writes a JSON line and a human line, with the +05:30 offset", () => {
    const c = clock("2026-12-21T03:12:40+05:30");
    const log = new RunLog(join(dir, "run"), "2026-12-21-0100", "Asia/Kolkata", c);
    const ev = log.event("builder", "tirion_start", "Tirion started fixing python:S3776 (attempt 1)", {
      item: "NC-014",
      attempt: 1,
      data: { rule: "python:S3776" },
    });
    c.advance(1.5);
    log.event("crew", "restart_detected", "Restart detected. Last heartbeat 03:12:58");

    expect(ev.ts).toBe("2026-12-21T03:12:40+05:30");
    const json = read(log.jsonlPath).map((l) => JSON.parse(l) as LogEvent);
    expect(json).toHaveLength(2);
    expect(json[0]).toEqual({
      ts: "2026-12-21T03:12:40+05:30",
      run: "2026-12-21-0100",
      agent: "builder",
      event: "tirion_start",
      item: "NC-014",
      attempt: 1,
      msg: "Tirion started fixing python:S3776 (attempt 1)",
      data: { rule: "python:S3776" },
    });
    expect(json[1]?.ts).toBe("2026-12-21T03:14:10+05:30");

    expect(read(log.humanPath)).toEqual([
      "---- 2026-12-21 ----",
      "03:12:40  builder     NC-014  Tirion started fixing python:S3776 (attempt 1)",
      "03:14:10  crew        ------  Restart detected. Last heartbeat 03:12:58",
    ]);
  });

  it("masks env tokens and token patterns in both files", () => {
    const log = new RunLog(dir, "r", "Asia/Kolkata");
    const gh = `ghp_${"a".repeat(30)}`;
    log.event("crew", "error", `failed with fake-token-value-123 and ${gh}`, { data: { auth: gh } });
    const all = readFileSync(log.jsonlPath, "utf8") + readFileSync(log.humanPath, "utf8");
    expect(all).not.toContain("fake-token-value-123");
    expect(all).not.toContain(gh);
    expect(all.match(/\*\*\*/g)).toHaveLength(5);
    expect(() => JSON.parse(read(log.jsonlPath)[0] ?? "")).not.toThrow();
  });

  it("writes a date line when the date changes, and not again after a resume", () => {
    const c = clock("2026-12-20T23:59:00+05:30");
    const log = new RunLog(dir, "r", "Asia/Kolkata", c);
    log.event("crew", "run_start", "Run started");
    c.advance(2);
    log.event("crew", "resume", "Still going");
    const resumed = new RunLog(dir, "r", "Asia/Kolkata", c);
    resumed.event("crew", "resume", "Resumed");
    expect(read(log.humanPath)).toEqual([
      "---- 2026-12-20 ----",
      "23:59:00  crew        ------  Run started",
      "---- 2026-12-21 ----",
      "00:01:00  crew        ------  Still going",
      "00:01:00  crew        ------  Resumed",
    ]);
  });

  it("puts heartbeats in run.log only every 15 minutes", () => {
    const c = clock("2026-12-21T01:00:00+05:30");
    const log = new RunLog(dir, "r", "Asia/Kolkata", c);
    for (let i = 0; i < 31; i++) {
      log.event("reporter", "heartbeat", "Working", { item: "NC-001" });
      c.advance(1);
    }
    expect(read(log.jsonlPath)).toHaveLength(31);
    expect(read(log.humanPath).filter((l) => l.includes("Working"))).toEqual([
      "01:00:00  reporter    NC-001  Working",
      "01:15:00  reporter    NC-001  Working",
      "01:30:00  reporter    NC-001  Working",
    ]);
  });

  it("formats a human line", () => {
    const ev: LogEvent = { ts: "2026-12-21T03:14:06+05:30", run: "r", agent: "crew", event: "resume", msg: "m" };
    expect(humanLine(ev)).toBe("03:14:06  crew        ------  m");
  });
});
