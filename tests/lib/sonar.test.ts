import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  RETRY_DELAYS_MS,
  SonarApiError,
  SonarClient,
  SonarUnavailableError,
  filePathOf,
  formatCondition,
  isOpenIssue,
  stripHtml,
  trimTrailingSlashes,
  type FetchLike,
} from "../../src/lib/sonar.js";

const FIXTURES = join(import.meta.dirname, "..", "fixtures", "sonar");

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
}

interface Call {
  url: URL;
  headers: Record<string, string>;
}

type Answer = unknown | Response | Error;

/** A fake fetch that answers from `route(url)` and records every call. */
function fakeFetch(route: (url: URL) => Answer): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  const fetch: FetchLike = async (raw, init) => {
    const url = new URL(raw);
    calls.push({ url, headers: init.headers });
    const answer = route(url);
    if (answer instanceof Error) throw answer;
    if (answer instanceof Response) return answer;
    return new Response(JSON.stringify(answer), { status: 200 });
  };
  return { fetch, calls };
}

function client(route: (url: URL) => Answer, token = "tok", sleeps: number[] = [], warnings: string[] = []) {
  const fake = fakeFetch(route);
  const c = new SonarClient("https://sonar.example/", token, {
    fetch: fake.fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    warn: (msg) => warnings.push(msg),
  });
  return { c, calls: fake.calls, sleeps, warnings };
}

describe("helpers", () => {
  it("strips the project key from component keys", () => {
    expect(filePathOf("proj:boltons/a.py")).toBe("boltons/a.py");
    expect(filePathOf("proj:dir/x:y.py")).toBe("dir/x:y.py");
    expect(filePathOf("plain.py")).toBe("plain.py");
  });

  it("drops trailing slashes", () => {
    expect(trimTrailingSlashes("https://sonar.example///")).toBe("https://sonar.example");
    expect(trimTrailingSlashes("a/b")).toBe("a/b");
    expect(trimTrailingSlashes("///")).toBe("");
    expect(trimTrailingSlashes("")).toBe("");
  });

  it("strips tags, trims lines and collapses blank lines", () => {
    expect(stripHtml("<p class=\"x\">a</p>\n\n  \t<b>b</b> \t \n\t c  <br/>  \n\n")).toBe("a\nb\nc");
    expect(stripHtml("  x <i>y</i>  z  ")).toBe("x y z");
    expect(stripHtml("a < b <c")).toBe("a < b <c");
  });

  it("uses the base URL without trailing slashes", async () => {
    const fake = fakeFetch(() => fixture("measures.json"));
    await new SonarClient("https://sonar.example//", "t", { fetch: fake.fetch }).projectMeasures("proj");
    expect(fake.calls[0]?.url.href.startsWith("https://sonar.example/api/measures/component?")).toBe(true);
  });

  it("turns HTML into plain text", () => {
    expect(stripHtml("<p>a &amp; b</p><p>c&lt;d&gt; &quot;e&quot; &#39;f&#39;&nbsp;g</p>")).toBe("a & b\nc<d> \"e\" 'f' g");
  });
});

