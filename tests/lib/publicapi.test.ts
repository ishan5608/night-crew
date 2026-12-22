import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run, type RunOptions, type RunResult } from "../../src/lib/exec.js";
import {
  apiFiles,
  MAX_API_CHANGES,
  PUBLIC_API_SCRIPT,
  PUBLIC_API_TIMEOUT_MS,
  probePublicApi,
  publicApiProblems,
  signatureOwners,
  type PublicApiDeps,
} from "../../src/lib/publicapi.js";

const FILE = "boltons/dictutils.py";
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "nc-api-"));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function deps(runner: PublicApiDeps["runner"] = run): PublicApiDeps {
  return { config: { pythonCmd: ["python3"], targetDir: dir, testDir: "tests" }, runner };
}

/** Problems between two versions of `FILE`, from the real script. */
function compare(before: string | null, after: string | null): Promise<string[]> {
  return publicApiProblems(deps(), [FILE], async () => before, async () => after);
}

/** The changes only, without the `public API changed: <file> ` prefix. */
async function changes(before: string | null, after: string | null): Promise<string[]> {
  return (await compare(before, after)).map((p) => p.replace(`public API changed: ${FILE} `, ""));
}

const method = (def: string, body = "pass"): string => `class OrderedMultiDict(dict):\n    ${def}\n        ${body}\n`;
const fn = (params: string): string => `def f(${params}):\n    pass\n`;

