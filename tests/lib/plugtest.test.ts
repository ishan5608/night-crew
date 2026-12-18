import { describe, expect, it } from "vitest";
import {
  checkRunLog,
  crewCommand,
  killSchedule,
  lastStepEvent,
  parseLog,
  parsePlugFlags,
  PlugFlagError,
  runPlugTest,
  type PlugPorts,
} from "../../src/lib/plugtest.js";
import type { LogEvent } from "../../src/lib/types.js";

const ev = (event: string, extra: Partial<LogEvent> = {}): LogEvent => ({ ts: "t", run: "r", agent: "crew", event, msg: "", ...extra });

describe("plug-test helpers", () => {
  it("parses flags with defaults and rejects bad ones", () => {
    expect(parsePlugFlags([])).toEqual({ kills: 3, minutes: 30 });
    expect(parsePlugFlags(["--kills", "2", "--minutes", "10"])).toEqual({ kills: 2, minutes: 10 });
    expect(() => parsePlugFlags(["--kills", "0"])).toThrow(PlugFlagError);
    expect(() => parsePlugFlags(["--kills", "9"])).toThrow("need at least 36 minutes");
    expect(() => parsePlugFlags(["--x"])).toThrow("unknown flag");
  });

  it("schedules kills at least 4 minutes apart", () => {
    expect(killSchedule(2, 10, 4, () => 0)).toEqual([240_000, 480_000]);
    const s = killSchedule(3, 30, 4, Math.random);
    for (let i = 1; i < s.length; i++) expect((s[i] ?? 0) - (s[i - 1] ?? 0)).toBeGreaterThanOrEqual(240_000);
    expect(() => killSchedule(3, 5, 4, () => 0)).toThrow(PlugFlagError);
  });

  it("builds the crew command without a shell", () => {
    expect(crewCommand([], { npm_execpath: "/n/npm-cli.js" }, "/bin/node", "linux")).toEqual(["/bin/node", "/n/npm-cli.js", "run", "crew", "--", "--hours", "1"]);
    expect(crewCommand(["--new-run"], {}, "/bin/node", "linux")[0]).toBe("npm");
    expect(crewCommand([], {}, "node", "win32")[0]).toBe("npm.cmd");
  });

  it("parses logs, dropping cut lines, and finds the last step event", () => {
    const events = parseLog(`${JSON.stringify(ev("pushed"))}\n${JSON.stringify(ev("heartbeat"))}\n{"ts":`);
    expect(events.map((e) => e.event)).toEqual(["pushed", "heartbeat"]);
    expect(lastStepEvent(events)).toBe("pushed");
    expect(lastStepEvent([])).toBeUndefined();
  });

  it("checks the log: counts, double merges, repeated steps, reused cut attempts", () => {
    const good = [
      ev("run_start"),
      ev("tirion_start", { item: "NC-1", attempt: 1 }),
      ev("restart_detected"),
      ev("resume", { data: { restart: true } }),
      ev("resume", { data: { restart: false } }),
      ev("tirion_start", { item: "NC-1", attempt: 2 }),
      ev("tirion_end", { item: "NC-1", attempt: 2 }),
      ev("merged", { item: "NC-1", attempt: 2 }),
      ev("run_end"),
    ];
    expect(checkRunLog(good, 1)).toEqual({ pass: true, reasons: [] });
    const bad = [
      ev("run_start"),
      ev("tirion_start", { item: "NC-1", attempt: 1 }),
      ev("restart_detected"),
      ev("tirion_start", { item: "NC-1", attempt: 1 }),
      ev("merged", { item: "NC-1", attempt: 1 }),
      ev("merged", { item: "NC-1", attempt: 1 }),
    ];
    const v = checkRunLog(bad, 1);
    expect(v.pass).toBe(false);
    expect(v.reasons).toEqual(
      expect.arrayContaining([
        "expected 1 restart resume (one per kill), found 0",
        "no run_end in the log",
        "NC-1 merged 2 times",
        "NC-1 merged attempt 1 logged again after it succeeded",
        "NC-1: Tirion run cut at attempt 1 was rerun as attempt 1",
      ]),
    );
  });
});

/** A fake crew: each start logs events; a kill or the STOP file ends it. */
function fakePorts(opts: { exitEarly?: boolean } = {}) {
  let clock = 0;
  let stop = false;
  const log: LogEvent[] = [];
  const out: string[] = [];
  const started: string[][] = [];
  let finish: (() => void) | undefined;
  let alive = false;
  const end = (): void => {
    alive = false;
    finish?.();
  };
  const ports: PlugPorts = {
    start: (args) => {
      started.push([...args]);
      if (started.length === 1) log.push(ev("run_start"), ev("tirion_start", { item: "NC-1", attempt: 1 }));
      else log.push(ev("restart_detected"), ev("resume", { data: { restart: true } }));
      alive = true;
      const exited = new Promise<number | null>((r) => (finish = () => r(null)));
      return { pid: 100 + started.length, exited };
    },
    killGroup: async () => end(),
    sleep: async (ms) => {
      clock += ms;
      if (alive && (stop || (opts.exitEarly === true && clock > 60_000))) {
        if (stop) log.push(ev("run_end"));
        end();
      }
    },
    now: () => clock,
    random: () => 0,
    runId: () => "r",
    readLog: () => log.map((e) => JSON.stringify(e)).join("\n"),
    stopExists: () => false,
    liveLockPid: () => undefined,
    writeStop: () => {
      stop = true;
    },
    removeStop: () => {
      stop = false;
    },
    out: (line) => out.push(line),
  };
  return { ports, out, started };
}

describe("runPlugTest", () => {
  it("kills and restarts the crew, stops it, and prints PASS", async () => {
    const f = fakePorts();
    expect(await runPlugTest({ kills: 2, minutes: 10 }, f.ports)).toBe(0);
    expect(f.started).toEqual([["--new-run"], [], []]);
    expect(f.out.at(-1)).toBe("PASS");
  });

  it("fails when the crew exits on its own", async () => {
    const f = fakePorts({ exitEarly: true });
    expect(await runPlugTest({ kills: 1, minutes: 10 }, f.ports)).toBe(1);
    expect(f.out.at(-1)).toContain("the crew exited on its own before kill 1");
  });

  it("refuses to start with a STOP file", async () => {
    const f = fakePorts();
    expect(await runPlugTest({ kills: 1, minutes: 10 }, { ...f.ports, stopExists: () => true })).toBe(1);
    expect(f.started).toEqual([]);
  });

  it("refuses to start while state/crew.lock names a live crew", async () => {
    const f = fakePorts();
    expect(await runPlugTest({ kills: 1, minutes: 10 }, { ...f.ports, liveLockPid: () => 4242 })).toBe(1);
    expect(f.out.at(-1)).toBe("FAIL\n- a crew is already running (pid 4242 in state/crew.lock): stop it first");
    expect(f.started).toEqual([]);
  });
});
