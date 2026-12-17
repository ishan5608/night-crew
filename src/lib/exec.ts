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