describe("SonarClient", () => {
  it("joins two pages of issues", async () => {
    const { c, calls } = client((url) => fixture(`issues-page${url.searchParams.get("p")}.json`));
    const issues = await c.searchIssues({ projectKey: "proj" });
    expect(issues.map((i) => i.key)).toEqual(["AX-cx1", "AX-bug1", "AX-vul1"]);
    expect(calls).toHaveLength(2);
    const first = calls[0]?.url;
    expect(first?.pathname).toBe("/api/issues/search");
    expect(first?.searchParams.get("componentKeys")).toBe("proj");
    expect(first?.searchParams.get("resolved")).toBe("false");
    expect(first?.searchParams.get("ps")).toBe("500");
    expect(calls[1]?.url.searchParams.get("p")).toBe("2");
  });

  it("asks for a pull request's issues with ps=100", async () => {
    const { c, calls } = client(() => ({ total: 0, issues: [] }));
    expect(await c.searchIssues({ projectKey: "proj", pullRequest: 7 })).toEqual([]);
    expect(calls[0]?.url.searchParams.get("pullRequest")).toBe("7");
    expect(calls[0]?.url.searchParams.get("ps")).toBe("100");
  });

  it("sends the bearer token", async () => {
    const { c, calls, warnings } = client(() => fixture("hotspots.json"));
    await c.searchHotspots("proj");
    expect(calls[0]?.headers.Authorization).toBe("Bearer tok");
    expect(calls[0]?.url.searchParams.get("status")).toBe("TO_REVIEW");
    expect(warnings).toEqual([]);
  });

  it("sends no Authorization header without a token and warns once", async () => {
    const { c, calls, warnings } = client(() => fixture("hotspots.json"), "");
    await c.searchHotspots("proj");
    await c.searchHotspots("proj");
    expect(calls.every((call) => !("Authorization" in call.headers))).toBe(true);
    expect(warnings).toHaveLength(1);
  });

  it("reads file coverage", async () => {
    const { c, calls } = client(() => fixture("component_tree.json"));
    const files = await c.fileCoverage("proj");
    expect(files[0]).toEqual({ path: "boltons/strutils.py", coverage: 55, uncoveredLines: 120 });
    expect(calls[0]?.url.searchParams.get("qualifiers")).toBe("FIL");
    expect(calls[0]?.url.searchParams.get("metricKeys")).toBe("coverage,uncovered_lines");
  });

  it("reads project measures, with missing ones as null", async () => {
    const { c } = client(() => fixture("measures.json"));
    expect(await c.projectMeasures("proj")).toEqual({ bugs: 4, vulnerabilities: 1, codeSmells: 330, hotspots: 2, coverage: 75.2 });
    const empty = client(() => ({ component: { key: "proj", measures: [{ metric: "coverage", value: "x" }] } }));
    expect((await empty.c.projectMeasures("proj")).coverage).toBeNull();
  });

  it("asks for only the new issues on a pull request", async () => {
    const { c, calls } = client(() => ({ total: 0, issues: [] }));
    await c.searchIssues({ projectKey: "proj", pullRequest: 7, inNewCodePeriod: true });
    expect(calls[0]?.url.searchParams.get("inNewCodePeriod")).toBe("true");
    await c.searchIssues({ projectKey: "proj", pullRequest: 7 });
    expect(calls[1]?.url.searchParams.has("inNewCodePeriod")).toBe(false);
  });

  it("returns the failing gate conditions of a pull request", async () => {
    const { c, calls } = client(() => ({
      projectStatus: {
        status: "ERROR",
        conditions: [
          { status: "ERROR", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "18.2" },
          { status: "OK", metricKey: "new_bugs", comparator: "GT", errorThreshold: "0", actualValue: "0" },
          { status: "ERROR", metricKey: "new_duplicated_lines_density", comparator: "GT", errorThreshold: "3", actualValue: "5.1" },
          { status: "ERROR", metricKey: "odd" },
        ],
      },
    }));
    const conditions = await c.failedConditions({ projectKey: "proj", pullRequest: 29 });
    expect(calls[0]?.url.pathname).toBe("/api/qualitygates/project_status");
    expect(calls[0]?.url.searchParams.get("pullRequest")).toBe("29");
    expect(conditions.map(formatCondition)).toEqual(["new_coverage 18.2 < 80", "new_duplicated_lines_density 5.1 > 3", "odd ?  ?"]);
    const none = client(() => ({ projectStatus: { status: "OK" } }));
    expect(await none.c.failedConditions({ projectKey: "proj" })).toEqual([]);
  });

  it("validates the token, and says false without one", async () => {
    const { c, calls } = client(() => ({ valid: true }));
    expect(await c.validateToken()).toBe(true);
    expect(calls[0]?.url.pathname).toBe("/api/authentication/validate");
    expect(calls[0]?.headers.Authorization).toBe("Bearer tok");
    expect(await client(() => ({ valid: false })).c.validateToken()).toBe(false);
    const anon = client(() => ({ valid: true }), "");
    expect(await anon.c.validateToken()).toBe(false);
    expect(anon.calls).toHaveLength(0);
  });

  it("maps the quality gate status", async () => {
    for (const [status, want] of [["OK", "OK"], ["ERROR", "ERROR"], ["NONE", "NONE"], ["WARN", "NONE"]] as const) {
      const { c, calls } = client(() => ({ projectStatus: { status } }));
      expect(await c.qualityGate({ projectKey: "proj", pullRequest: 3 })).toBe(want);
      expect(calls[0]?.url.searchParams.get("pullRequest")).toBe("3");
    }
  });

  it("returns rule details as plain text", async () => {
    const { c, calls } = client(() => fixture("rule.json"));
    const rule = await c.ruleDetails("python:S3776", "org");
    expect(rule.name).toMatch(/Cognitive Complexity/);
    expect(rule.description).toBe(
      "Cognitive Complexity is a measure of how hard the control flow of a function is to understand.\nUse <b> & friends",
    );
    expect(calls[0]?.url.searchParams.get("organization")).toBe("org");
  });

  it("reads rule description sections when there is no htmlDesc", async () => {
    const { c } = client(() => ({ rule: { key: "k", name: "n", descriptionSections: [{ key: "root_cause", content: "<p>Why</p>" }] } }));
    expect((await c.ruleDetails("k", "org")).description).toBe("Why");
  });

  it("retries network errors, 5xx and 429, then succeeds", async () => {
    const answers: Answer[] = [new TypeError("fetch failed"), new Response("", { status: 503 }), new Response("", { status: 429 })];
    const { c, sleeps } = client(() => answers.shift() ?? fixture("measures.json"));
    expect((await c.projectMeasures("proj")).bugs).toBe(4);
    expect(sleeps).toEqual([2000, 4000, 8000]);
  });

  it("throws SonarUnavailableError after the last retry", async () => {
    const { c, calls, sleeps } = client(() => new Response("", { status: 502 }));
    await expect(c.projectMeasures("proj")).rejects.toBeInstanceOf(SonarUnavailableError);
    expect(calls).toHaveLength(RETRY_DELAYS_MS.length + 1);
    expect(sleeps).toEqual([...RETRY_DELAYS_MS]);
  });

  it("does not retry other 4xx answers", async () => {
    const { c, calls } = client(() => new Response("", { status: 401 }));
    await expect(c.projectMeasures("proj")).rejects.toBeInstanceOf(SonarApiError);
    expect(calls).toHaveLength(1);
  });

  it("uses the global fetch and a real sleep by default", () => {
    expect(() => new SonarClient("https://sonar.example", "t")).not.toThrow();
  });
});

