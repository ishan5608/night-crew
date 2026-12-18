/**
 * The single place where Night Crew starts external programs.
 * Always `spawn` with an argument array and `shell: false`; never `exec()` or shell strings.
 */
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

export interface RunOptions {
  cwd?: string;
  timeoutMs: number;
  env?: Record<string, string>;
  input?: string;
  onSpawn?: (pid: number) => void;
  /** Each stderr chunk as it arrives (stderr is still captured in full). */
  onStderr?: (chunk: string) => void;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

/** Grace period between SIGTERM and SIGKILL. */
export const KILL_GRACE_MS = 5_000;

function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    const taskkill = path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    const killer = spawn(taskkill, ["/pid", String(child.pid), "/T", "/F"], {
      shell: false,
      stdio: "ignore",
      windowsHide: true,
    });
    killer.on("error", () => undefined);
    return;
  }
  try {
    child.kill(signal);
  } catch {
    // The process already exited.
  }
}

export function run(cmd: string[], opts: RunOptions): Promise<RunResult> {
  const [file, ...args] = cmd;
  if (file === undefined || file === "") {
    return Promise.reject(new Error("run: empty command"));
  }
  const started = Date.now();

  return new Promise<RunResult>((resolve) => {
    const child = spawn(file, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      shell: false,
      detached: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      try {
        opts.onStderr?.(chunk);
      } catch {
        // A listener (e.g. saving the session id on a full disk) never changes the run's result.
      }
    });

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killTree(child, "SIGTERM");
      killTimer = setTimeout(() => killTree(child, "SIGKILL"), KILL_GRACE_MS);
    }, opts.timeoutMs);

    const finish = (code: number | null, extraErr?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      resolve({
        code,
        stdout,
        stderr: extraErr ? stderr + extraErr : stderr,
        timedOut,
        durationMs: Date.now() - started,
      });
    };

    child.on("error", (err: Error) => finish(null, err.message));
    child.on("close", (code: number | null) => finish(code));

    if (child.pid !== undefined) opts.onSpawn?.(child.pid);

    child.stdin.on("error", () => undefined);
    if (opts.input !== undefined) child.stdin.write(opts.input);
    child.stdin.end();
  });
}

// ---- a long-running child in its own process group (the plug-test drill) ----

export interface DetachedChild {
  pid: number;
  /** Resolves with the exit code (null when killed by a signal) once the child is gone. */
  exited: Promise<number | null>;
}

/**
 * Start `cmd` with inherited stdio in its own process group (`detached` on POSIX), so `killProcessGroup` can kill the
 * whole tree the way closing a terminal does. The group is killed at `timeoutMs`.
 */
export function startDetached(cmd: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number }): DetachedChild {
  const [file, ...args] = cmd;
  if (file === undefined || file === "") throw new Error("startDetached: empty command");
  const child = spawn(file, args, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    shell: false,
    detached: process.platform !== "win32",
    windowsHide: true,
    stdio: "inherit",
  });
  const pid = child.pid;
  if (pid === undefined) throw new Error(`startDetached: could not start ${file}`);
  const exited = new Promise<number | null>((resolve) => {
    child.on("error", () => resolve(null));
    child.on("exit", (code) => resolve(code));
  });
  const timer = setTimeout(() => void killProcessGroup(pid), opts.timeoutMs);
  timer.unref();
  void exited.then(() => clearTimeout(timer));
  return { pid, exited };
}

/** SIGKILL the process group led by `pid` (`taskkill /pid <pid> /T /F` on Windows). Never throws. */
export function killProcessGroup(pid: number): Promise<void> {
  if (process.platform === "win32") {
    const taskkill = path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    return new Promise<void>((resolve) => {
      const killer = spawn(taskkill, ["/pid", String(pid), "/T", "/F"], { shell: false, stdio: "ignore", windowsHide: true });
      const timer = setTimeout(() => resolve(), 30_000);
      const done = (): void => {
        clearTimeout(timer);
        resolve();
      };
      killer.on("error", done);
      killer.on("exit", done);
    });
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The group is already gone.
  }
  return Promise.resolve();
}
