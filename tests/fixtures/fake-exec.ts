/**
 * A fake `exec.run` that answers git, gh, tirion and pytest calls from a small in-memory world.
 * Nothing here starts a process or touches the network.
 */
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { run, type RunOptions, type RunResult } from "../../src/lib/exec.js";
import { PUBLIC_API_SCRIPT } from "../../src/lib/publicapi.js";

export interface TirionScript {
  code: number;
  finalText?: string | null;
  sessionId?: string;
  costMicros?: number;
  /** Edits Tirion "makes": `path → content` writes a file; `null` deletes it. */
  writes?: Record<string, string | null>;
  /** Porcelain codes for the paths it touches (default ` M` for existing files, `??` for new ones). */
  status?: Record<string, string>;
  numstat?: string;
  deleted?: string[];
  diffU0?: string;
}

/** The environment preflight needs (fake values; never real tokens). */
export const PREFLIGHT_ENV: NodeJS.ProcessEnv = { SONAR_TOKEN: "fake-sonar-value", GEMINI_API_KEY: "fake-gemini-value" };

export interface Call {
  cmd: string[];
  opts: RunOptions;
}

export class FakeWorld {
  current = "main";
  /** branch → commits ahead of origin/main */
  local = new Map<string, number>();
  remote = new Map<string, number>();
  /** path → porcelain XY code */
  changes = new Map<string, string>();
  numstat = "";
  deleted: string[] = [];
  diffU0 = "";
  tirion: TirionScript[] = [];
  testResult: Partial<RunResult> = { code: 0 };
  prs: unknown[] = [];
  /** Extra answers checked first: return a result to override the world. */
  overrides: ((cmd: string[]) => Partial<RunResult> | undefined)[] = [];
  /** `ref:path` → content, for `Git.showFile`; anything else is a missing file. */
  files = new Map<string, string>();
  /** Run `scripts/public_api.py` with the real `python3` (it only parses text); else it reports nothing. */
  realPublicApi = false;
  calls: Call[] = [];
  staged: string[][] = [];
  commits: string[] = [];
  pid = 4242;

  constructor(
    readonly targetDir: string,
    readonly testBin = "pytest",
  ) {}

  runner = async (cmd: string[], opts: RunOptions): Promise<RunResult> => {
    this.calls.push({ cmd, opts });
    for (const o of this.overrides) {
      const r = o(cmd);
      if (r) return result(r);
    }
    if (cmd.at(-1) === PUBLIC_API_SCRIPT) return this.publicApi(opts);
    const [bin, ...args] = cmd;
    if (bin === "git") return result(this.git(args));
    if (bin === "gh") return result({ code: 0, stdout: JSON.stringify(this.prs) });
    if (bin === "tirion") {
      opts.onSpawn?.(this.pid);
      return result(this.runTirion());
    }
    if (bin === this.testBin) {
      opts.onSpawn?.(this.pid + 1);
      return result(this.testResult);
    }
    return result({ code: 127, stderr: `unknown command ${String(bin)}` });
  };

  private publicApi(opts: RunOptions): Promise<RunResult> {
    if (this.realPublicApi) return run(["python3", "-I", PUBLIC_API_SCRIPT], opts);
    return Promise.resolve(result({ stdout: JSON.stringify({ changes: [], owners: [] }) }));
  }

  /** Commands run, as space-joined strings. */
  get commands(): string[] {
    return this.calls.map((c) => c.cmd.join(" "));
  }