describe("freshness lookups", () => {
  const base = { rule: "python:S3776", component: "proj:boltons/funcutils.py" };

  it("refreshIssue asks for the key and returns its status, lines and message", async () => {
    const issue = { ...base, key: "K1", status: "OPEN", message: "Refactor (17)", line: 630, textRange: { startLine: 630, endLine: 631 }, updateDate: "u" };
    const { c, calls } = client(() => ({ issues: [issue] }));
    expect(await c.refreshIssue("K1")).toEqual({
      key: "K1",
      open: true,
      status: "OPEN",
      message: "Refactor (17)",
      line: 630,
      textRange: { startLine: 630, endLine: 631 },
      updateDate: "u",
    });
    expect(calls[0]?.url.pathname).toBe("/api/issues/search");
    expect(calls[0]?.url.searchParams.get("issues")).toBe("K1");
    expect(calls[0]?.url.searchParams.has("resolved")).toBe(false);
  });

  it("refreshIssue reports a closed issue as not open, and an unknown key as null", async () => {
    const { c } = client((url) => ({ issues: url.searchParams.get("issues") === "K1" ? [{ ...base, key: "K1", status: "CLOSED", resolution: "FIXED" }] : [] }));
    expect(await c.refreshIssue("K1")).toEqual({ key: "K1", open: false, status: "CLOSED" });
    expect(await c.refreshIssue("K2")).toBeNull();
  });

  it("isOpenIssue reads resolution, issueStatus and status", () => {
    expect(isOpenIssue({})).toBe(true);
    expect(isOpenIssue({ status: "REOPENED" })).toBe(true);
    expect(isOpenIssue({ status: "OPEN", resolution: "" })).toBe(true);
    expect(isOpenIssue({ status: "OPEN", resolution: "FIXED" })).toBe(false);
    expect(isOpenIssue({ status: "OPEN", issueStatus: "accepted" })).toBe(false);
    expect(isOpenIssue({ status: "RESOLVED" })).toBe(false);
  });

  it("lastAnalysis returns the newest analysis, or null", async () => {
    const { c, calls } = client((url) =>
      url.searchParams.get("project") === "p"
        ? { analyses: [{ key: "A1", date: "2026-12-18T19:30:00+0000", revision: "abc" }] }
        : { analyses: [{ key: "A2", date: "d" }] },
    );
    expect(await c.lastAnalysis("p")).toEqual({ key: "A1", date: "2026-12-18T19:30:00+0000", revision: "abc" });
    expect(calls[0]?.url.pathname).toBe("/api/project_analyses/search");
    expect(calls[0]?.url.searchParams.get("ps")).toBe("1");
    expect(await c.lastAnalysis("q")).toEqual({ key: "A2", date: "d" });
    const empty = client(() => ({ analyses: [] }));
    expect(await empty.c.lastAnalysis("p")).toBeNull();
  });
});