describe("public_api.py compare", () => {
  it("reports the parameter renames of PR #97 and PR #122", async () => {
    expect(await compare(method("def update(self, E, **F):"), method("def update(self, other, **F):"))).toEqual([
      "public API changed: boltons/dictutils.py OrderedMultiDict.update(E → other)",
    ]);
    expect(await changes(method("def update(self, E=(), **F):"), method("def update(self, other_map=(), **F):"))).toEqual([
      "OrderedMultiDict.update(E → other_map)",
    ]);
  });

  it.each([
    ["a private method's parameter", method("def _update_from_omd(self, E):"), method("def _update_from_omd(self, other):")],
    ["a removed return", method("def clear(self):", "return"), method("def clear(self):")],
    ["a new private helper", fn("a"), `${fn("a")}def _helper(b):\n    pass\n`],
    ["a new public function", fn("a"), `${fn("a")}def g(b):\n    pass\n`],
    ["a removed private function", `${fn("a")}def _g():\n    pass\n`, fn("a")],
    ["a method of a private class", "class _A:\n    def go(self, a): pass\n", "class _A:\n    def go(self, b): pass\n"],
    ["a function nested in a function", "def f():\n    def g(a): pass\n", "def f():\n    def g(b): pass\n"],
    ["a new optional parameter at the end", fn("a, b=1"), fn("a, b=1, c=None")],
    ["a new optional keyword-only parameter", fn("a, *, b"), fn("a, *, c=1, b")],
    ["reordered keyword-only parameters", fn("*, a, b"), fn("*, b, a")],
    ["a new setter on a property", "class A:\n    @property\n    def x(self): pass\n", "class A:\n    @property\n    def x(self): pass\n    @x.setter\n    def x(self, value): pass\n"],
    ["swapped if/else definitions", `if X:\n    def f(a): pass\nelse:\n    def f(a, b): pass\n`, `if not X:\n    def f(a, b): pass\nelse:\n    def f(a): pass\n`],
    ["a new file", null, fn("a")],
    ["a method replaced by an alias", "class A:\n    def flush(self): pass\n    def truncate(self): pass\n", "class A:\n    def flush(self): pass\n    truncate = flush\n"],
    ["next = __next__", "class A:\n    def __next__(self): pass\n    def next(self): pass\n", "class A:\n    def __next__(self): pass\n    next = __next__\n"],
    ["a decorated property made a property() call", "class A:\n    @property\n    def x(self): pass\n    @x.setter\n    def x(self, v): pass\n", "class A:\n    def _get(self): pass\n    def _set(self, v): pass\n    x = property(_get, _set)\n"],
    ["a property() call made a decorator", "class A:\n    def x(self): pass\n    x = property(x)\n", "class A:\n    @property\n    def x(self): pass\n"],
    ["a method moved to a base class in the file", "class A:\n    def go(self, a): pass\n", "class _Root:\n    def go(self, a): pass\nclass _Base(_Root): pass\nclass A(_Base): pass\n"],
    ["a function that is now imported", fn("a"), "try:\n    from ._impl import f\nexcept ImportError:\n    from .slow import g as f\n"],
    ["a function bound to another value", fn("a"), "f = make()\n"],
    ["a class kept as an alias", "class A:\n    def go(self): pass\n", "class _A:\n    def go(self): pass\nA = _A\n"],
    ["a redefined function's dead first definition removed", `${fn("a")}${fn("b")}`, fn("b")],
    ["a renamed self", method("def go(this, a):"), method("def go(self, a):")],
    ["a renamed cls", method("@classmethod\n    def go(self, a):"), method("@classmethod\n    def go(cls, a):")],
    ["a method made static", method("def go(self, a):"), method("@staticmethod\n    def go(a):")],
    ["added @overload stubs", fn("a"), `import typing\n@typing.overload\ndef f(a: int) -> int: ...\n@overload\ndef f(a: str, b: int) -> str: ...\n${fn("a")}`],
    ["a removed unused import", "import os\nfrom a import b\n", ""],
    ["a removed private constant", "_X = 1\n", ""],
    ["a renamed parameter of an unconditionally deleted helper", `${fn("a")}del f\n`, `${fn("b")}del f\n`],
    ["a removed temporary name", "tmp = 1\ndel tmp\n", ""],
    ["aliases and bases that go in circles", "a = b\nb = a\nclass C(C): pass\n", "a = b\nb = a\nclass C(C): pass\n"],
    ["a property made a cached one", method("@property\n    def x(self):"), method("@cachedproperty\n    def x(self):")],
  ])("accepts %s", async (_name, before, after) => {
    expect(await compare(before, after)).toEqual([]);
  });

  it.each([
    ["a removed parameter", fn("a, b"), fn("a"), "f(b removed)"],
    ["reordered parameters", fn("a, b"), fn("b, a"), "f(reordered: a, b → b, a)"],
    ["a lost default", fn("a, b=1"), fn("a, b"), "f(b lost its default)"],
    ["a new required parameter", fn("a"), fn("a, b"), "f(b is new and required)"],
    ["an optional parameter in the middle", fn("a, b=1"), fn("a, c=2, b=1"), "f(c is new and not at the end)"],
    ["an optional parameter before *args", fn("a, *args"), fn("a, b=1, *args"), "f(b is new and not at the end)"],
    ["a parameter made keyword-only", fn("a, b"), fn("a, *, b"), "f(b became keyword-only)"],
    ["a renamed keyword-only parameter", fn("a, *, Key=1"), fn("a, *, key=1"), "f(Key → key)"],
    ["a lost keyword-only default", fn("*, key=1"), fn("*, key"), "f(key lost its default)"],
    ["renamed *args", fn("*args"), fn("*values"), "f(*args → *values)"],
    ["removed **kwargs", fn("a, **kw"), fn("a"), "f(**kw → no **kwargs)"],
    ["a renamed function", fn("a"), "def g(a): pass\n", "f removed"],
    ["a renamed class, without its methods", "class A:\n    def go(self): pass\n", "class B:\n    def go(self): pass\n", "A removed"],
    ["a removed dunder method", "class A:\n    def __init__(self, a): pass\n", "class A:\n    pass\n", "A.__init__ removed"],
    ["a class made a function", "class A:\n    pass\n", "def A(): pass\n", "A is no longer a class"],
    ["a function made a class", "def A(): pass\n", "class A:\n    pass\n", "A is no longer a function"],
    ["an async function", "async def f(a): pass\n", "async def f(b): pass\n", "f(a → b)"],
    ["a multi-line def", "def f(\n    first,\n    E=None,  # old\n):\n    pass\n", "def f(\n    first,\n    other=None,\n):\n    pass\n", "f(E → other)"],
    ["a def in try/except", "try:\n    pass\nexcept ImportError:\n    def f(a): pass\n", "try:\n    pass\nexcept ImportError:\n    def f(b): pass\n", "f(a → b)"],
    ["a def in with and else", "with x:\n    if y:\n        pass\n    else:\n        def f(a): pass\n", "with x:\n    pass\n", "f removed"],
    ["an alias with another signature", "def g(b): pass\ndef f(a): pass\n", "def g(b): pass\nf = g\n", "f(a → b)"],
    ["a base class's method with another signature", "class A:\n    def go(self, a): pass\n", "class _B:\n    def go(self, b): pass\nclass A(_B): pass\n", "A.go(a → b)"],
    ["a method only an unknown base could have", "class A(B):\n    def go(self): pass\n", "class A(B): pass\n", "A.go removed"],
    ["a class alias without a method", "class A:\n    def go(self): pass\n", "class _A: pass\nA = _A\n", "A.go removed"],
    ["a static method's first parameter", method("@staticmethod\n    def go(a):"), method("@staticmethod\n    def go(b):"), "OrderedMultiDict.go(a → b)"],
    ["a rename behind @overload stubs", `@overload\ndef f(a: int): ...\n${fn("a")}`, `@overload\ndef f(b: int): ...\n${fn("b")}`, "f(a → b)"],
    ["a wrapped function's rename", `${fn("a")}f = deco(f)\n`, `${fn("b")}f = deco(f)\n`, "f(a → b)"],
    ["a renamed parameter of a conditionally deleted function", `${fn("a")}if X:\n    del f\n`, `${fn("b")}if X:\n    del f\n`, "f(a → b)"],
    ["a removed alias", "def parse_timedelta(t): pass\nparse_td = parse_timedelta\n", "def parse_timedelta(t): pass\n", "parse_td removed"],
    ["a removed constant", "A, B = 1, 2\n", "A = 1\n", "B removed"],
    ["a removed annotated class attribute", "class A:\n    x: int = 1\n", "class A:\n    pass\n", "A.x removed"],
    ["a gained @property", method("def x(self):"), method("@property\n    def x(self):"), "OrderedMultiDict.x(gained @property)"],
    ["a lost @property", method("@property\n    def x(self):"), method("def x(self):"), "OrderedMultiDict.x(lost @property)"],
    ["a lost setter", "class A:\n    @property\n    def x(self): pass\n    @x.setter\n    def x(self, v): pass\n", "class A:\n    @property\n    def x(self): pass\n", "A.x setter removed"],
    ["def made async", fn("a"), `async ${fn("a")}`, "f(def → async def)"],
    ["async def made plain", `async ${fn("a")}`, fn("a"), "f(async def → def)"],
    ["one of two variants", "if X:\n    def f(a): pass\nelse:\n    def f(a, b): pass\n", "if X:\n    def f(a): pass\nelse:\n    def f(a, c): pass\n", "f(b → c)"],
  ])("reports %s", async (_name, before, after, change) => {
    expect(await changes(before, after)).toEqual([change]);
  });

  it("reports every public name of a deleted file", async () => {
    expect(await changes(`${fn("a")}class A:\n    def go(self): pass\ndef _p(): pass\n`, null)).toEqual(["f removed", "A removed"]);
  });

  it("caps a long list of changes", async () => {
    const many = Array.from({ length: MAX_API_CHANGES + 3 }, (_, i) => `def f${i}(): pass\n`).join("");
    const problems = await compare(many, null);
    expect(problems).toHaveLength(MAX_API_CHANGES + 1);
    expect(problems.at(-1)).toBe("public API changed: 3 more changes");
  });

  it("fails closed on a syntax error", async () => {
    const problems = await compare(fn("a"), "def f(a:\n");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^could not check the public API: .*boltons\/dictutils\.py: SyntaxError/s);
  });
});

