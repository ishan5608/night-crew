/** Hides secrets in text before it reaches any log (SPEC section 10, Secrets row). */
import type { WorkItem } from "./types.js";

const SECRET_NAME = /TOKEN|KEY|SECRET|WEBHOOK/i;

/** Values shorter than this are not masked: masking "1" or "yes" everywhere would wreck the logs. */
export const MIN_SECRET_LENGTH = 4;

export const TOKEN_PATTERNS: readonly RegExp[] = [
  /sq[pua]_[A-Za-z0-9]{20,}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /sk-[A-Za-z0-9_-]{20,}/g,
  /AIza[0-9A-Za-z_-]{30,}/g,
];

export const MASK = "***";

function secretValues(env: NodeJS.ProcessEnv): string[] {
  const values = Object.entries(env)
    .filter(([name, value]) => SECRET_NAME.test(name) && value !== undefined && value.length >= MIN_SECRET_LENGTH)
    .map(([, value]) => value as string);
  // Longest first, so a secret that contains another is replaced whole.
  return [...new Set(values)].sort((a, b) => b.length - a.length);
}

/**
 * The items with their free texts masked. Pages for people cut and escape these texts, after which a secret could no
 * longer be recognised whole.
 */
export function maskItems(items: readonly WorkItem[], env: NodeJS.ProcessEnv = process.env): WorkItem[] {
  const hide = (text: string | undefined): string | undefined => (text === undefined ? undefined : mask(text, env));
  return items.map((i) => ({
    ...i,
    title: mask(i.title, env),
    message: hide(i.message),
    lastFailure: hide(i.lastFailure),
    skipReason: hide(i.skipReason),
    needsPersonReason: hide(i.needsPersonReason),
  }));
}

/** Replace secret env values and known token shapes in `text` with `***`. */
export function mask(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text;
  for (const value of secretValues(env)) out = out.split(value).join(MASK);
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, MASK);
  return out;
}
