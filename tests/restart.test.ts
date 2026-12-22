/**
 * Restart drill, the reconciler table (SPEC 6, 7, 13): for every state, fake what git and GitHub report after a kill,
 * restart the crew, and check the resumed step, the cleanup and that a MERGED item is never touched.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { functionModel } from "@future-agi/omega-core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkpointPath,
  crewPaths,
  cutSkipReason,
  killLeftover,
  laterTs,
  lastSeenOf,
  readCheckpoint,
  reconcile,
  reconcileItem,
  runCrew,
  saveTirionRun,
  takeCutRun,
  type CrewDeps,
  type CrewSonar,
  type SavedCheckpoint,
} from "../src/crew.js";
import { parseConfig, type CrewConfig } from "../src/lib/config.js";
import type { RunOptions, RunResult } from "../src/lib/exec.js";
import { Git } from "../src/lib/git.js";
import { GitHub, type PullRequest } from "../src/lib/github.js";
import { RunLog } from "../src/lib/log.js";
import type { SonarIssue } from "../src/lib/sonar.js";
import { CrewStateStore, ItemStore, readJson, writeJsonAtomic } from "../src/lib/state.js";
import type { CrewState, ItemState, LogEvent, WorkItem } from "../src/lib/types.js";
import { FakeWorld, PREFLIGHT_ENV } from "./fixtures/fake-exec.js";

const baseConfig = JSON.parse(readFileSync(join(import.meta.dirname, "..", "config", "crew.config.json"), "utf8")) as Record<string, unknown>;

const FILE = "boltons/strutils.py";
const NOW = new Date("2026-12-20T16:30:00Z"); // 22:00 in Asia/Kolkata
const OLD_RUN = "2026-12-19-2100";
const DEAD_PID = 2 ** 30;
const BR1 = "nightcrew/NC-001";
const BR2 = "nightcrew/NC-002";
const BR3 = "nightcrew/NC-003";

let root: string;
let targetDir: string;
let world: FakeWorld;
let lines: string[];
let killed: number[];
/** branch → PR, a stateful `gh`. */
let prs: Map<string, PullRequest>;
let creates: number;
let merges: number[];

function config(): CrewConfig {
  return parseConfig({ ...baseConfig, targetDir, pythonCmd: ["python"], testCmd: ["pytest", "-q"], tirion: { command: ["tirion"], timeoutSec: 30 }, minQueueToStart: 0, minMinutesPerItem: 0 });
}

function issue(key: string): SonarIssue {
  return { key, rule: "python:S3626", severity: "MINOR", message: "Fix it.", component: `p:${FILE}`, type: "CODE_SMELL", line: 10 };
}

const sonar: CrewSonar = {
  // Every item's finding is still open, so the Scout neither adds nor verifies anything.
  searchIssues: async () => ["NC-001", "NC-002"].map((id) => issue(`key-${id}`)),
  searchHotspots: async () => [],
  fileCoverage: async () => [],
  projectMeasures: async () => ({ bugs: 0, vulnerabilities: 0, codeSmells: 3, hotspots: 0, coverage: 80 }),
  qualityGate: async () => "OK",
  ruleDetails: async (key) => ({ key, name: "Rule", description: "Do it." }),
};

function deps(patch: Partial<CrewDeps> = {}): CrewDeps {
  return {
    config: config(),
    root,
    sonar,
    runner: world.runner,
    out: (line) => lines.push(line),
    now: () => NOW,
    sleep: async () => undefined,
    kill: (pid) => killed.push(pid),
    providerFromModel: (model) => functionModel({ id: model, respond: () => new Error("429 rate limited") }),
    env: PREFLIGHT_ENV,
    ...patch,
  };
}

function item(id: string, state: ItemState, extra: Partial<WorkItem> = {}): WorkItem {
  return {
    id,
    kind: "smell",
    title: "Remove redundant jump",
    sonarKeys: [`key-${id}`],
    rule: "python:S3626",
    message: "Remove this redundant jump.",
    file: FILE,
    priority: 60,
    state,
    attempts: 0,
    tirionSessionIds: [],
    costUsd: 0,
    omegaRunIds: [],
    createdAt: "2026-12-19T21:00:00+05:30",
    updatedAt: "2026-12-19T21:00:00+05:30",
    history: [],
    ...extra,
  };
}

