import { describe, expect, it } from "vitest";
import type { RunResult } from "../../src/lib/exec.js";
import {
  checkGhAuth,
  checkProviderKeys,
  checkQueue,
  checkSonar,
  checkTarget,
  checkTirion,
  PreflightError,
  providerKeyNames,
  providerOf,
  runPreflightChecks,
  type PreflightGit,
  type PreflightPorts,
} from "../../src/lib/preflight.js";
import { PUBLIC_API_SCRIPT } from "../../src/lib/publicapi.js";
import type { Runner } from "../../src/lib/tirion.js";

const API_CMD = `python3 -I ${PUBLIC_API_SCRIPT}`;

const MODELS = { planner: "google:gemini-3.5-flash-lite", verifier: "openai:gpt-6-mini", reporter: "google:gemini-3.5-flash" };
const ENV = { SONAR_TOKEN: "sonar-value", GEMINI_API_KEY: "g-value", OPENAI_API_KEY: "o-value" };

function res(r: Partial<RunResult>): RunResult {
  return { code: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1, ...r };
}

function runnerOf(answers: Record<string, Partial<RunResult>>, calls: string[] = []): Runner {
  return async (cmd) => {
    calls.push(cmd.join(" "));
    return res(answers[cmd.join(" ")] ?? { code: 0, stdout: '{"data":{}}' });
  };
}

function fakeGit(patch: Partial<PreflightGit> = {}, calls: string[] = []): PreflightGit {
  return {
    fetch: async () => void calls.push("fetch"),
    isDirty: async () => false,
    currentBranch: async () => "main",
    checkout: async (b) => void calls.push(`checkout ${b}`),
    pullFastForward: async () => void calls.push("pull"),
    headSha: async () => "abc",
    ...patch,
  };
}

async function failure(p: Promise<unknown>): Promise<PreflightError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(PreflightError);
  return err as PreflightError;
}

describe("preflight checks", () => {
  it("gh auth status: passes on exit 0, explains a failure or a timeout", async () => {
    await expect(checkGhAuth(runnerOf({}))).resolves.toBeUndefined();
    const err = await failure(checkGhAuth(runnerOf({ "gh auth status": { code: 1, stderr: "not logged in" } })));
    expect(err.check).toBe("gh auth status");
    expect(err.message).toBe("gh auth status: exit 1. not logged in Run `gh auth login`.");
    expect((await failure(checkGhAuth(runnerOf({ "gh auth status": { code: null, timedOut: true } })))).message).toContain("timed out");
  });

  it("SonarQube: needs SONAR_TOKEN and a valid token, or a working call without validateToken", async () => {
    const gate = { qualityGate: async () => "OK" };
    await expect(checkSonar({ ...gate, validateToken: async () => true }, ENV, "p")).resolves.toBeUndefined();
    await expect(checkSonar(gate, ENV, "p")).resolves.toBeUndefined();
    expect((await failure(checkSonar(gate, {}, "p"))).message).toBe("SonarQube: SONAR_TOKEN is not set");
    expect((await failure(checkSonar({ ...gate, validateToken: async () => false }, ENV, "p"))).message).toContain("rejected");
    const down = { qualityGate: async () => Promise.reject(new Error("HTTP 503")) };
    expect((await failure(checkSonar(down, ENV, "p"))).message).toContain("failed: HTTP 503");
    expect((await failure(checkSonar({ ...gate, validateToken: async () => Promise.reject("boom") }, ENV, "p"))).message).toContain("boom");
  });

  it("provider keys: one key per provider in config.models", () => {
    expect(providerOf("google:gemini-3.5-flash")).toBe("google");
    expect(providerOf("openrouter/meta")).toBe("openrouter");
    expect(providerOf("plain")).toBe("plain");
    expect(providerKeyNames("google")).toEqual(["GEMINI_API_KEY", "GOOGLE_API_KEY"]);
    expect(providerKeyNames("my-llm")).toEqual(["MY_LLM_API_KEY"]);
    expect(() => checkProviderKeys(MODELS, ENV)).not.toThrow();
    expect(() => checkProviderKeys(MODELS, { ...ENV, GEMINI_API_KEY: undefined, GOOGLE_API_KEY: "x" })).not.toThrow();
    expect(() => checkProviderKeys(MODELS, { ...ENV, OPENAI_API_KEY: "  " })).toThrow("no key for openai: set OPENAI_API_KEY");
  });

  it("Tirion: runs doctor only (never vortex status) and reports its error", async () => {
    const calls: string[] = [];
    await checkTirion(["tirion"], runnerOf({}, calls));
    expect(calls).toEqual(["tirion doctor --json"]);
    const bad = runnerOf({ "tirion doctor --json": { code: 1, stdout: '{"error":"no provider"}' } });
    expect((await failure(checkTirion(["tirion"], bad))).check).toBe("Tirion");
  });

  it("target: passes on a clean main equal to origin/main", async () => {
    const calls: string[] = [];
    await checkTarget(fakeGit({}, calls));
    expect(calls).toEqual(["fetch", "pull"]);
  });

  it("target: switches a clean tree on another branch to main", async () => {
    const calls: string[] = [];
    const notes: string[] = [];
    await checkTarget(fakeGit({ currentBranch: async () => "nightcrew/NC-001" }, calls), (m) => notes.push(m));
    expect(calls).toEqual(["fetch", "checkout main", "pull"]);
    expect(notes).toEqual(["The target was on nightcrew/NC-001; switched to main."]);
    await expect(checkTarget(fakeGit({ currentBranch: async () => "x" }))).resolves.toBeUndefined();
  });

  it("target: fails when dirty, diverged, or ahead", async () => {
    expect((await failure(checkTarget(fakeGit({ isDirty: async () => true })))).message).toContain("uncommitted changes");
    const diverged = fakeGit({ pullFastForward: async () => Promise.reject(new Error("Not possible to fast-forward")) });
    expect((await failure(checkTarget(diverged))).message).toContain("diverged");
    const ahead = fakeGit({ headSha: async (ref) => (ref === "main" ? "1111111111111111" : "2222222222222222") });
    expect((await failure(checkTarget(ahead))).message).toBe("target: main (111111111111) differs from origin/main (222222222222)");
  });

  it("queue: at least minQueueToStart after the scan", async () => {
    expect(await checkQueue(async () => 3, 3)).toBe(3);
    expect((await failure(checkQueue(async () => 2, 3))).message).toBe("queue: 2 items queued after the scan, fewer than minQueueToStart 3");
    expect((await failure(checkQueue(async () => Promise.reject(new Error("down")), 0))).message).toBe("queue: the scan failed: down");
  });
});

