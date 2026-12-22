import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tirionSummaryPath } from "../../src/agents/builder.js";
import {
  allowTestFile,
  bucketOf,
  coverageFailed,
  formatPrIssue,
  Gatekeeper,
  gateReasons,
  isDecided,
  passVerifier,
  POLL_MS,
  prBody,
  ruleProblems,
  testFileFor,
  type GatekeeperOptions,
} from "../../src/agents/gatekeeper.js";
import { parseConfig, type CrewConfig } from "../../src/lib/config.js";
import type { RunResult } from "../../src/lib/exec.js";
import { GitHub, type PrCheck } from "../../src/lib/github.js";
import { RunLog } from "../../src/lib/log.js";
import type { GateCondition, GateStatus, SonarIssue } from "../../src/lib/sonar.js";
import { CrewStateStore, ItemStore } from "../../src/lib/state.js";
import type { ItemState, LogEvent, WorkItem } from "../../src/lib/types.js";
import { FakeWorld } from "../fixtures/fake-exec.js";

const baseConfig = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "config", "crew.config.json"), "utf8")) as Record<
  string,
  unknown
>;

const FILE = "boltons/strutils.py";
const BRANCH = "nightcrew/NC-014";
const PR_URL = "https://github.com/ishan5608/boltons-nightcrew/pull/31";

const pass = (name: string): PrCheck => ({ name, state: "SUCCESS", bucket: "pass" });
const fail = (name: string): PrCheck => ({ name, state: "FAILURE", bucket: "fail" });
const pending = (name: string): PrCheck => ({ name, state: "IN_PROGRESS", bucket: "pending" });
const REQUIRED_OK = [pass("tests"), pass("SonarCloud Code Analysis")];

/** A small GitHub: PRs plus scripted `gh pr checks` answers (the last one repeats; null = none reported yet). */
class FakeGh {
  prs: { number: number; state: string; url: string }[] = [];
  required: (PrCheck[] | null)[] = [REQUIRED_OK];
  all: PrCheck[] | null = null;
  mergeError: string | undefined;
  creates = 0;
  merges = 0;
  closes: { n: string; comment: string }[] = [];

  answer = (cmd: string[]): Partial<RunResult> | undefined => {
    if (cmd[0] !== "gh") return undefined;
    const verb = cmd[2];
    if (verb === "list") return { stdout: JSON.stringify(this.prs) };
    if (verb === "create") return this.create();
    if (verb === "checks") return this.checks(cmd.includes("--required"));
    if (verb === "merge") return this.merge();
    if (verb === "close") return this.close(cmd);
    if (verb === "view") return this.view();
    return { code: 1, stderr: "fake gh: unknown" };
  };

  /** `gh pr view --json mergeCommit,mergedAt`; `viewError` makes it fail. */
  viewError: string | undefined;
  private view(): Partial<RunResult> {
    if (this.viewError) return { code: 1, stderr: this.viewError };
    const merged = this.prs.some((p) => p.state === "MERGED");
    const info = merged ? { mergeCommit: { oid: "merge-sha-31" }, mergedAt: "2026-12-20T20:15:00Z" } : { mergeCommit: null, mergedAt: null };
    return { stdout: JSON.stringify(info) };
  }

  private create(): Partial<RunResult> {
    this.creates++;
    this.prs = [{ number: 31, state: "OPEN", url: PR_URL }];
    return { stdout: `${PR_URL}\n` };
  }

  private checks(required: boolean): Partial<RunResult> {
    const list = required ? (this.required.length > 1 ? this.required.shift() : this.required[0]) : (this.all ?? this.required[0]);
    if (list === null || list === undefined) return { code: 1, stderr: "no required checks reported on the 'x' branch" };
    return { code: list.some((c) => c.bucket !== "pass") ? 8 : 0, stdout: JSON.stringify(list) };
  }

  private merge(): Partial<RunResult> {
    if (this.mergeError) return { code: 1, stderr: this.mergeError };
    this.merges++;
    this.prs = this.prs.map((p) => ({ ...p, state: "MERGED" }));
    return { stdout: "" };
  }

  private close(cmd: string[]): Partial<RunResult> {
    this.closes.push({ n: cmd[3] ?? "", comment: cmd[cmd.indexOf("--comment") + 1] ?? "" });
    this.prs = this.prs.map((p) => ({ ...p, state: "CLOSED" }));
    return { stdout: "" };
  }
}

class FakeSonar {
  gates: GateStatus[] = ["OK"];
  issues: SonarIssue[] = [];
  gateCalls: unknown[] = [];
  qualityGate = async (opts: { projectKey: string; pullRequest?: string | number }): Promise<GateStatus> => {
    this.gateCalls.push(opts);
    const g = this.gates.length > 1 ? this.gates.shift() : this.gates[0];
    if (g === undefined) throw new Error("sonar down");
    return g;
  };
  issueCalls: unknown[] = [];
  searchIssues = async (opts: unknown): Promise<SonarIssue[]> => {
    this.issueCalls.push(opts);
    return this.issues;
  };
  conditions: GateCondition[] | Error = [];
  failedConditions = async (): Promise<GateCondition[]> => {
    if (this.conditions instanceof Error) throw this.conditions;
    return this.conditions;
  };
}

const NEW_COVERAGE: GateCondition = { metricKey: "new_coverage", comparator: "LT", threshold: "80", actual: "18.2" };

let dir: string;
let targetDir: string;
let stateDir: string;
let world: FakeWorld;
let gh: FakeGh;
let sonar: FakeSonar;
let items: ItemStore;
let crew: CrewStateStore;
let runLog: RunLog;
let clock: number;
let sleeps: number[];

