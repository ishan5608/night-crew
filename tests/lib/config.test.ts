import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_CONFIG_PATH, loadConfig, parseConfig } from "../../src/lib/config.js";

const realConfig = (): Record<string, unknown> => ({
  ...(JSON.parse(readFileSync(DEFAULT_CONFIG_PATH, "utf8")) as Record<string, unknown>),
  targetDir: "/nowhere",
  pythonCmd: ["python"],
  testCmd: ["pytest", "-q"],
});

let dir: string | undefined;
function writeTemp(content: string): string {
  dir = mkdtempSync(join(tmpdir(), "nc-config-"));
  const file = join(dir, "crew.config.json");
  writeFileSync(file, content);
  return file;
}

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function errorOf(fn: () => unknown): ConfigError {
  try {
    fn();
  } catch (err) {
    if (err instanceof ConfigError) return err;
    throw err;
  }
  throw new Error("expected a ConfigError");
}

describe("loadConfig", () => {
  it("loads the real config file", () => {
    const cfg = loadConfig();
    const raw = realConfig() as { targetRepo: string; models: { reporter: string }; skipRules: string[] };
    expect(cfg.targetRepo).toBe(raw.targetRepo);
    expect(cfg.models.reporter).toBe(raw.models.reporter);
    expect(cfg.skipRules).toEqual(raw.skipRules);
  });

  it("defaults the model-call caps to 300 per run and 5 for the Reporter", () => {
    const cfg = parseConfig(realConfig());
    expect(cfg.maxModelCallsPerRun).toBe(300);
    expect(cfg.maxReporterCalls).toBe(5);
    expect(parseConfig({ ...realConfig(), maxModelCallsPerRun: 10, maxReporterCalls: 0 }).maxReporterCalls).toBe(0);
    expect(errorOf(() => parseConfig({ ...realConfig(), maxModelCallsPerRun: 0 })).fields).toEqual(["maxModelCallsPerRun"]);
  });

  it("names targetRepo when it is missing", () => {
    const raw = realConfig();
    delete raw.targetRepo;
    const err = errorOf(() => loadConfig(writeTemp(JSON.stringify(raw))));
    expect(err.message).toContain("targetRepo");
    expect(err.fields).toContain("targetRepo");
  });

  it("names the field holding an invalid number", () => {
    const raw = realConfig();
    raw.testTimeoutSec = -5;
    const err = errorOf(() => loadConfig(writeTemp(JSON.stringify(raw))));
    expect(err.message).toContain("testTimeoutSec");
    expect(err.fields).toContain("testTimeoutSec");
  });

  it("lists every invalid field in one error", () => {
    const raw = realConfig();
    raw.maxHours = "eight";
    (raw.coverage as Record<string, unknown>).fileThreshold = 200;
    const err = errorOf(() => parseConfig(raw));
    expect(err.fields).toEqual(expect.arrayContaining(["maxHours", "coverage.fileThreshold"]));
  });

  it("defaults requireVortex to false", () => {
    const raw = realConfig();
    delete raw.requireVortex;
    expect(parseConfig(raw).requireVortex).toBe(false);
  });

  it("defaults reportBaseUrl to empty, and takes only a URL", () => {
    const raw = realConfig();
    delete raw.reportBaseUrl;
    expect(parseConfig(raw).reportBaseUrl).toBe("");
    expect(parseConfig({ ...raw, reportBaseUrl: "https://nc.example.org/runs" }).reportBaseUrl).toBe("https://nc.example.org/runs");
    expect(errorOf(() => parseConfig({ ...raw, reportBaseUrl: "runs/" })).fields).toEqual(["reportBaseUrl"]);
  });

  it("defaults siteLinks to empty, takes only URLs, and reads the video and the code from the config", () => {
    const raw = realConfig();
    expect(parseConfig(raw).siteLinks).toEqual(raw.siteLinks);
    const links = { video: "https://v.example/demo", code: "https://c.example/code" };
    expect(parseConfig({ ...raw, siteLinks: links }).siteLinks).toEqual(links);
    delete raw.siteLinks;
    expect(parseConfig(raw).siteLinks).toEqual({ video: "", code: "" });
    expect(parseConfig({ ...raw, siteLinks: { code: "https://c.example" } }).siteLinks).toEqual({ video: "", code: "https://c.example" });
    expect(errorOf(() => parseConfig({ ...raw, siteLinks: { video: "youtu.be" } })).fields).toEqual(["siteLinks.video"]);
    expect(errorOf(() => parseConfig({ ...raw, siteLinks: { other: "" } })).fields).toEqual(["siteLinks"]);
  });

  it("reports unreadable or malformed files clearly", () => {
    expect(() => loadConfig(writeTemp("{ not json"))).toThrow(/Cannot read config/);
    expect(() => loadConfig(join(tmpdir(), "nc-missing-config.json"))).toThrow(ConfigError);
  });
});