describe("runPreflightChecks", () => {
  function ports(patch: Partial<PreflightPorts> = {}): PreflightPorts {
    return {
      config: { pythonCmd: ["python3"], targetDir: ".", testDir: "tests", models: MODELS, minQueueToStart: 1, tirion: { command: ["tirion"], timeoutSec: 30 }, sonar: { baseUrl: "https://s", organization: "o", targetProjectKey: "p" } },
      env: ENV,
      runner: runnerOf({ [API_CMD]: { stdout: '{"changes":[]}' } }),
      sonar: { qualityGate: async () => "OK" },
      git: fakeGit({ isDirty: async () => true }),
      scanQueue: async () => 5,
      ...patch,
    };
  }

  it("runs only gh, SonarQube, the key and the public API check on a resume", async () => {
    expect(await runPreflightChecks(ports(), true)).toEqual({ checks: ["gh", "sonar", "provider_key", "public_api"] });
  });

  it.each([true, false])("fails when the public API check can't run (resume: %s)", async (resume) => {
    const runner = runnerOf({ [API_CMD]: { code: null, stderr: "spawn python3 ENOENT" } });
    const err = await failure(runPreflightChecks(ports({ runner, git: fakeGit() }), resume));
    expect(err.check).toBe("public API check");
    expect(err.message).toContain("could not check the public API: ");
    expect(err.message).toContain("spawn python3 ENOENT. Check `pythonCmd` (python3) in the config");
  });

  it("runs every check on a new run, in order", async () => {
    expect(await runPreflightChecks(ports({ git: fakeGit() }), false)).toEqual({
      checks: ["gh", "sonar", "provider_key", "public_api", "tirion", "target", "queue"],
      queued: 5,
    });
  });

  it("stops at the first failing check", async () => {
    let scanned = false;
    const scanQueue = async (): Promise<number> => {
      scanned = true;
      return 5;
    };
    const p = ports({ scanQueue });
    expect((await failure(runPreflightChecks(p, false))).check).toBe("target");
    expect(scanned).toBe(false);
  });
});