function config(patch: Record<string, unknown> = {}): CrewConfig {
  return parseConfig({ ...baseConfig, targetDir, pythonCmd: ["python"], testCmd: ["pytest", "-q"], minMinutesPerItem: 0, ...patch });
}

function item(state: ItemState, extra: Partial<WorkItem> = {}): WorkItem {
  return {
    id: "NC-014",
    kind: "smell",
    title: "Remove redundant jump",
    sonarKeys: ["AX1"],
    rule: "python:S3626",
    message: "Remove this redundant jump.",
    file: FILE,
    priority: 60,
    state,
    attempts: 0,
    branch: BRANCH,
    tirionSessionIds: [],
    costUsd: 0,
    omegaRunIds: [],
    createdAt: "2026-12-21T01:00:00+05:30",
    updatedAt: "2026-12-21T01:00:00+05:30",
    history: [],
    ...extra,
  };
}

function gatekeeper(opts: Partial<GatekeeperOptions> = {}): Gatekeeper {
  return new Gatekeeper({
    config: config(),
    items,
    crew,
    stateDir,
    github: new GitHub(config(), { runner: world.runner }),
    sonar,
    runner: world.runner,
    log: runLog,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => clock,
    verify: passVerifier,
    ...opts,
  });
}

function events(): LogEvent[] {
  if (!existsSync(runLog.jsonlPath)) return [];
  return readFileSync(runLog.jsonlPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as LogEvent);
}

function eventNames(): string[] {
  return events().map((e) => e.event);
}

const ghCommands = (verb: string): string[] => world.commands.filter((c) => c.startsWith(`gh pr ${verb}`));