  sha(ref: string): string {
    const branch = ref.replace(/^origin\//, "");
    const n = ref.startsWith("origin/") ? this.remote.get(branch) : this.local.get(branch);
    return `sha-${branch}-${n ?? 0}`;
  }

  private runTirion(): Partial<RunResult> {
    const script = this.tirion.shift();
    if (!script) return { code: 1, stdout: "", stderr: "no scripted Tirion run left" };
    this.applyEdits(script);
    const out = {
      final_text: script.finalText ?? "done",
      outcome: { status: script.code === 0 ? "completed" : "failed" },
      session_id: script.sessionId ?? `sess-${this.calls.length}`,
      usage: { turn: { estimated_usd_micros: script.costMicros ?? 10_000 } },
    };
    return { code: script.code, stdout: JSON.stringify(out) };
  }

  private applyEdits(script: TirionScript): void {
    for (const [path, content] of Object.entries(script.writes ?? {})) {
      const file = join(this.targetDir, path);
      if (content === null) rmSync(file, { force: true });
      else writeFileSync(file, content);
      this.changes.set(path, script.status?.[path] ?? (content === null ? " D" : "??"));
    }
    for (const [path, code] of Object.entries(script.status ?? {})) this.changes.set(path, code);
    if (script.numstat !== undefined) this.numstat = script.numstat;
    if (script.deleted !== undefined) this.deleted = script.deleted;
    if (script.diffU0 !== undefined) this.diffU0 = script.diffU0;
  }

  private git(args: string[]): Partial<RunResult> {
    const key = args.slice(0, 2).join(" ");
    const handler = this.handlers()[key] ?? this.handlers()[args[0] ?? ""];
    return handler ? handler(args) : { code: 1, stderr: `fake git: no answer for ${args.join(" ")}` };
  }

  private handlers(): Record<string, (args: string[]) => Partial<RunResult>> {
    return {
      fetch: () => ({ code: 0 }),
      "rev-parse --verify": (a) => this.revParse(a),
      "rev-parse --abbrev-ref": () => ok(`${this.current}\n`),
      "rev-list": (a) => ok(`${this.ahead(a[2] ?? "")}\n`),
      checkout: (a) => this.checkout(a),
      status: () => ok([...this.changes].map(([p, c]) => `${c} ${p}`).join("\0") + (this.changes.size ? "\0" : "")),
      "reset --hard": () => {
        for (const [p, c] of this.changes) if (c !== "??") this.changes.delete(p);
        return ok("");
      },
      clean: () => {
        for (const [p, c] of this.changes) if (c === "??") this.cleanFile(p);
        return ok("");
      },
      "diff --numstat": () => ok(this.numstat),
      "ls-files": () => ok(this.untracked().join("\n")),
      "diff --name-only": () => ok(this.deleted.join("\n")),
      "diff -U0": () => ok(this.diffU0),
      "diff --no-renames": () => ok(this.diffU0),
      "ls-tree": (a) => ok(this.files.has(`${a[2]}:${a[4]}`) ? `${a[4]}\n` : ""),
      "cat-file": (a) => ok(this.files.get(a[2] ?? "") ?? ""),
      "merge-base": () => ok("sha-merge-base\n"),
      add: (a) => {
        this.staged.push(a.slice(2));
        return ok("");
      },
      commit: (a) => this.commit(a[2] ?? ""),
      branch: (a) => {
        this.local.delete(a[2] ?? "");
        return ok("");
      },
      push: () => ok(""),
      pull: () => ok("Already up to date.\n"),
    };
  }

  private untracked(): string[] {
    return [...this.changes].filter(([, c]) => c === "??").map(([p]) => p);
  }

  private cleanFile(path: string): void {
    rmSync(join(this.targetDir, path), { force: true });
    this.changes.delete(path);
  }

  private revParse(args: string[]): Partial<RunResult> {
    const ref = args[args.length - 1] ?? "";
    if (ref.startsWith("refs/remotes/origin/")) return { code: this.remote.has(ref.slice(20)) ? 0 : 1 };
    if (ref.startsWith("refs/heads/")) return { code: this.local.has(ref.slice(11)) ? 0 : 1 };
    return ok(`${this.sha(ref === "HEAD" ? this.current : ref)}\n`);
  }

  private ahead(range: string): number {
    const ref = range.split("..")[1] ?? "";
    return (ref.startsWith("origin/") ? this.remote.get(ref.slice(7)) : this.local.get(ref)) ?? 0;
  }

  private checkout(args: string[]): Partial<RunResult> {
    if (args[1] === "-B") {
      this.local.set(args[2] ?? "", 0);
      this.current = args[2] ?? "";
    } else if (args[1] === "--detach") {
      this.current = "HEAD";
    } else {
      const b = args[1] ?? "";
      if (!this.local.has(b)) this.local.set(b, this.remote.get(b) ?? 0);
      this.current = b;
    }
    return ok("");
  }

  private commit(message: string): Partial<RunResult> {
    this.commits.push(message);
    this.local.set(this.current, (this.local.get(this.current) ?? 0) + 1);
    this.changes.clear();
    return ok("");
  }
}

function ok(stdout: string): Partial<RunResult> {
  return { code: 0, stdout };
}

function result(r: Partial<RunResult>): RunResult {
  return { code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut: r.timedOut ?? false, durationMs: 5 };
}
