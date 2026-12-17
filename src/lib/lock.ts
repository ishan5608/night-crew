/** `state/crew.lock`: makes sure two crews never run at once (SPEC section 7). */
import { rmSync } from "node:fs";
import { hostname } from "node:os";
import { readJson, writeJsonAtomic } from "./state.js";
import { nowIso } from "./time.js";

export interface LockInfo {
  pid: number;
  runId: string;
  startedAt: string;
  host: string;
}

export class AlreadyRunningError extends Error {
  constructor(readonly lock: LockInfo) {
    super(`Night Crew is already running (pid ${lock.pid}, run ${lock.runId}, since ${lock.startedAt})`);
    this.name = "AlreadyRunningError";
  }
}

/** True if a process with this pid exists (EPERM means it exists but belongs to someone else). */
export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Take the lock for `runId`. Throws `AlreadyRunningError` if the lock's pid is alive.
 * If an old lock's pid is dead, takes over and returns it as `stale`.
 */
export function acquireLock(path: string, runId: string, tz?: string): { lock: LockInfo; stale?: LockInfo } {
  const existing = readJson<LockInfo | undefined>(path, undefined);
  if (existing && isAlive(existing.pid)) throw new AlreadyRunningError(existing);
  const lock: LockInfo = { pid: process.pid, runId, startedAt: nowIso(tz), host: hostname() };
  writeJsonAtomic(path, lock);
  return existing ? { lock, stale: existing } : { lock };
}

export function releaseLock(path: string): void {
  rmSync(path, { force: true });
}