/** Step until the item leaves the Gatekeeper's states (or stops moving). */
async function drive(g: Gatekeeper): Promise<WorkItem> {
  let current = items.get("NC-014") as WorkItem;
  for (let i = 0; i < 10 && Gatekeeper.handles(current.state); i++) {
    const before = current.state;
    current = await g.step("NC-014");
    if (current.state === before) break;
  }
  return current;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nc-gate-"));
  targetDir = join(dir, "target");
  stateDir = join(dir, "state");
  mkdirSync(targetDir, { recursive: true });
  world = new FakeWorld(targetDir);
  gh = new FakeGh();
  world.overrides.push(gh.answer);
  world.local.set(BRANCH, 1);
  world.numstat = `1\t1\t${FILE}\n`;
  sonar = new FakeSonar();
  items = new ItemStore(join(stateDir, "items.json"), "Asia/Kolkata");
  crew = new CrewStateStore(join(stateDir, "crew.json"));
  crew.save({ runId: "r", startedAt: "2026-12-21T01:00:00+05:30", restarts: 0, budgetSpentUsd: 0, consecutiveFailures: 3, nextItemNumber: 15 });
  runLog = new RunLog(join(dir, "runs", "r"), "r", "Asia/Kolkata");
  clock = 0;
  sleeps = [];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("happy path", () => {
  it("pushes, opens the PR, waits for the gate and merges once", async () => {
    items.upsert(item("TESTED"));
    mkdirSync(join(stateDir, "briefs"), { recursive: true });
    writeFileSync(join(stateDir, "briefs", "NC-014.md"), `Item: NC-014\nAllowed files: ${FILE}\n`);
    writeFileSync(tirionSummaryPath(stateDir, "NC-014"), "Removed the redundant jump.\n");
    gh.required = [null, [pending("tests"), pass("SonarCloud Code Analysis")], REQUIRED_OK];
    sonar.gates = ["NONE", "OK"];

    const out = await drive(gatekeeper());

    expect(out.state).toBe("MERGED");
    expect(out.prNumber).toBe(31);
    expect(out.prUrl).toBe(PR_URL);
    expect(out.mergeSha).toBe("merge-sha-31");
    expect(out.mergedAt).toBe("2026-12-21T01:45:00+05:30");
    expect(ghCommands("view")).toEqual([`gh pr view 31 --json mergeCommit,mergedAt --repo ${String(baseConfig.targetRepo)}`]);
    expect(gh.merges).toBe(1);
    expect(ghCommands("merge")).toEqual([`gh pr merge 31 --squash --delete-branch --repo ${String(baseConfig.targetRepo)}`]);
    expect(world.commands).toContain(`git push -u origin ${BRANCH}`);
    const create = ghCommands("create")[0] ?? "";
    expect(create).toContain("--title NC-014: Remove redundant jump");
    const body = readFileSync(join(stateDir, "briefs", "NC-014.pr.md"), "utf8");
    expect(body).toContain("Item: NC-014");
    expect(body).toContain("Removed the redundant jump.");
    expect(body.trimEnd().endsWith("Opened by Night Crew")).toBe(true);
    expect(ghCommands("checks").some((c) => c.includes("--required"))).toBe(true);
    expect(sonar.gateCalls[0]).toEqual({ projectKey: "ishan5608_boltons-nightcrew", pullRequest: 31 });
    expect(sleeps.every((ms) => ms === POLL_MS)).toBe(true);
    expect(sleeps.length).toBe(3);
    expect(crew.load()?.consecutiveFailures).toBe(0);
    const merged = events().find((e) => e.event === "merged");
    expect(merged?.data).toEqual({ url: PR_URL });
    expect(eventNames()).toEqual(expect.arrayContaining(["pushed", "pr_opened", "verifier_ok", "gate_pass", "merged"]));
  });

  it("skips the push when the remote head already matches", async () => {
    items.upsert(item("TESTED"));
    world.remote.set(BRANCH, 1);
    const out = await gatekeeper().step("NC-014");
    expect(out.state).toBe("PR_OPEN");
    expect(world.commands).not.toContain(`git push -u origin ${BRANCH}`);
  });

  it("uses the remote branch when the local one is gone, and fails when both are", async () => {
    items.upsert(item("TESTED"));
    world.local.delete(BRANCH);
    world.remote.set(BRANCH, 1);
    expect((await gatekeeper().step("NC-014")).state).toBe("PR_OPEN");
    items.upsert(item("TESTED", { id: "NC-015", branch: "nightcrew/NC-015" }));
    await expect(gatekeeper().step("NC-015")).rejects.toThrow(/neither locally nor on origin/);
  });

  it("moves to PR_OPEN with an existing open PR, pushing new commits to it", async () => {
    items.upsert(item("TESTED"));
    gh.prs = [{ number: 31, state: "OPEN", url: PR_URL }];
    const out = await gatekeeper().step("NC-014");
    expect(out.state).toBe("PR_OPEN");
    expect(out.prNumber).toBe(31);
    expect(gh.creates).toBe(0);
    expect(world.commands).toContain(`git push -u origin ${BRANCH}`);
  });

  it("names the branch from the prefix when the item has none", async () => {
    items.upsert(item("TESTED", { branch: undefined }));
    const out = await gatekeeper().step("NC-014");
    expect(out.branch).toBe(BRANCH);
  });

  it("leaves other states alone", async () => {
    items.upsert(item("FIXED"));
    expect((await gatekeeper().step("NC-014")).state).toBe("FIXED");
    await expect(gatekeeper().step("NC-999")).rejects.toThrow("unknown item");
  });
});

describe("reality checks", () => {
  it("a PR already merged at start moves the item to MERGED without merging", async () => {
    items.upsert(item("TESTED"));
    gh.prs = [{ number: 31, state: "MERGED", url: PR_URL }];
    const out = await gatekeeper().step("NC-014");
    expect(out.state).toBe("MERGED");
    expect(out.prNumber).toBe(31);
    expect(gh.merges).toBe(0);
    expect(gh.creates).toBe(0);
    expect(world.commands).not.toContain(`git push -u origin ${BRANCH}`);
    expect(crew.load()?.consecutiveFailures).toBe(0);
    expect(out.mergeSha).toBe("merge-sha-31");
  });

  it("still moves to MERGED when the merge commit can't be read, with a warning", async () => {
    items.upsert(item("GATE_PASSED", { prNumber: 31 }));
    gh.prs = [{ number: 31, state: "MERGED", url: PR_URL }];
    gh.viewError = "HTTP 404";
    const out = await gatekeeper().step("NC-014");
    expect(out.state).toBe("MERGED");
    expect(out.mergeSha).toBeUndefined();
    expect(out.mergedAt).toBeUndefined();
    expect(events().find((e) => e.event === "merge_info_failed")).toMatchObject({ data: { level: "warn" } });
  });

  it("a merged PR at PR_OPEN or GATE_PASSED is MERGED without merging", async () => {
    gh.prs = [{ number: 31, state: "MERGED", url: PR_URL }];
    items.upsert(item("PR_OPEN", { prNumber: 31 }));
    expect((await gatekeeper().step("NC-014")).state).toBe("MERGED");
    items.upsert(item("GATE_PASSED", { id: "NC-015", prNumber: 31 }));
    expect((await gatekeeper().step("NC-015")).state).toBe("MERGED");
    expect(gh.merges).toBe(0);
  });

  it("a PR closed outside the crew skips the item", async () => {
    items.upsert(item("PR_OPEN", { prNumber: 31 }));
    gh.prs = [{ number: 31, state: "CLOSED", url: PR_URL }];
    const out = await gatekeeper().step("NC-014");
    expect(out.state).toBe("SKIPPED");
    expect(out.skipReason).toMatch(/closed without merging/);
  });

  it("a missing PR at PR_OPEN or GATE_PASSED is a gate failure", async () => {
    items.upsert(item("PR_OPEN"));
    expect((await gatekeeper().step("NC-014")).lastFailure).toMatch(/no PR found/);
    items.upsert(item("GATE_PASSED", { id: "NC-015", branch: "nightcrew/NC-015" }));
    expect((await gatekeeper().step("NC-015")).state).toBe("REWORK");
  });
});

describe("gate failures", () => {
  it("fails once → REWORK; fails again → PR closed, branch deleted, SKIPPED", async () => {
    items.upsert(item("TESTED"));
    gh.required = [[fail("tests"), pass("SonarCloud Code Analysis")]];
    sonar.issues = Array.from({ length: 12 }, (_, i) => ({
      key: `k${i}`,
      rule: "python:S1481",
      message: `Remove unused variable ${i}.`,
      component: `proj:${FILE}`,
      textRange: { startLine: i + 1, endLine: i + 1 },
    }));
    const first = await drive(gatekeeper());
    expect(first.state).toBe("REWORK");
    expect(first.attempts).toBe(1);
    expect(first.reworkBaseSha).toBe(`sha-${BRANCH}-1`);
    expect(first.lastFailure).toContain("failed checks: tests");
    expect(first.lastFailure).toContain(`python:S1481 at ${FILE}:1: Remove unused variable 0.`);
    expect(first.lastFailure).toContain("variable 9.");
    expect(first.lastFailure).not.toContain("variable 10.");
    expect(gh.closes).toHaveLength(0);

    // The Builder reworks the branch.
    items.transition("NC-014", "FIXED");
    items.transition("NC-014", "TESTED");
    world.local.set(BRANCH, 2);
    const second = await drive(gatekeeper());
    expect(second.state).toBe("SKIPPED");
    expect(second.attempts).toBe(2);
    expect(second.skipReason).toContain("failed checks: tests");
    expect(gh.closes).toHaveLength(1);
    expect(gh.closes[0]?.n).toBe("31");
    expect(gh.closes[0]?.comment).toMatch(/giving up on NC-014 after 2 attempt/);
    expect(world.commands).toContain(`git branch -D ${BRANCH}`);
    expect(gh.merges).toBe(0);
    expect(eventNames().filter((e) => e === "gate_fail")).toHaveLength(2);
  });

  it("a gate timeout is a gate failure", async () => {
    items.upsert(item("PR_OPEN", { prNumber: 31 }));
    gh.prs = [{ number: 31, state: "OPEN", url: PR_URL }];
    gh.required = [[pending("tests"), pass("SonarCloud Code Analysis")]];
    const out = await gatekeeper().step("NC-014");
    expect(out.state).toBe("REWORK");
    expect(out.lastFailure).toContain("timed out waiting for checks");
    expect(clock).toBeGreaterThanOrEqual(20 * 60_000);
    expect(eventNames().filter((e) => e === "gate_wait").length).toBe(3);
    expect(gh.merges).toBe(0);
  });

  it("times out when the SonarQube gate never reports", async () => {
    items.upsert(item("PR_OPEN", { prNumber: 31 }));
    gh.prs = [{ number: 31, state: "OPEN", url: PR_URL }];
    sonar.gates = [];
    const out = await gatekeeper({ config: config({ gateWaitMinutes: 1 }) }).step("NC-014");
    expect(out.lastFailure).toContain("timed out waiting for checks");
  });

  it("a failed SonarQube gate is a gate failure", async () => {
    items.upsert(item("PR_OPEN", { prNumber: 31, attempts: 1 }));
    gh.prs = [{ number: 31, state: "OPEN", url: PR_URL }];
    sonar.gates = ["ERROR"];
    const out = await gatekeeper().step("NC-014");
    expect(out.state).toBe("SKIPPED");
    expect(out.skipReason).toContain("SonarQube quality gate failed");
  });

  it("a new_coverage failure names the condition and the new issues, and lets the rework add tests", async () => {
    const file = "boltons/ecoutils.py";
    items.upsert(item("PR_OPEN", { prNumber: 29, file }));
    gh.prs = [{ number: 29, state: "OPEN", url: PR_URL }];
    sonar.gates = ["ERROR"];
    sonar.conditions = [NEW_COVERAGE];
    sonar.issues = [{ key: "k", rule: "python:S1192", message: "Define a constant.", component: `proj:${file}`, line: 40 }];
    mkdirSync(join(stateDir, "briefs"), { recursive: true });
    const briefPath = join(stateDir, "briefs", "NC-014.md");
    writeFileSync(briefPath, `Item: NC-014\nFile: ${file}\nAllowed files: ${file}\nDone when: x\n`);

    const out = await gatekeeper().step("NC-014");

    expect(out.state).toBe("REWORK");
    expect(out.lastFailure).toContain("SonarQube quality gate failed on the PR: new_coverage 18.2 < 80");
    expect(out.lastFailure).toContain(`python:S1192 at ${file}:40: Define a constant.`);
    expect(sonar.issueCalls[0]).toEqual({ projectKey: "ishan5608_boltons-nightcrew", pullRequest: 29, inNewCodePeriod: true });
    const brief = readFileSync(briefPath, "utf8");
    expect(brief).toContain(`Allowed files: ${file}, tests/test_ecoutils.py`);
    expect(brief).toContain("You may add tests for the new helpers to tests/test_ecoutils.py");
    expect(brief).toContain("never edit or delete existing tests");
    expect(eventNames()).toContain("rework_tests_allowed");
  });

  it("logs a warn event with the item id when the gate conditions or PR issues can't be read, and goes on", async () => {
    items.upsert(item("PR_OPEN", { prNumber: 29 }));
    gh.prs = [{ number: 29, state: "OPEN", url: PR_URL }];
    sonar.gates = ["ERROR"];
    sonar.conditions = new Error("conditions HTTP 503");
    sonar.searchIssues = async () => Promise.reject(new Error("issues HTTP 503"));

    const out = await gatekeeper().step("NC-014");

    expect(out.state).toBe("REWORK");
    const warns = events().filter((e) => e.event === "warn");
    expect(warns.map((e) => [e.item, e.msg])).toEqual([
      ["NC-014", "Could not read PR #29's failed gate conditions: conditions HTTP 503"],
      ["NC-014", "Could not read PR #29's SonarQube issues: issues HTTP 503"],
    ]);
    expect(warns[0]?.data).toEqual({ level: "warn", error: "conditions HTTP 503" });
  });

  it("writes the rework brief atomically, leaving no temp file", async () => {
    items.upsert(item("PR_OPEN", { prNumber: 29 }));
    gh.prs = [{ number: 29, state: "OPEN", url: PR_URL }];
    sonar.gates = ["ERROR"];
    sonar.conditions = [NEW_COVERAGE];
    await gatekeeper().step("NC-014");
    const briefs = join(stateDir, "briefs");
    expect(readdirSync(briefs).filter((f) => f.startsWith("NC-014.md"))).toEqual(["NC-014.md"]);
    expect(readFileSync(join(briefs, "NC-014.md"), "utf8")).toContain("tests/test_strutils.py");
  });

  it("writes a template brief that allows tests when a coverage failure finds none", async () => {
    items.upsert(item("PR_OPEN", { prNumber: 31 }));
    gh.prs = [{ number: 31, state: "OPEN", url: PR_URL }];
    sonar.gates = ["ERROR"];
    sonar.conditions = [NEW_COVERAGE];
    await gatekeeper().step("NC-014");
    const brief = readFileSync(join(stateDir, "briefs", "NC-014.md"), "utf8");
    expect(brief).toContain(`Allowed files: ${FILE}, tests/test_strutils.py`);
    expect(brief).toContain(`Keep the diff under ${config().maxChangedLines} changed lines.`);
  });

  it("keeps the brief and the generic reason when the conditions are unknown or not about coverage", async () => {
    items.upsert(item("PR_OPEN", { prNumber: 31 }));
    gh.prs = [{ number: 31, state: "OPEN", url: PR_URL }];
    sonar.gates = ["ERROR"];
    sonar.conditions = new Error("sonar down");
    const out = await gatekeeper().step("NC-014");
    expect(out.lastFailure).toBe("SonarQube quality gate failed on the PR");

    items.upsert(item("PR_OPEN", { id: "NC-015", branch: "nightcrew/NC-015", prNumber: 31 }));
    world.local.set("nightcrew/NC-015", 1);
    sonar.conditions = [{ metricKey: "new_duplicated_lines_density", comparator: "GT", threshold: "3", actual: "5.1" }];
    const dup = await gatekeeper().step("NC-015");
    expect(dup.lastFailure).toContain("new_duplicated_lines_density 5.1 > 3");
    expect(existsSync(join(stateDir, "briefs", "NC-015.md"))).toBe(false);
  });

  it("GitHub refusing the merge is a gate failure", async () => {
    items.upsert(item("GATE_PASSED", { prNumber: 31 }));
    gh.prs = [{ number: 31, state: "OPEN", url: PR_URL }];
    gh.mergeError = "base branch policy prohibits the merge";
    const out = await gatekeeper().step("NC-014");
    expect(out.state).toBe("REWORK");
    expect(out.lastFailure).toMatch(/GitHub refused the merge: .*policy prohibits/);
  });

  it("a merge whose lost response is retried and refused as 'already merged' is MERGED, not a gate failure", async () => {
    items.upsert(item("GATE_PASSED", { prNumber: 31 }));
    gh.prs = [{ number: 31, state: "OPEN", url: PR_URL }];
    let first = true;
    world.overrides.unshift((cmd) => {
      if (cmd[0] !== "gh" || cmd[2] !== "merge") return undefined;
      if (!first) return { code: 1, stderr: "Pull request #31 was already merged" };
      first = false;
      gh.prs = [{ number: 31, state: "MERGED", url: PR_URL }];
      return { code: 1, stderr: "error connecting to api.github.com" };
    });
    const g = gatekeeper({ github: new GitHub(config(), { runner: world.runner, network: { sleep: async () => undefined } }) });
    const out = await g.step("NC-014");
    expect(out.state).toBe("MERGED");
    expect(out.attempts).toBe(0);
    expect(ghCommands("merge")).toHaveLength(2);
    expect(eventNames()).not.toContain("gate_fail");
    expect(gh.closes).toHaveLength(0);
  });

  it("a merge that outlasts the network retries is thrown on for the crew to requeue, not a gate failure", async () => {
    items.upsert(item("GATE_PASSED", { prNumber: 31, attempts: 1 }));
    gh.prs = [{ number: 31, state: "OPEN", url: PR_URL }];
    gh.mergeError = "error connecting to api.github.com";
    const g = gatekeeper({ github: new GitHub(config(), { runner: world.runner, network: { sleep: async () => undefined } }) });
    await expect(g.step("NC-014")).rejects.toThrow(/error connecting/);
    expect(items.get("NC-014")?.state).toBe("GATE_PASSED");
    expect(items.get("NC-014")?.attempts).toBe(1);
    expect(gh.closes).toHaveLength(0);
    expect(eventNames()).not.toContain("gate_fail");
  });

  it("never closes a PR that turns out merged when giving up", async () => {
    items.upsert(item("GATE_PASSED", { prNumber: 31, attempts: 1 }));
    gh.prs = [{ number: 31, state: "OPEN", url: PR_URL }];
    let lists = 0;
    // The merge is refused, but by the time the Gatekeeper would give up the PR shows as merged.
    world.overrides.unshift((cmd) => {
      if (cmd[0] !== "gh" || cmd[2] !== "list") return undefined;
      lists++;
      const state = lists >= 3 ? "MERGED" : "OPEN";
      return { stdout: JSON.stringify([{ number: 31, state, url: PR_URL }]) };
    });
    gh.mergeError = "base branch policy prohibits the merge";
    const out = await gatekeeper().step("NC-014");
    expect(out.state).toBe("MERGED");
    expect(gh.closes).toHaveLength(0);
    expect(eventNames()).toContain("gate_fail");
  });

  it("rule checks on the PR diff run again", async () => {
    items.upsert(item("PR_OPEN", { prNumber: 31 }));
    gh.prs = [{ number: 31, state: "OPEN", url: PR_URL }];
    world.numstat = `1\t1\t${FILE}\n2\t0\tboltons/other.py\n`;
    const out = await gatekeeper().step("NC-014");
    expect(out.state).toBe("REWORK");
    expect(out.lastFailure).toContain("outside allowedFiles");
    expect(world.commands).toContain(`git merge-base origin/main origin/${BRANCH}`);
    expect(eventNames()).toContain("rule_check_fail");
  });

  it("a public parameter rename on the PR goes to REWORK, whatever the verifier says", async () => {
    items.upsert(item("PR_OPEN", { prNumber: 31 }));
    gh.prs = [{ number: 31, state: "OPEN", url: PR_URL }];
    world.realPublicApi = true;
    world.files.set(`sha-merge-base:${FILE}`, "class D:\n    def update(self, E, **F): pass\n");
    world.files.set(`origin/${BRANCH}:${FILE}`, "class D:\n    def update(self, other, **F): pass\n");
    const out = await gatekeeper().step("NC-014");
    expect(out.state).toBe("REWORK");
    expect(out.lastFailure).toContain(`public API changed: ${FILE} D.update(E → other)`);
    expect(eventNames()).toContain("rule_check_fail");
  });

  it("fails closed when the public API script fails", async () => {
    items.upsert(item("PR_OPEN", { prNumber: 31 }));
    gh.prs = [{ number: 31, state: "OPEN", url: PR_URL }];
    world.overrides.push((cmd) => (cmd.includes("-I") ? { code: 1, stderr: "boom" } : undefined));
    const out = await gatekeeper().step("NC-014");
    expect(out.state).toBe("REWORK");
    expect(out.lastFailure).toContain("could not check the public API: ");
    expect(out.lastFailure).toContain("boom");
  });

  it("the verifier can reject", async () => {
    items.upsert(item("PR_OPEN", { prNumber: 31 }));
    gh.prs = [{ number: 31, state: "OPEN", url: PR_URL }];
    world.diffU0 = "+x = 1\n";
    const diffs: string[] = [];
    const out = await gatekeeper({
      verify: async (_i, diff) => {
        diffs.push(diff);
        return { ok: false, reasons: ["changes behaviour"] };
      },
    }).step("NC-014");
    expect(diffs).toEqual(["+x = 1\n"]);
    expect(out.lastFailure).toContain("changes behaviour");
    expect(eventNames()).toContain("verifier_reject");
    const silent = await gatekeeper({ verify: async () => ({ ok: false, reasons: [] }) }).step("NC-014");
    expect(silent.state).toBe("REWORK");
  });

  describe("rejects the last attempt", () => {
    const NOTES = `The brief's way\nchanges behaviour. ${"n".repeat(300)}TAIL`;
    const reject = async () => ({ ok: false, reasons: ["didn't follow the brief", "second"] });
    const never = async (): Promise<never> => {
      throw new Error("the Verifier must not be asked again");
    };

    beforeEach(() => {
      items.upsert(item("PR_OPEN", { prNumber: 31, attempts: 1 }));
      gh.prs = [{ number: 31, state: "OPEN", url: PR_URL }];
      mkdirSync(join(stateDir, "briefs"), { recursive: true });
      writeFileSync(tirionSummaryPath(stateDir, "NC-014"), NOTES);
    });

    it("closes the PR with both sides and leaves the item to a person", async () => {
      const out = await gatekeeper({ verify: reject }).step("NC-014");
      expect(out).toMatchObject({ state: "NEEDS_PERSON", attempts: 2, lastFailure: "didn't follow the brief; second" });
      expect(out.skipReason).toBeUndefined();
      expect(out.needsPersonReason).toContain("Verifier: didn't follow the brief; second");
      expect(out.needsPersonReason).toContain("Tirion: The brief's way changes behaviour. nnn");
      expect(out.needsPersonReason).not.toContain("TAIL");
      expect(gh.closes).toHaveLength(1);
      expect(gh.closes[0]?.comment).toContain(out.needsPersonReason);
      expect(gh.closes[0]?.comment).toContain("after 2 attempt(s)");
      expect(world.commands).toContain(`git branch -D ${BRANCH}`);
      expect(eventNames()).toEqual(["verifier_reject", "gate_fail", "needs_person"]);
      expect(events().map((e) => e.attempt)).toEqual([2, 2, 2]);
      expect(crew.load()?.consecutiveFailures).toBe(3);
    });

    it("fits both sides in the comment when the Verifier is wordy, and works without notes", async () => {
      const out = await gatekeeper({ verify: async () => ({ ok: false, reasons: ["w".repeat(3000)] }) }).step("NC-014");
      expect(gh.closes[0]?.comment).toContain(out.needsPersonReason);
      rmSync(tirionSummaryPath(stateDir, "NC-014"));
      gh.prs = [{ number: 31, state: "OPEN", url: PR_URL }];
      items.upsert(item("PR_OPEN", { prNumber: 31, attempts: 1 }));
      const silent = await gatekeeper({ verify: async () => ({ ok: false, reasons: [] }) }).step("NC-014");
      expect(silent.needsPersonReason).toContain("Verifier: verifier rejected the change Tirion: (no notes)");
    });

    it("a kill before the PR is closed: the next step closes it once, without asking the Verifier again", async () => {
      let killed = true;
      world.overrides.unshift((cmd) => {
        if (!killed || cmd[2] !== "close") return undefined;
        killed = false;
        throw new Error("killed");
      });
      await expect(gatekeeper({ verify: reject }).step("NC-014")).rejects.toThrow("killed");
      expect(items.get("NC-014")?.state).toBe("PR_OPEN");
      const out = await gatekeeper({ verify: never }).step("NC-014");
      expect(out).toMatchObject({ state: "NEEDS_PERSON", attempts: 2 });
      expect(gh.closes).toHaveLength(1);
      expect(eventNames().filter((e) => e === "gate_fail")).toHaveLength(1);
    });

    it("a kill after the PR is closed: NEEDS_PERSON without a second comment", async () => {
      let killed = true;
      world.overrides.unshift((cmd) => {
        if (!killed || gh.closes.length === 0 || cmd[0] !== "git") return undefined;
        killed = false;
        throw new Error("killed");
      });
      await expect(gatekeeper({ verify: reject }).step("NC-014")).rejects.toThrow("killed");
      expect(items.get("NC-014")?.state).toBe("PR_OPEN");
      const out = await gatekeeper({ verify: never }).step("NC-014");
      expect(out).toMatchObject({ state: "NEEDS_PERSON", attempts: 2 });
      expect(gh.closes).toHaveLength(1);
    });

    it("a PR someone merged in the meantime is MERGED", async () => {
      const mergedMeanwhile = async () => {
        gh.prs = [{ number: 31, state: "MERGED", url: PR_URL }];
        return reject();
      };
      expect((await gatekeeper({ verify: mergedMeanwhile }).step("NC-014")).state).toBe("MERGED");
      expect(gh.closes).toHaveLength(0);
      expect(events().map((e) => [e.event, e.attempt])).toEqual([
        ["verifier_reject", 2],
        ["gate_fail", 2],
        ["reconciled", 2],
      ]);
    });

    it("a requeued copy that still carries the old decision gets its new PR checked", async () => {
      const requeued = item("PR_OPEN", { prNumber: 31, attempts: 0, personDecides: true, needsPersonReason: "old" });
      items.upsert(requeued);
      expect((await gatekeeper().step("NC-014")).state).toBe("GATE_PASSED");
      items.upsert(requeued);
      expect((await gatekeeper({ verify: reject }).step("NC-014")).state).toBe("REWORK");
      expect(gh.closes).toHaveLength(0);
    });

    it("an old decision never replaces a gate failure cut by a kill", async () => {
      items.upsert(item("PR_OPEN", { prNumber: 31, attempts: 1, personDecides: true, needsPersonReason: "old" }));
      sonar.gates = ["ERROR"];
      let killed = true;
      world.overrides.unshift((cmd) => {
        if (!killed || cmd[2] !== "close") return undefined;
        killed = false;
        throw new Error("killed");
      });
      await expect(gatekeeper().step("NC-014")).rejects.toThrow("killed");
      expect((await gatekeeper().step("NC-014")).state).toBe("SKIPPED");
    });

    it("a failed gate or rule check on the last attempt is still SKIPPED", async () => {
      world.numstat = `1\t1\t${FILE}\n2\t0\tboltons/other.py\n`;
      const out = await gatekeeper({ verify: reject }).step("NC-014");
      expect(out.state).toBe("SKIPPED");
      expect(out.needsPersonReason).toBeUndefined();
      expect(gh.closes[0]?.comment).toContain("giving up on NC-014");
    });
  });

  it("a verifier ok can't override a failed rule check", async () => {
    items.upsert(item("PR_OPEN", { prNumber: 31 }));
    gh.prs = [{ number: 31, state: "OPEN", url: PR_URL }];
    world.numstat = `1\t1\t${FILE}\n2\t0\tboltons/other.py\n`;
    let asked = 0;
    const out = await gatekeeper({ verify: async () => (asked++, { ok: true, reasons: [] }) }).step("NC-014");
    expect(out.state).toBe("REWORK");
    expect(asked).toBe(0);
    expect(eventNames()).not.toContain("verifier_ok");
  });

  it("uses the Omega verifier by default and logs its rejection", async () => {
    items.upsert(item("PR_OPEN", { prNumber: 31 }));
    gh.prs = [{ number: 31, state: "OPEN", url: PR_URL }];
    const model = (id: string) => scriptedModel({ id, turns: ['{"ok": false, "reasons": ["touches unrelated code"]}'] });
    const out = await gatekeeper({ verify: undefined, providerFromModel: model }).step("NC-014");
    expect(out.state).toBe("REWORK");
    expect(out.lastFailure).toContain("touches unrelated code");
    expect(out.modelCalls).toBe(1);
    expect(eventNames()).toContain("verifier_reject");
  });

  it("logs verifier_skipped and lets the deterministic checks pass when no model answers", async () => {
    items.upsert(item("PR_OPEN", { prNumber: 31 }));
    gh.prs = [{ number: 31, state: "OPEN", url: PR_URL }];
    const out = await gatekeeper({ verify: async () => ({ ok: true, reasons: [], skipped: true, detail: "429" }) }).step("NC-014");
    expect(out.state).toBe("GATE_PASSED");
    expect(eventNames()).toContain("verifier_skipped");
    expect(eventNames()).not.toContain("verifier_ok");
  });
});

describe("non-required checks", () => {
  it("a failed non-required check is a gate_warning and doesn't block the merge", async () => {
    items.upsert(item("PR_OPEN", { prNumber: 31 }));
    gh.prs = [{ number: 31, state: "OPEN", url: PR_URL }];
    gh.all = [...REQUIRED_OK, fail("tests (3.7)"), pass("tests (3.12)")];
    const out = await drive(gatekeeper());
    expect(out.state).toBe("MERGED");
    expect(gh.merges).toBe(1);
    const warning = events().find((e) => e.event === "gate_warning");
    expect(warning?.data).toEqual({ checks: ["tests (3.7)"] });
    expect(out.history.some((h) => h.note === "gate_warning: tests (3.7)" && h.from === h.to)).toBe(true);
  });

  it("ignores a failure to read all checks", async () => {
    items.upsert(item("PR_OPEN", { prNumber: 31 }));
    gh.prs = [{ number: 31, state: "OPEN", url: PR_URL }];
    world.overrides.unshift((cmd) => (cmd[2] === "checks" && !cmd.includes("--required") ? { code: 1, stderr: "boom" } : undefined));
    expect((await gatekeeper().step("NC-014")).state).toBe("GATE_PASSED");
  });
});

describe("dry run", () => {
  it("never pushes, creates or merges, and leaves the item where it is", async () => {
    items.upsert(item("TESTED"));
    const g = gatekeeper({ dryRun: true });
    expect((await g.step("NC-014")).state).toBe("TESTED");
    items.upsert(item("GATE_PASSED", { id: "NC-015", prNumber: 31 }));
    gh.prs = [{ number: 31, state: "OPEN", url: PR_URL }];
    expect((await g.step("NC-015")).state).toBe("GATE_PASSED");
    expect(world.commands.filter((c) => c.startsWith("git push") || c.startsWith("gh "))).toEqual([]);
    expect(eventNames()).toEqual(["dry_run", "dry_run"]);
  });
});

describe("closeIfSkipped", () => {
  it("closes the open PR of a skipped item once, and does nothing otherwise", async () => {
    items.upsert(item("SKIPPED", { prNumber: 31, skipReason: "rework failed" }));
    gh.prs = [{ number: 31, state: "OPEN", url: PR_URL }];
    const g = gatekeeper();
    await g.closeIfSkipped("NC-014");
    await g.closeIfSkipped("NC-014");
    expect(gh.closes).toEqual([{ n: "31", comment: "Night Crew skipped NC-014: rework failed" }]);
    items.upsert(item("MERGED", { id: "NC-015", prNumber: 32 }));
    await g.closeIfSkipped("NC-015");
    expect(gh.closes).toHaveLength(1);
  });
});

describe("helpers", () => {
  it("buckets checks by gh's bucket or by state", () => {
    expect(bucketOf({ name: "a", state: "x", bucket: "cancel" })).toBe("fail");
    expect(bucketOf({ name: "a", state: "x", bucket: "skipping" })).toBe("skipping");
    expect(bucketOf({ name: "a", state: "TIMED_OUT" })).toBe("fail");
    expect(bucketOf({ name: "a", state: "SUCCESS" })).toBe("pass");
    expect(bucketOf({ name: "a", state: "QUEUED" })).toBe("pending");
  });

  it("decides only when every required check finished and the gate is known", () => {
    expect(isDecided({ checks: null, gate: "OK" })).toBe(false);
    expect(isDecided({ checks: [], gate: "OK" })).toBe(false);
    expect(isDecided({ checks: [pass("a")], gate: "NONE" })).toBe(false);
    expect(isDecided({ checks: [fail("a")], gate: "NONE" })).toBe(true);
    expect(gateReasons({ checks: REQUIRED_OK, gate: "OK" }, false)).toEqual([]);
  });

  it("finds rule problems in a PR diff", () => {
    const problems = ruleProblems({
      stat: { files: ["a.py", "tests/test_a.py"], added: 200, deleted: 0, changedLines: 200 },
      deleted: ["tests/test_a.py"],
      diff: "-    def test_one(self):\n",
      allowed: ["a.py"],
      maxChangedLines: 150,
      testDir: "tests",
    });
    expect(problems).toHaveLength(4);
    expect(problems[3]).toBe("removed test functions: def test_one(self):");
  });

  it("doesn't count lines under testDir against maxChangedLines, except for coverage items", () => {
    const input = {
      stat: { files: ["a.py", "tests/test_a.py"], added: 200, deleted: 0, changedLines: 200, fileLines: { "a.py": 120, "tests/test_a.py": 80 } },
      deleted: [],
      diff: "",
      allowed: ["a.py", "tests/**"],
      maxChangedLines: 150,
      testDir: "tests",
    };
    expect(ruleProblems(input)).toEqual([]);
    expect(ruleProblems({ ...input, kind: "coverage" })).toEqual(["changed 200 lines, more than maxChangedLines 150"]);
  });

  it("caps a non-coverage item's lines under testDir at maxChangedLines as a separate problem", () => {
    const input = {
      stat: { files: ["a.py", "tests/test_a.py"], added: 170, deleted: 0, changedLines: 170, fileLines: { "a.py": 10, "tests/test_a.py": 160 } },
      deleted: [],
      diff: "",
      allowed: ["a.py", "tests/**"],
      maxChangedLines: 150,
      testDir: "tests",
    };
    expect(ruleProblems(input)).toEqual(["changed 160 lines under tests, more than maxChangedLines 150"]);
    expect(ruleProblems({ ...input, kind: "coverage" })).toEqual(["changed 170 lines, more than maxChangedLines 150"]);
  });

  it("names the gate conditions in the reason", () => {
    const snap = { checks: REQUIRED_OK, gate: "ERROR" as const };
    expect(gateReasons(snap, false, [NEW_COVERAGE])).toEqual(["SonarQube quality gate failed on the PR: new_coverage 18.2 < 80"]);
    expect(gateReasons(snap, false)).toEqual(["SonarQube quality gate failed on the PR"]);
    expect(coverageFailed([NEW_COVERAGE])).toBe(true);
    expect(coverageFailed([{ ...NEW_COVERAGE, metricKey: "new_violations" }])).toBe(false);
  });

  it("adds the module's test file to a brief once", () => {
    expect(testFileFor("boltons/ecoutils.py", "tests/")).toBe("tests/test_ecoutils.py");
    const brief = "Item: NC-022\nFile: boltons/ecoutils.py\nAllowed files: boltons/ecoutils.py\nDone when: x\n";
    const once = allowTestFile(brief, "tests/test_ecoutils.py");
    expect(allowTestFile(once, "tests/test_ecoutils.py")).toBe(once);
    expect(once.split("\n").slice(2, 4)).toEqual([
      "Allowed files: boltons/ecoutils.py, tests/test_ecoutils.py",
      expect.stringContaining("Tests: "),
    ]);
    expect(allowTestFile("Item: x\nFile: y\nDo: z", "tests/test_y.py").split("\n")[2]).toBe("Allowed files: tests/test_y.py");
  });

  it("formats PR issues and bodies", () => {
    expect(formatPrIssue({ key: "k", rule: "r", component: "p:a.py", line: 3 })).toBe("r at a.py:3: (no message)");
    expect(formatPrIssue({ key: "k", rule: "r", component: "p:a.py", message: "m" })).toBe("r at a.py: m");
    expect(prBody("", "")).toContain("(no summary)");
    expect(prBody("b", "x".repeat(2000))).toContain("…");
  });

  it("the default verifier passes", async () => {
    expect(await passVerifier(item("PR_OPEN"), "")).toEqual({ ok: true, reasons: [] });
  });
});
