/**
 * `npm run secret-scan`: fail if any file under `runs/` (logs, `omega-trace.jsonl`, morning reports, metrics…)
 * holds something token-like. Uses the same patterns as `mask.ts`, and prints each hit masked the same way.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { MASK, mask, TOKEN_PATTERNS } from "./mask.js";

/** Characters of context printed on each side of the first masked match. */
export const CONTEXT_CHARS = 60;

export interface SecretHit {
  /** Path relative to the scanned folder. */
  file: string;
  line: number;
  /** The line around the match, masked: the token itself is never printed. */
  snippet: string;
}

/** True when `line` contains a token pattern (fresh regexes, so a global pattern's `lastIndex` never leaks). */
export function hasToken(line: string): boolean {
  return TOKEN_PATTERNS.some((p) => new RegExp(p.source, p.flags.replace("g", "")).test(line));
}

/** The masked line, clipped around its first mask. Patterns only: masking never depends on the environment here. */
export function maskedSnippet(line: string): string {
  const masked = mask(line, {});
  const at = Math.max(0, masked.indexOf(MASK));
  const start = Math.max(0, at - CONTEXT_CHARS);
  const end = Math.min(masked.length, at + MASK.length + CONTEXT_CHARS);
  return `${start > 0 ? "…" : ""}${masked.slice(start, end)}${end < masked.length ? "…" : ""}`;
}

/** Every file under `dir`, recursively, sorted. */
export function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(path));
    else if (entry.isFile()) out.push(path);
  }
  return out.sort((a, b) => a.localeCompare(b));
}

/** Hits in one file's text. */
export function scanText(file: string, text: string): SecretHit[] {
  const hits: SecretHit[] = [];
  text.split("\n").forEach((line, i) => {
    if (hasToken(line)) hits.push({ file, line: i + 1, snippet: maskedSnippet(line) });
  });
  return hits;
}

/** Scan every file under `dir`. */
export function scanDir(dir: string): SecretHit[] {
  return listFiles(dir).flatMap((path) => scanText(relative(dir, path), readFileSync(path, "utf8")));
}

/** Print each hit as `file:line: snippet` and return the exit code (1 when anything was found). */
export function runSecretScan(dir: string, out: (line: string) => void): number {
  if (!existsSync(dir)) {
    out(`secret-scan: ${dir} does not exist; nothing to scan.`);
    return 0;
  }
  const hits = scanDir(dir);
  for (const h of hits) out(`${join(dir, h.file)}:${h.line}: ${h.snippet}`);
  out(hits.length === 0 ? `secret-scan: no token-like strings under ${dir}.` : `secret-scan: ${hits.length} token-like string(s) found.`);
  return hits.length === 0 ? 0 : 1;
}