function crewState(patch: Partial<CrewState> = {}): CrewState {
  return {
    runId: OLD_RUN,
    startedAt: "2026-12-20T21:00:00+05:30",
    lastHeartbeat: "2026-12-20T21:58:30+05:30",
    currentItemId: "NC-002",
    childPid: DEAD_PID,
    restarts: 0,
    budgetSpentUsd: 0,
    consecutiveFailures: 0,
    nextItemNumber: 4,
    ...patch,
  };
}

const goodFix = () => ({ code: 0, writes: { [FILE]: "x = 1\n" }, status: { [FILE]: " M" }, numstat: `1\t1\t${FILE}\n` });
const paths = () => crewPaths(root);
const items = () => new ItemStore(paths().items).load();

function events(): LogEvent[] {
  const file = join(root, "runs", OLD_RUN, "run.log.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l) as LogEvent);
}

const tirionRuns = (): number => world.calls.filter((c) => c.cmd[0] === "tirion" && c.cmd[1] === "--prompt").length;

function gh(cmd: string[]): Partial<RunResult> | undefined {
  if (cmd[0] !== "gh") return undefined;
  const verb = `${cmd[1]} ${cmd[2]}`;
  if (verb === "pr list") {
    const pr = prs.get(cmd[4] ?? "");
    return { code: 0, stdout: JSON.stringify(pr ? [pr] : []) };
  }
  if (verb === "pr create") {
    creates++;
    const branch = cmd[cmd.indexOf("--head") + 1] ?? "";
    const n = 10 + prs.size;
    prs.set(branch, { number: n, state: "OPEN", url: `https://github.com/o/r/pull/${n}` });
    return { code: 0, stdout: `https://github.com/o/r/pull/${n}\n` };
  }
  if (verb === "pr checks") return { code: 0, stdout: JSON.stringify([{ name: "tests", state: "SUCCESS", bucket: "pass" }]) };
  if (verb === "pr merge") {
    const n = Number(cmd[3]);
    merges.push(n);
    for (const [b, pr] of prs) if (pr.number === n) prs.set(b, { ...pr, state: "MERGED" });
    return { code: 0 };
  }
  return { code: 0, stdout: "" };
}

const pr = (number: number, state: string): PullRequest => ({ number, state, url: `https://github.com/o/r/pull/${number}` });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nc-restart-"));
  targetDir = join(root, "target");
  mkdirSync(join(targetDir, "boltons"), { recursive: true });
  world = new FakeWorld(targetDir);
  prs = new Map([[BR1, pr(1, "MERGED")]]);
  creates = 0;
  merges = [];
  world.overrides.push((cmd) => {
    if (cmd[0] !== "tirion") return undefined;
    if (cmd[1] === "vortex") return { code: 1, stderr: "not set up" };
    if (cmd[1] === "doctor") return { code: 0, stdout: '{"data":{}}' };
    return undefined;
  });
  world.overrides.push(gh);
  lines = [];
  killed = [];
  // The process was killed: its lock names a dead pid and its run has no endedAt.
  writeJsonAtomic(paths().lock, { pid: DEAD_PID, runId: OLD_RUN, startedAt: "2026-12-20T21:00:00+05:30", host: "h" });
  new CrewStateStore(paths().crew).save(crewState());
  const store = items();
  store.upsert(item("NC-001", "MERGED", { branch: BR1, prNumber: 1, history: [{ ts: "2026-12-20T21:30:00+05:30", from: "GATE_PASSED", to: "MERGED" }] }));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Row {
  name: string;
  state: ItemState;
  extra?: Partial<WorkItem>;
  /** What git and GitHub report after the kill. */
  setup: () => void;
  /** The first move after the restart: the resumed step. */
  first: [ItemState, ItemState];
  final: ItemState;
  tirion: number;
  creates: number;
  merges: number;
  cleanup?: boolean;
  /** A command that must not run (e.g. a fresh branch over remote work). */
  never?: string;
}

const ROWS: Row[] = [
  { name: "QUEUED: plans from scratch", state: "QUEUED", setup: () => world.tirion.push(goodFix()), first: ["QUEUED", "PLANNED"], final: "MERGED", tirion: 1, creates: 1, merges: 1 },
  { name: "PLANNED, branch missing: creates it", state: "PLANNED", setup: () => world.tirion.push(goodFix()), first: ["PLANNED", "BRANCHED"], final: "MERGED", tirion: 1, creates: 1, merges: 1 },
  {
    name: "PLANNED, remote branch has commits ahead: FIXED without Tirion",
    state: "PLANNED",
    setup: () => world.remote.set(BR2, 1),
    first: ["PLANNED", "FIXED"],
    final: "MERGED",
    tirion: 0,
    creates: 1,
    merges: 1,
    never: `git checkout -B ${BR2}`,
  },
  {
    name: "PLANNED, PR already open: jumps to PR_OPEN",
    state: "PLANNED",
    setup: () => prs.set(BR2, pr(2, "OPEN")),
    first: ["PLANNED", "PR_OPEN"],
    final: "MERGED",
    tirion: 0,
    creates: 0,
    merges: 1,
  },
  {
    name: "BRANCHED, clean, nothing committed: reruns Tirion",
    state: "BRANCHED",
    extra: { branch: BR2 },
    setup: () => {
      world.local.set(BR2, 0);
      world.tirion.push(goodFix());
    },
    first: ["BRANCHED", "FIXED"],
    final: "MERGED",
    tirion: 1,
    creates: 1,
    merges: 1,
  },
  {
    name: "BRANCHED, tree dirty: discards first, then reruns Tirion",
    state: "BRANCHED",
    extra: { branch: BR2 },
    setup: () => {
      world.local.set(BR2, 0);
      world.current = BR2;
      world.changes.set(FILE, " M");
      world.tirion.push(goodFix());
    },
    first: ["BRANCHED", "FIXED"],
    final: "MERGED",
    tirion: 1,
    creates: 1,
    merges: 1,
    cleanup: true,
  },
  {
    name: "BRANCHED, local branch has commits ahead: FIXED without Tirion",
    state: "BRANCHED",
    extra: { branch: BR2 },
    setup: () => world.local.set(BR2, 1),
    first: ["BRANCHED", "FIXED"],
    final: "MERGED",
    tirion: 0,
    creates: 1,
    merges: 1,
  },
  { name: "FIXED: reruns the tests", state: "FIXED", extra: { branch: BR2 }, setup: () => world.local.set(BR2, 1), first: ["FIXED", "TESTED"], final: "MERGED", tirion: 0, creates: 1, merges: 1 },
  { name: "TESTED, PR missing: pushes and opens it", state: "TESTED", extra: { branch: BR2 }, setup: () => world.local.set(BR2, 1), first: ["TESTED", "PR_OPEN"], final: "MERGED", tirion: 0, creates: 1, merges: 1 },
  {
    name: "TESTED, PR open: reuses it",
    state: "TESTED",
    extra: { branch: BR2 },
    setup: () => {
      world.local.set(BR2, 1);
      prs.set(BR2, pr(2, "OPEN"));
    },
    first: ["TESTED", "PR_OPEN"],
    final: "MERGED",
    tirion: 0,
    creates: 0,
    merges: 1,
  },
  { name: "TESTED, PR merged: reconciled to MERGED", state: "TESTED", extra: { branch: BR2 }, setup: () => prs.set(BR2, pr(2, "MERGED")), first: ["TESTED", "MERGED"], final: "MERGED", tirion: 0, creates: 0, merges: 0 },
  { name: "PR_OPEN, PR open: waits for the gate", state: "PR_OPEN", extra: { branch: BR2, prNumber: 2 }, setup: () => prs.set(BR2, pr(2, "OPEN")), first: ["PR_OPEN", "GATE_PASSED"], final: "MERGED", tirion: 0, creates: 0, merges: 1 },
  { name: "PR_OPEN, PR merged: reconciled to MERGED", state: "PR_OPEN", extra: { branch: BR2, prNumber: 2 }, setup: () => prs.set(BR2, pr(2, "MERGED")), first: ["PR_OPEN", "MERGED"], final: "MERGED", tirion: 0, creates: 0, merges: 0 },
  { name: "PR_OPEN, PR closed: SKIPPED", state: "PR_OPEN", extra: { branch: BR2, prNumber: 2 }, setup: () => prs.set(BR2, pr(2, "CLOSED")), first: ["PR_OPEN", "SKIPPED"], final: "SKIPPED", tirion: 0, creates: 0, merges: 0 },
  {
    name: "REWORK, branch head moved: FIXED without Tirion",
    state: "REWORK",
    extra: { branch: BR2, prNumber: 2, attempts: 1, reworkBaseSha: `sha-${BR2}-1` },
    setup: () => {
      world.local.set(BR2, 2);
      prs.set(BR2, pr(2, "OPEN"));
    },
    first: ["REWORK", "FIXED"],
    final: "MERGED",
    tirion: 0,
    creates: 0,
    merges: 1,
  },
  {
    name: "REWORK, branch head unchanged: reworks with Tirion",
    state: "REWORK",
    extra: { branch: BR2, prNumber: 2, attempts: 1, reworkBaseSha: `sha-${BR2}-1`, lastFailure: "gate failed" },
    setup: () => {
      world.local.set(BR2, 1);
      prs.set(BR2, pr(2, "OPEN"));
      world.tirion.push(goodFix());
    },
    first: ["REWORK", "FIXED"],
    final: "MERGED",
    tirion: 1,
    creates: 0,
    merges: 1,
  },
  { name: "GATE_PASSED, PR open: merges once", state: "GATE_PASSED", extra: { branch: BR2, prNumber: 2 }, setup: () => prs.set(BR2, pr(2, "OPEN")), first: ["GATE_PASSED", "MERGED"], final: "MERGED", tirion: 0, creates: 0, merges: 1 },
  {
    name: "GATE_PASSED, PR already merged (merge response lost): no second merge",
    state: "GATE_PASSED",
    extra: { branch: BR2, prNumber: 2 },
    setup: () => prs.set(BR2, pr(2, "MERGED")),
    first: ["GATE_PASSED", "MERGED"],
    final: "MERGED",
    tirion: 0,
    creates: 0,
    merges: 0,
  },
  { name: "MERGED: never touched", state: "MERGED", extra: { branch: BR2, prNumber: 2 }, setup: () => prs.set(BR2, pr(2, "MERGED")), first: ["MERGED", "MERGED"], final: "MERGED", tirion: 0, creates: 0, merges: 0 },
];

describe("reconciler table: restart after a kill in each state", () => {
  it.each(ROWS)("$name", async (row) => {
    items().upsert(item("NC-002", row.state, row.extra));
    row.setup();
    const merged1 = items().get("NC-001");

    expect(await runCrew({ dryRun: false, newRun: false, maxItems: 1 }, deps())).toBe(0);

    const nc2 = items().get("NC-002");
    expect(nc2?.state).toBe(row.final);
    if (row.state === "MERGED") expect(nc2?.history).toEqual([]);
    else expect([nc2?.history[0]?.from, nc2?.history[0]?.to]).toEqual(row.first);
    expect(tirionRuns()).toBe(row.tirion);
    expect(creates).toBe(row.creates);
    expect(merges).toHaveLength(row.merges);
    if (row.never) expect(world.commands).not.toContain(row.never);

    const ev = events();
    expect(ev.filter((e) => e.event === "restart_detected")).toHaveLength(1);
    expect(ev.filter((e) => e.event === "resume" && e.data?.restart === true)).toHaveLength(1);
    expect(ev.some((e) => e.event === "cleanup" && e.item === undefined)).toBe(row.cleanup === true);
    expect(ev.filter((e) => e.event === "merged" && e.item === "NC-002")).toHaveLength(row.merges);
    expect(ev.map((e) => e.event)).not.toContain("run_start");

    // A MERGED item is never touched: same record, no git or gh command on its branch.
    expect(items().get("NC-001")).toEqual(merged1);
    expect(world.commands.some((c) => c.includes(BR1))).toBe(false);
    if (row.state === "MERGED") expect(world.commands.some((c) => c.includes(BR2))).toBe(false);
  });
});

describe("restart details", () => {
  it("kills a leftover child that is alive and records the Tirion run it cut as an attempt", async () => {
    new CrewStateStore(paths().crew).update({ childPid: process.pid });
    items().upsert(item("NC-002", "BRANCHED", { branch: BR2 }));
    saveTirionRun(checkpointPath(paths(), "NC-002"), "NC-002", { sessionId: "sess_cut00001" });
    world.local.set(BR2, 0);
    world.current = BR2;
    world.changes.set(FILE, " M");
    world.tirion.push(goodFix());

    expect(await runCrew({ dryRun: true, newRun: false, maxItems: 1 }, deps())).toBe(0);

    expect(killed).toEqual([process.pid]);
    const ev = events();
    const kill = ev.find((e) => e.event === "killed_leftover_child");
    expect(kill).toMatchObject({ item: "NC-002", data: { pid: process.pid, cutAttempt: 1, tirionSessionId: "sess_cut00001" } });
    expect(kill?.msg).toContain("Tirion session sess_cut00001 on NC-002, attempt 1");
    const resume = ev.find((e) => e.event === "resume");
    expect(resume).toMatchObject({ item: "NC-002", data: { restart: true, tirionSessionId: "sess_cut00001", cutAttempt: 1 } });
    expect(resume?.msg).toContain("Resuming NC-002 at BRANCHED: discarded unfinished edits, retrying (attempt 2).");
    expect(ev.find((e) => e.event === "tirion_start")?.attempt).toBe(2);
    const nc2 = items().get("NC-002");
    expect(nc2?.attempts).toBe(1);
    expect(nc2?.tirionSessionIds[0]).toBe("sess_cut00001");
    expect(readJson<{ tirionRun?: unknown }>(checkpointPath(paths(), "NC-002"), {}).tirionRun).toBeUndefined();
    expect(new CrewStateStore(paths().crew).load()?.childPid).toBeUndefined();
  });

  it("skips the item when the cut run was its last allowed attempt", async () => {
    items().upsert(item("NC-002", "BRANCHED", { branch: BR2, attempts: 1 }));
    saveTirionRun(checkpointPath(paths(), "NC-002"), "NC-002", { sessionId: "sess_last0001" });
    world.local.set(BR2, 0);
    expect(await runCrew({ dryRun: true, newRun: false, maxItems: 1 }, deps())).toBe(0);

    const nc2 = items().get("NC-002");
    expect(nc2).toMatchObject({ state: "SKIPPED", attempts: 2, tirionSessionIds: ["sess_last0001"] });
    expect(nc2?.skipReason).toBe("Tirion run cut by a restart (attempt 2), the last of 2");
    const skipped = events().find((e) => e.event === "skipped");
    expect(skipped).toMatchObject({ item: "NC-002", attempt: 2, data: { cutAttempt: 2, tirionSessionId: "sess_last0001" } });
    expect(tirionRuns()).toBe(0);
  });

  it("skips a cut rework (the branch is published) and closes its open PR", async () => {
    items().upsert(item("NC-002", "REWORK", { branch: BR2, prNumber: 2, attempts: 0, reworkBaseSha: `sha-${BR2}-1` }));
    saveTirionRun(checkpointPath(paths(), "NC-002"), "NC-002", {});
    world.local.set(BR2, 1);
    prs.set(BR2, pr(2, "OPEN"));
    expect(await runCrew({ dryRun: false, newRun: false, maxItems: 1 }, deps())).toBe(0);

    expect(items().get("NC-002")).toMatchObject({ state: "SKIPPED", attempts: 1, skipReason: "Tirion run cut by a restart (attempt 1) after the branch was published" });
    expect(world.commands.some((c) => c.startsWith("gh pr close 2"))).toBe(true);
    expect(events().find((e) => e.event === "skipped")?.data).toMatchObject({ cutAttempt: 1 });
    expect(tirionRuns()).toBe(0);
    expect(merges).toEqual([]);
  });

  it.each([
    ["before", "OPEN", 1],
    ["after", "CLOSED", 0],
  ])("finishes a hand-over to a person when the kill came %s the PR was closed", async (_when, prState, closes) => {
    const decided = { branch: BR2, prNumber: 2, attempts: 2, needsPersonReason: "Verifier: a. Tirion: b.", personDecides: true };
    items().upsert(item("NC-002", "PR_OPEN", decided));
    prs.set(BR2, pr(2, prState));
    expect(await runCrew({ dryRun: false, newRun: false, maxItems: 1 }, deps())).toBe(0);

    const nc2 = items().get("NC-002");
    expect(nc2).toMatchObject({ state: "NEEDS_PERSON", attempts: 2, needsPersonReason: "Verifier: a. Tirion: b." });
    expect(nc2?.history).toHaveLength(1);
    const closed = world.calls.filter((c) => c.cmd[2] === "close");
    expect(closed).toHaveLength(closes);
    for (const c of closed) expect(c.cmd.join(" ")).toContain("Verifier: a. Tirion: b.");
    expect(tirionRuns()).toBe(0);
    expect(events().filter((e) => e.event === "needs_person").map((e) => e.attempt)).toEqual([2]);
    expect(events().find((e) => e.event === "resume")?.msg).toContain("Resuming NC-002 at PR_OPEN: continuing (attempt 2).");
    expect(events().some((e) => e.event === "skipped" || e.event === "verifier_skipped")).toBe(false);
    expect(new CrewStateStore(paths().crew).load()?.consecutiveFailures).toBe(0);
  });

  it("a --new-run start over a stale lock logs stale_lock_cleared, not restart_detected", async () => {
    items().upsert(item("NC-002", "FIXED", { branch: BR2 }));
    world.local.set(BR2, 1);
    expect(await runCrew({ dryRun: true, newRun: true, maxItems: 1 }, deps())).toBe(0);
    const runId = new CrewStateStore(paths().crew).load()?.runId ?? "";
    expect(runId).not.toBe(OLD_RUN);
    const ev = readFileSync(join(root, "runs", runId, "run.log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as LogEvent);
    expect(ev.map((e) => e.event).slice(0, 2)).toEqual(["run_start", "stale_lock_cleared"]);
    expect(ev[1]?.data).toEqual({ oldPid: DEAD_PID });
    expect(ev.map((e) => e.event)).not.toContain("restart_detected");
    expect(ev.some((e) => e.event === "resume" && e.data?.restart === true)).toBe(false);
  });

  it("a start with no unfinished run over a stale lock logs stale_lock_cleared", async () => {
    new CrewStateStore(paths().crew).save(crewState({ endedAt: "2026-12-20T21:59:00+05:30" }));
    expect(await runCrew({ dryRun: true, newRun: false, maxItems: 0 }, deps())).toBe(0);
    const runId = new CrewStateStore(paths().crew).load()?.runId ?? "";
    const names = readFileSync(join(root, "runs", runId, "run.log.jsonl"), "utf8").trim().split("\n").map((l) => (JSON.parse(l) as LogEvent).event);
    expect(names).toContain("stale_lock_cleared");
    expect(names).not.toContain("restart_detected");
  });

  it("logs nothing for a leftover child that is already dead", async () => {
    items().upsert(item("NC-002", "FIXED", { branch: BR2 }));
    world.local.set(BR2, 1);
    expect(await runCrew({ dryRun: true, newRun: false, maxItems: 1 }, deps())).toBe(0);
    expect(killed).toEqual([]);
    expect(events().map((e) => e.event)).not.toContain("killed_leftover_child");
    expect(items().get("NC-002")?.attempts).toBe(0);
  });

  it("saves Tirion's session id in the checkpoint as soon as Tirion reports it, and clears it when Tirion ends", async () => {
    items().upsert(item("NC-002", "BRANCHED", { branch: BR2 }));
    world.local.set(BR2, 0);
    world.tirion.push(goodFix());
    const seen: unknown[] = [];
    const runner = async (cmd: string[], opts: RunOptions): Promise<RunResult> => {
      if (cmd[0] === "tirion" && cmd[1] === "--prompt") {
        seen.push(readJson<{ tirionRun?: unknown }>(checkpointPath(paths(), "NC-002"), {}).tirionRun);
        opts.onStderr?.("Session sess_live4321 started\n");
        seen.push(readJson<{ tirionRun?: unknown }>(checkpointPath(paths(), "NC-002"), {}).tirionRun);
      }
      return world.runner(cmd, opts);
    };
    expect(await runCrew({ dryRun: true, newRun: false, maxItems: 1 }, deps({ runner }))).toBe(0);
    expect(seen).toEqual([{}, { sessionId: "sess_live4321" }]);
    expect(readJson<{ tirionRun?: unknown }>(checkpointPath(paths(), "NC-002"), {}).tirionRun).toBeUndefined();
  });

  it("says when it stopped from the last log line when the crash came before the first heartbeat", async () => {
    new CrewStateStore(paths().crew).save(crewState({ lastHeartbeat: undefined }));
    items().upsert(item("NC-002", "FIXED", { branch: BR2 }));
    world.local.set(BR2, 1);
    mkdirSync(join(root, "runs", OLD_RUN), { recursive: true });
    const last = { ts: "2026-12-20T21:59:10+05:30", run: OLD_RUN, agent: "builder", event: "tirion_start", item: "NC-002", msg: "x" };
    writeFileSync(join(root, "runs", OLD_RUN, "run.log.jsonl"), `${JSON.stringify(last)}\n`);
    expect(await runCrew({ dryRun: true, newRun: false, maxItems: 1 }, deps())).toBe(0);
    const ev = events();
    expect(ev.find((e) => e.event === "restart_detected")?.msg).toBe("Restart detected. Last heartbeat unknown; last log line 21:59:10");
    const resume = ev.find((e) => e.event === "resume");
    expect(resume?.msg).toContain("Stopped at 21:59:10, down for 1 min.");
    expect(resume?.data).toMatchObject({ restart: true, lastSeen: "2026-12-20T21:59:10+05:30" });
  });

  it("doesn't lose an item that was held or requeued: it resumes from its saved state", async () => {
    items().upsert(item("NC-002", "BRANCHED", { branch: BR2 }));
    items().upsert(item("NC-003", "GATE_PASSED", { branch: BR3, prNumber: 3, attempts: 1, lastFailure: "HTTP 404" }));
    world.local.set(BR2, 1);
    prs.set(BR3, pr(3, "OPEN"));
    expect(await runCrew({ dryRun: false, newRun: false, maxItems: 2 }, deps())).toBe(0);
    expect(items().get("NC-002")?.state).toBe("MERGED");
    // Merged; the Scout's next scan may already verify it (its key is no longer open).
    expect(["MERGED", "VERIFIED"]).toContain(items().get("NC-003")?.state);
    expect(items().get("NC-003")?.attempts).toBe(1);
    expect(merges.filter((n) => n === 3)).toHaveLength(1);
    expect(tirionRuns()).toBe(0);
  });
});

describe("restart seams", () => {
  const log = (): RunLog => new RunLog(join(root, "runs", OLD_RUN), OLD_RUN, "Asia/Kolkata", { now: () => NOW });

  it("cutSkipReason follows the attempt rules", () => {
    expect(cutSkipReason(item("NC-9", "BRANCHED"), 1, 2)).toBeNull();
    expect(cutSkipReason(item("NC-9", "BRANCHED"), 2, 2)).toContain("the last of 2");
    expect(cutSkipReason(item("NC-9", "BRANCHED", { prNumber: 4 }), 1, 3)).toContain("published");
    expect(cutSkipReason(item("NC-9", "REWORK"), 1, 3)).toContain("published");
  });

  it("laterTs picks the later timestamp and tolerates missing ones", () => {
    expect(laterTs(undefined, undefined)).toBeUndefined();
    expect(laterTs("2026-12-20T21:00:00+05:30", undefined)).toBe("2026-12-20T21:00:00+05:30");
    expect(laterTs(undefined, "2026-12-20T21:00:00+05:30")).toBe("2026-12-20T21:00:00+05:30");
    expect(laterTs("2026-12-20T21:00:00+05:30", "2026-12-20T21:05:00+05:30")).toBe("2026-12-20T21:05:00+05:30");
    expect(laterTs("2026-12-20T21:05:00+05:30", "2026-12-20T21:00:00+05:30")).toBe("2026-12-20T21:05:00+05:30");
  });

  it("lastSeenOf prefers a log line written after the last heartbeat (a crash right after an earlier restart)", () => {
    const state = crewState();
    expect(lastSeenOf(paths(), undefined, OLD_RUN)).toBeUndefined();
    expect(lastSeenOf(paths(), state, undefined)).toBeUndefined();
    expect(lastSeenOf(paths(), state, OLD_RUN)).toBe(state.lastHeartbeat);
    mkdirSync(join(root, "runs", OLD_RUN), { recursive: true });
    writeFileSync(join(root, "runs", OLD_RUN, "run.log.jsonl"), `${JSON.stringify({ ts: "2026-12-20T21:59:40+05:30" })}\n`);
    expect(lastSeenOf(paths(), state, OLD_RUN)).toBe("2026-12-20T21:59:40+05:30");
  });

  it("saves, keeps and takes the Tirion run in the checkpoint file", () => {
    const file = checkpointPath(paths(), "NC-009");
    saveTirionRun(file, "NC-009", null);
    expect(existsSync(file)).toBe(false);
    saveTirionRun(file, "NC-009", {});
    // A file holding only the Tirion run is not a workflow checkpoint.
    expect(readCheckpoint(file)).toBeUndefined();
    const saved = { workflowId: "w", itemId: "NC-009", workflowRunId: "r", checkpoint: { completedNodeIds: [] } } as unknown as SavedCheckpoint;
    writeJsonAtomic(file, { ...saved, tirionRun: {} });
    saveTirionRun(file, "NC-009", { sessionId: "sess_abcd" });
    expect(readCheckpoint(file)).toMatchObject({ workflowRunId: "r", tirionRun: { sessionId: "sess_abcd" } });
    expect(takeCutRun(file)).toEqual({ sessionId: "sess_abcd" });
    expect(takeCutRun(file)).toBeUndefined();
    expect(readCheckpoint(file)).toEqual(saved);
  });

  it("killLeftover kills only a live child and always clears childPid", () => {
    const crew = new CrewStateStore(paths().crew);
    const kills: number[] = [];
    const l = log();
    killLeftover({ crew, log: l }, (p) => kills.push(p), undefined, () => false);
    expect(kills).toEqual([]);
    expect(crew.load()?.childPid).toBeUndefined();
    crew.update({ childPid: 77 });
    killLeftover({ crew, log: l }, (p) => kills.push(p), { itemId: "NC-002", attempt: 2 }, () => true);
    expect(kills).toEqual([77]);
    expect(events().at(-1)).toMatchObject({ event: "killed_leftover_child", item: "NC-002", data: { pid: 77, cutAttempt: 2 } });
    expect(events().at(-1)?.data).not.toHaveProperty("tirionSessionId");
    new CrewStateStore(paths().crew).update({ childPid: undefined });
    killLeftover({ crew, log: l }, (p) => kills.push(p));
    expect(kills).toEqual([77]);
  });

  it("reconcile never looks at MERGED or final items, and discards a dirty tree", async () => {
    const store = items();
    store.upsert(item("NC-004", "SKIPPED", { branch: "nightcrew/NC-004" }));
    store.upsert(item("NC-005", "PR_OPEN", { branch: "nightcrew/NC-005" }));
    prs.set("nightcrew/NC-005", pr(5, "MERGED"));
    world.changes.set(FILE, "??");
    const cfg = config();
    const ctx = { config: cfg, items: store, log: log(), git: new Git(cfg, { runner: world.runner }), github: new GitHub(cfg, { runner: world.runner, cwd: targetDir }) };
    expect(await reconcile(ctx)).toBe(true);
    expect(store.get("NC-005")?.state).toBe("MERGED");
    expect(world.commands.filter((c) => c.startsWith("gh pr list")).map((c) => c.split(" ")[4])).toEqual(["nightcrew/NC-005"]);
    await reconcileItem(ctx, store.get("NC-001") as WorkItem);
    expect(world.commands.some((c) => c.includes(BR1))).toBe(false);
    expect(await reconcile(ctx)).toBe(false);
  });
});
