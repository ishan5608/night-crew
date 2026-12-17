import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AlreadyRunningError, acquireLock, isAlive, releaseLock, type LockInfo } from "../../src/lib/lock.js";
import { readJson, writeJsonAtomic } from "../../src/lib/state.js";

let dir: string;
let lockPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nc-lock-"));
  lockPath = join(dir, "crew.lock");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function deadPid(): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", ""], { shell: false, stdio: "ignore" });
    child.on("error", reject);
    child.on("exit", () => {
      if (child.pid === undefined) reject(new Error("no pid"));
      else resolve(child.pid);
    });
  });
}

function oldLock(pid: number): LockInfo {
  return { pid, runId: "2026-12-20-2300", startedAt: "2026-12-20T23:00:00+05:30", host: "old" };
}

describe("lock", () => {
  it("takes a fresh lock and releases it", () => {
    const { lock, stale } = acquireLock(lockPath, "2026-12-21-0100", "Asia/Kolkata");
    expect(stale).toBeUndefined();
    expect(lock).toMatchObject({ pid: process.pid, runId: "2026-12-21-0100" });
    expect(lock.startedAt).toMatch(/\+05:30$/);
    expect(typeof lock.host).toBe("string");
    expect(readJson(lockPath, null)).toEqual(lock);
    releaseLock(lockPath);
    expect(existsSync(lockPath)).toBe(false);
    releaseLock(lockPath); // releasing twice is fine
  });

  it("refuses when the lock's pid is alive", () => {
    writeJsonAtomic(lockPath, oldLock(process.pid));
    expect(() => acquireLock(lockPath, "2026-12-21-0100")).toThrow(AlreadyRunningError);
    expect(readJson<LockInfo | null>(lockPath, null)?.runId).toBe("2026-12-20-2300");
  });

  it("takes over a lock whose pid is dead and reports it as stale", async () => {
    const pid = await deadPid();
    expect(isAlive(pid)).toBe(false);
    writeJsonAtomic(lockPath, oldLock(pid));
    const { lock, stale } = acquireLock(lockPath, "2026-12-21-0100");
    expect(stale).toEqual(oldLock(pid));
    expect(lock.pid).toBe(process.pid);
    expect(readJson<LockInfo | null>(lockPath, null)?.runId).toBe("2026-12-21-0100");
  });

  it("isAlive handles odd pids", () => {
    expect(isAlive(process.pid)).toBe(true);
    expect(isAlive(0)).toBe(false);
    expect(isAlive(-1)).toBe(false);
    expect(isAlive(1.5)).toBe(false);
  });
});