describe("publicApiProblems", () => {
  const answer = (r: Partial<RunResult>) => async (): Promise<RunResult> => ({ code: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1, ...r });

  it("covers .py files outside testDir only, and doesn't run without one", async () => {
    expect(apiFiles(["a.py", "tests/test_a.py", "tests_extra/b.py", "docs/a.md"], "tests/")).toEqual(["a.py", "tests_extra/b.py"]);
    const never = async (): Promise<never> => {
      throw new Error("not expected");
    };
    expect(await publicApiProblems(deps(never), ["tests/test_a.py", "README.md"], never, never)).toEqual([]);
  });

  it("runs the script isolated, with a timeout and the sources on stdin", async () => {
    const calls: { cmd: string[]; opts: RunOptions }[] = [];
    const runner = async (cmd: string[], opts: RunOptions): Promise<RunResult> => {
      calls.push({ cmd, opts });
      return answer({ stdout: '{"changes": []}' })();
    };
    expect(await publicApiProblems(deps(runner), [FILE], async () => "a", async () => null)).toEqual([]);
    expect(calls[0]?.cmd).toEqual(["python3", "-I", PUBLIC_API_SCRIPT]);
    expect(calls[0]?.opts).toMatchObject({ cwd: dir, timeoutMs: PUBLIC_API_TIMEOUT_MS });
    expect(JSON.parse(calls[0]?.opts.input ?? "")).toEqual({ job: "compare", files: [{ path: FILE, before: "a", after: null }] });
  });

  it.each([
    ["a failed run", { code: 1, stderr: "boom" }],
    ["a timeout", { code: null, timedOut: true }],
    ["output that isn't JSON", { stdout: "oops" }],
    ["output of another shape", { stdout: '{"changes": [1]}' }],
  ])("fails closed on %s", async (_name, res) => {
    const problems = await publicApiProblems(deps(answer(res)), [FILE], async () => "", async () => "");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^could not check the public API: /);
  });

  it("retries a failed run once", async () => {
    let runs = 0;
    const runner = async (): Promise<RunResult> => (runs++ === 0 ? answer({ code: null, timedOut: true })() : answer({ stdout: '{"changes": []}' })());
    expect(await publicApiProblems(deps(runner), [FILE], async () => "", async () => "")).toEqual([]);
    expect(runs).toBe(2);
    const down = async (): Promise<RunResult> => (runs++, answer({ code: 1, stderr: "boom" })());
    expect(await publicApiProblems(deps(down), [FILE], async () => "", async () => "")).toHaveLength(1);
    expect(runs).toBe(4);
  });

  it("probes with the real script, and names a missing interpreter", async () => {
    expect(await probePublicApi(deps())).toBeNull();
    const missing = { ...deps(), config: { ...deps().config, pythonCmd: [join(dir, "no-python")] } };
    expect(await probePublicApi(missing)).toMatch(/^could not check the public API: .*ENOENT/);
  });

  it("fails closed when a source can't be read", async () => {
    const broken = async (): Promise<never> => {
      throw new Error("bad ref");
    };
    expect(await publicApiProblems(deps(), [FILE], broken, async () => "")).toEqual(["could not check the public API: bad ref"]);
  });
});

describe("signatureOwners", () => {
  const SOURCE = [
    "class A:", // 1
    "    @deco", // 2
    "    def update(", // 3
    "        self,", // 4
    "        E=(),", // 5
    "    ):", // 6
    "        Local = 1", // 7
    "        def inner(X):", // 8
    "            pass", // 9
    "    def _update(self, E):", // 10
    "        pass", // 11
    "",
  ].join("\n");

  it("names the public function whose signature holds the line", async () => {
    const owners = await signatureOwners(deps(), SOURCE, [1, 3, 5, 7, 8, 10]);
    expect([...owners]).toEqual([
      [3, "A.update"],
      [5, "A.update"],
    ]);
  });

  it("throws when the source can't be parsed", async () => {
    await expect(signatureOwners(deps(), "def (", [1])).rejects.toThrow(/SyntaxError/);
  });
});
