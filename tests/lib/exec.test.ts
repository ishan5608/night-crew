import { describe, expect, it } from "vitest";
import { run } from "../../src/lib/exec.js";

const node = process.execPath;

describe("run", () => {
  it("captures stdout on success", async () => {
    const res = await run([node, "-e", "process.stdout.write('hello')"], { timeoutMs: 10_000 });
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("hello");
    expect(res.timedOut).toBe(false);
    expect(res.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("reports a non-zero exit code and stderr", async () => {
    const res = await run([node, "-e", "process.stderr.write('bad'); process.exit(3)"], { timeoutMs: 10_000 });
    expect(res.code).toBe(3);
    expect(res.stderr).toBe("bad");
  });

  it("kills a child that never ends at the timeout", async () => {
    const res = await run([node, "-e", "setInterval(() => {}, 1000)"], { timeoutMs: 300 });
    expect(res.timedOut).toBe(true);
    expect(res.code).not.toBe(0);
    expect(res.durationMs).toBeLessThan(5_000);
  });

  it("escalates to SIGKILL when SIGTERM is ignored", async () => {
    const script = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)";
    const res = await run([node, "-e", script], { timeoutMs: 300 });
    expect(res.timedOut).toBe(true);
    expect(res.code).toBeNull();
  }, 15_000);

  it("passes arguments unchanged, without a shell", async () => {
    const arg = "x; echo hacked";
    const res = await run([node, "-e", "process.stdout.write(JSON.stringify(process.argv.slice(1)))", arg], {
      timeoutMs: 10_000,
    });
    expect(JSON.parse(res.stdout)).toEqual([arg]);
    expect(res.stdout).not.toContain("\nhacked");
  });

  it("calls onSpawn with a pid", async () => {
    let pid: number | undefined;
    await run([node, "-e", ""], {
      timeoutMs: 10_000,
      onSpawn: (p) => {
        pid = p;
      },
    });
    expect(typeof pid).toBe("number");
    expect(pid).toBeGreaterThan(0);
  });

  it("writes input to stdin and uses cwd and env", async () => {
    const script =
      "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>process.stdout.write(d+'|'+process.env.NC_TEST+'|'+process.cwd()))";
    const cwd = process.cwd();
    const res = await run([node, "-e", script], {
      timeoutMs: 10_000,
      input: "abc",
      cwd,
      env: { NC_TEST: "yes", PATH: process.env.PATH ?? "" },
    });
    expect(res.stdout).toBe(`abc|yes|${cwd}`);
  });

  it("returns code null and the error when the program is missing", async () => {
    const res = await run(["nightcrew-no-such-program-xyz"], { timeoutMs: 10_000 });
    expect(res.code).toBeNull();
    expect(res.stderr).toContain("ENOENT");
  });

  it("rejects an empty command", async () => {
    await expect(run([], { timeoutMs: 1_000 })).rejects.toThrow("empty command");
  });
});
