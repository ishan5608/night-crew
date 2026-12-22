/** Facts for the HTML report's tests: the fixture run, with every kind of case and enough merges to filter. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildFacts, templateWords, type Facts, type ItemFact, type Words } from "../../src/agents/reporter.js";
import type { WorkItem } from "../../src/lib/types.js";

export const REPORT_RUN = join(import.meta.dirname, "runs", "2026-12-20-2158");

export function fixtureFacts(): Facts {
  const items = (JSON.parse(readFileSync(join(REPORT_RUN, "items.json"), "utf8")) as { items: WorkItem[] }).items;
  return buildFacts(REPORT_RUN, items);
}

/** A merged fix at `HH:MM`, with a rule of S3626 or S117 and PR 90 + i. */
export function merged(i: number, time: string, rule = i % 2 === 0 ? "python:S3626" : "python:S117"): ItemFact {
  const id = `NC-${String(100 + i)}`;
  return { id, title: `Fix number ${i} in boltons/f${i}.py`, kind: "smell", rule, state: "MERGED", tries: 1, costUsd: 0.1, prNumber: 90 + i, prUrl: `https://github.com/o/r/pull/${90 + i}`, mergedAt: `2026-12-21T${time}:00+05:30` };
}

export const DISPUTED: ItemFact = {
  id: "NC-021",
  title: "t",
  kind: "smell",
  rule: "python:S1940",
  state: "SKIPPED",
  tries: 2,
  costUsd: 0.2,
  reason: "v",
  prNumber: 50,
  prUrl: "https://github.com/o/r/pull/50",
  dispute: { verifier: "It breaks the loop.", tirion: "The loop still ends." },
};

/**
 * Four rows to decide, one of each kind: NC-100 changed the public API, NC-006 needs a person, NC-005 didn't make it
 * because a check said no, and NC-021 is a disagreement. Twelve merges, from 00:05 to 02:50.
 */
export function caseFacts(): Facts {
  const base = fixtureFacts();
  const times = ["00:05", "00:20", "00:40", "01:00", "01:10", "01:20", "01:30", "01:40", "02:10", "02:20", "02:40", "02:50"];
  const list = times.map((t, i) => merged(i, t));
  return {
    ...base,
    merged: list,
    skipped: [...base.skipped, DISPUTED],
    apiChanges: [{ id: "NC-100", problems: ["public API changed: boltons/f0.py slugify removed"] }],
    hours: [
      { hour: "00", merged: 3 },
      { hour: "01", merged: 5 },
      { hour: "02", merged: 4 },
    ],
  };
}

export const wordsOf = (facts: Facts): Words => templateWords(facts);
