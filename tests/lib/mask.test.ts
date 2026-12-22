import { describe, expect, it } from "vitest";
import { MASK, mask, maskItems } from "../../src/lib/mask.js";
import type { WorkItem } from "../../src/lib/types.js";

describe("maskItems", () => {
  it("masks the free texts of copies and leaves the rest alone", () => {
    const value = "not-a-real-one";
    const item: WorkItem = {
      id: "NC-001", kind: "smell", title: `t ${value}`, message: `m ${value}`, skipReason: `s ${value}`, lastFailure: `l ${value}`, sonarKeys: [], file: "a.py",
      priority: 1, state: "SKIPPED", attempts: 0, tirionSessionIds: [], costUsd: 0, omegaRunIds: [], createdAt: "x", updatedAt: "x", history: [],
    };
    const [masked] = maskItems([item], { FAKE_TOKEN: value });
    expect(masked).toEqual({ ...item, title: `t ${MASK}`, message: `m ${MASK}`, skipReason: `s ${MASK}`, lastFailure: `l ${MASK}` });
    expect(item.title).toContain(value);
  });
});

describe("mask", () => {
  it("masks exact values of TOKEN, KEY and SECRET variables", () => {
    const env = {
      FAKE_TOKEN: "tok-123456",
      OPENAI_API_KEY: "abcdefgh",
      CLIENT_SECRET: "shh-not-real",
      PATH: "/usr/bin",
      SHORT_KEY: "1",
    };
    const text = "t=tok-123456 k=abcdefgh s=shh-not-real p=/usr/bin n=1";
    expect(mask(text, env)).toBe(`t=${MASK} k=${MASK} s=${MASK} p=/usr/bin n=1`);
  });

  it("masks webhook URLs by variable name", () => {
    const env = { DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/abc" };
    expect(mask("posting to https://discord.com/api/webhooks/1/abc now", env)).toBe(`posting to ${MASK} now`);
  });

  it("replaces a longer secret whole even when it contains a shorter one", () => {
    expect(mask("x=abcd1234", { A_KEY: "abcd", B_KEY: "abcd1234" })).toBe(`x=${MASK}`);
  });

  it("masks token patterns", () => {
    const samples = [
      `sqp_${"a".repeat(20)}`,
      `squ_${"B".repeat(25)}`,
      `ghp_${"x".repeat(30)}`,
      `gho_${"1".repeat(20)}`,
      `sk-${"a_b-".repeat(6)}`,
      `AIza${"Z9_-".repeat(9)}`,
    ];
    for (const s of samples) expect(mask(`before ${s} after`, {})).toBe(`before ${MASK} after`);
    expect(mask("ghp_short sk-short", {})).toBe("ghp_short sk-short");
  });

  it("uses process.env by default", () => {
    process.env.NC_MASK_TEST_TOKEN = "zzz-default-env";
    try {
      expect(mask("v=zzz-default-env")).toBe(`v=${MASK}`);
    } finally {
      delete process.env.NC_MASK_TEST_TOKEN;
    }
  });
});
