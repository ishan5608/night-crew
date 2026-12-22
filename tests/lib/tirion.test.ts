import { afterEach, describe, expect, it, vi } from "vitest";
import { run, type RunOptions } from "../../src/lib/exec.js";
import {
  buildFixEnv,
  preflight,
  quotaResetsAt,
  runFix,
  statusForExit,
  TirionDoctorError,
  truncateBytes,
  VortexNotReadyError,
  type RunFixOptions,
} from "../../src/lib/tirion.js";

const cmdPrefix = ["node", "tests/fixtures/fake-tirion.mjs"];
const cwd = process.cwd();

function fixOpts(extra: Partial<RunFixOptions> = {}): RunFixOptions {
  return {
    cmdPrefix,
    briefPath: "state/briefs/NC-014.md",
    cwd,
    timeoutSec: 30,
    vortexProject: "ishan5608_boltons-nightcrew",
    ...extra,
  };
}

interface Echo {
  args: string[];
  vortexProject: string | null;
}

function echoOf(finalText: string | null): Echo {
  return JSON.parse(finalText ?? "null") as Echo;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("runFix", () => {
  it.each([
    [0, "done"],
    [1, "failed"],
    [2, "bad-command"],
    [3, "unknown-session"],
    [75, "retryable"],
    [130, "cancelled"],
    [143, "timeout"],
    [42, "failed"],
  ] as const)("maps exit code %i to %s", async (code, status) => {
    vi.stubEnv("FAKE_TIRION_EXIT", String(code));
    const res = await runFix(fixOpts());
    expect(res.status).toBe(status);
    expect(res.rawStdout).toBeUndefined();
  });

  it("reads the real result shape", async () => {
    const res = await runFix(fixOpts());
    expect(res.status).toBe("done");
    expect(res.outcomeStatus).toBe("completed");
    expect(res.sessionId).toBe("sess_fake0001");
    expect(res.costUsd).toBeCloseTo(0.123456);
    expect(res.usage).toEqual({
      inputTokens: 1200,
      outputTokens: 340,
      cachedInputTokens: 800,
      estimatedUsdMicros: 123456,
      subscriptionCoveredUsdMicros: 123456,
    });
    expect(res.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("always passes fail-on-ask, --timeout, access auto and result-json; no --resume without a session", async () => {
    const res = await runFix(fixOpts());
    const { args } = echoOf(res.finalText);
    expect(args).toEqual([
      "--prompt",
      "@state/briefs/NC-014.md",
      "--cd",
      cwd,
      "--access",
      "auto",
      "--prompt-permission-mode",
      "fail-on-ask",
      "--timeout",
      "30",
      "--format",
      "result-json",
    ]);
    expect(args).not.toContain("--resume");
  });

  it("passes --resume with a session id", async () => {
    const res = await runFix(fixOpts({ sessionId: "sess_abc" }));
    const { args } = echoOf(res.finalText);
    expect(args.slice(-2)).toEqual(["--resume", "sess_abc"]);
    expect(args).toContain("fail-on-ask");
    expect(args).toContain("--timeout");
  });

  it("passes TIRION_VORTEX_PROJECT to the child", async () => {
    const res = await runFix(fixOpts({ vortexProject: "my_project" }));
    expect(echoOf(res.finalText).vortexProject).toBe("my_project");
  });

  it("keeps only the last 40 stderr lines", async () => {
    const res = await runFix(fixOpts());
    const lines = res.stderrTail.split("\n");
    expect(lines).toHaveLength(40);
    expect(lines[0]).toBe("stderr line 11");
    expect(lines[39]).toBe("stderr line 50");
  });

  it("returns failed with rawStdout when stdout is not JSON", async () => {
    vi.stubEnv("FAKE_TIRION_BADJSON", "1");
    const res = await runFix(fixOpts());
    expect(res.status).toBe("failed");
    expect(res.rawStdout).toBe("this is not json\n");
    expect(res.finalText).toBeNull();
    expect(res.costUsd).toBeNull();
    expect(res.usage).toBeNull();
  });

  it("calls onSpawn with the child pid", async () => {
    const onSpawn = vi.fn();
    await runFix(fixOpts({ onSpawn }));
    expect(onSpawn).toHaveBeenCalledWith(expect.any(Number));
  });

  it("kills a hang at the timeout and reports timeout", async () => {
    vi.stubEnv("FAKE_TIRION_HANG", "1");
    const seen: number[] = [];
    // Real exec, but shrink the wait so the test is fast; record the timeout runFix asked for.
    const runner = (cmd: string[], opts: RunOptions) => {
      seen.push(opts.timeoutMs);
      return run(cmd, { ...opts, timeoutMs: 300 });
    };
    const res = await runFix(fixOpts({ timeoutSec: 1, runner }));
    expect(seen).toEqual([61_000]);
    expect(res.status).toBe("timeout");
    expect(res.durationMs).toBeLessThan(5_000);
  });

  it("handles a result with no usage, outcome or session", async () => {
    const runner = () =>
      Promise.resolve({ code: 0, stdout: '{"final_text":"ok"}', stderr: "", timedOut: false, durationMs: 5 });
    const res = await runFix(fixOpts({ runner }));
    expect(res).toMatchObject({
      status: "done",
      finalText: "ok",
      outcomeStatus: null,
      sessionId: null,
      costUsd: null,
      usage: null,
      stderrTail: "",
    });
  });

  it.each([
    ['{"final_text":"ok","effective_model":"claude-opus-5-6"}', "claude-opus-5-6"],
    ['{"final_text":"ok"}', null],
    ['{"final_text":"ok","effective_model":{"id":"x"}}', null],
  ])("reads the model that answered from %s, and never fails a run over it", async (stdout, effectiveModel) => {
    const res = await runFix(fixOpts({ runner: async () => ({ code: 0, stdout, stderr: "", timedOut: false, durationMs: 5 }) }));
    expect(res).toMatchObject({ status: "done", effectiveModel });
  });

  it("treats JSON of the wrong shape as failed", async () => {
    const runner = () =>
      Promise.resolve({ code: 0, stdout: '{"final_text":5}', stderr: "", timedOut: false, durationMs: 5 });
    const res = await runFix(fixOpts({ runner }));
    expect(res.status).toBe("failed");
    expect(res.rawStdout).toBe('{"final_text":5}');
  });
});

describe("quota", () => {
  const NOW = new Date("2026-12-17T17:43:00Z"); // 23:13 in Asia/Kolkata
  const STDERR = "error: quota exhausted; resets in 4h 7m (2026-12-18 03:20)\n";

  it("maps quota stderr on exit 1 to status quota with resetsAt from the duration", async () => {
    const runner = async () => ({ code: 1, stdout: "", stderr: STDERR, timedOut: false, durationMs: 3 });
    const res = await runFix(fixOpts({ runner, now: () => NOW, timezone: "Asia/Kolkata" }));
    expect(res.status).toBe("quota");
    expect(res.resetsAt).toBe("2026-12-18T03:20:00+05:30");
  });

  it("reads the quota from final_text too, and leaves other failures alone", async () => {
    const stdout = JSON.stringify({ final_text: "Quota exhausted; resets in 0h 30m", outcome: { status: "failed" } });
    const runner = async () => ({ code: 1, stdout, stderr: "", timedOut: false, durationMs: 3 });
    const res = await runFix(fixOpts({ runner, now: () => NOW, timezone: "UTC" }));
    expect(res).toMatchObject({ status: "quota", resetsAt: "2026-12-17T18:13:00+00:00" });
    const plain = async () => ({ code: 1, stdout: "", stderr: "boom", timedOut: false, durationMs: 3 });
    const failed = await runFix(fixOpts({ runner: plain }));
    expect(failed.status).toBe("failed");
    expect(failed.resetsAt).toBeUndefined();
  });

  it("uses the bracketed local time only without a duration, else an hour", () => {
    const local = new Date(2026, 11, 18, 3, 20);
    expect(quotaResetsAt("quota exhausted (2026-12-18 03:20)", NOW, "UTC")).toBe(new Date(local).toISOString().replace(".000Z", "+00:00"));
    expect(quotaResetsAt("quota exhausted", NOW, "UTC")).toBe("2026-12-17T18:43:00+00:00");
    expect(quotaResetsAt("rate limited", NOW, "UTC")).toBeNull();
  });
});

describe("helpers", () => {
  it("statusForExit treats a null code as failed", () => {
    expect(statusForExit(null)).toBe("failed");
  });

  it("truncateBytes caps at the byte limit", () => {
    expect(truncateBytes("abc", 10)).toBe("abc");
    expect(Buffer.byteLength(truncateBytes("x".repeat(5000), 4096))).toBe(4096);
    expect(truncateBytes("aé", 2)).toBe("a");
  });

  it("buildFixEnv drops undefined values and sets the project", () => {
    const env = buildFixEnv("p", { A: "1", B: undefined, TIRION_VORTEX_PROJECT: "old" });
    expect(env).toEqual({ A: "1", TIRION_VORTEX_PROJECT: "p" });
  });
});

describe("preflight", () => {
  it("returns vortexReady true and the doctor data", async () => {
    const res = await preflight(cmdPrefix);
    expect(res.vortexReady).toBe(true);
    expect(res.doctor).toEqual({ ok: true, version: "0.4.0.980" });
  });

  it("throws VortexNotReadyError when vortex status exits 1 and requireVortex is true", async () => {
    vi.stubEnv("FAKE_TIRION_VORTEX_EXIT", "1");
    await expect(preflight(cmdPrefix, { requireVortex: true })).rejects.toBeInstanceOf(VortexNotReadyError);
  });

  it("returns vortexReady false when vortex status exits 1 and requireVortex is false", async () => {
    vi.stubEnv("FAKE_TIRION_VORTEX_EXIT", "1");
    const res = await preflight(cmdPrefix, { requireVortex: false });
    expect(res.vortexReady).toBe(false);
    const byDefault = await preflight(cmdPrefix);
    expect(byDefault.vortexReady).toBe(false);
  });

  it("throws when doctor reports an error", async () => {
    vi.stubEnv("FAKE_TIRION_DOCTOR", "error");
    await expect(preflight(cmdPrefix)).rejects.toThrow(/no provider is configured/);
  });

  it("throws when doctor prints no JSON", async () => {
    vi.stubEnv("FAKE_TIRION_DOCTOR", "badjson");
    await expect(preflight(cmdPrefix)).rejects.toBeInstanceOf(TirionDoctorError);
  });

  it("throws when doctor prints JSON that is not an object", async () => {
    const runner = (cmd: string[]) =>
      Promise.resolve({
        code: 0,
        stdout: cmd.includes("doctor") ? "[1]" : "",
        stderr: "",
        timedOut: false,
        durationMs: 1,
      });
    await expect(preflight(cmdPrefix, { runner })).rejects.toThrow(/unexpected shape/);
  });

  it("describes a string or odd doctor error", async () => {
    const make = (error: unknown) => (cmd: string[]) =>
      Promise.resolve({
        code: cmd.includes("doctor") ? 1 : 0,
        stdout: cmd.includes("doctor") ? JSON.stringify({ error }) : "",
        stderr: "",
        timedOut: false,
        durationMs: 1,
      });
    await expect(preflight(cmdPrefix, { runner: make("boom") })).rejects.toThrow(/boom/);
    await expect(preflight(cmdPrefix, { runner: make({ code: 7 }) })).rejects.toThrow(/"code":7/);
  });
});
