/** State files: atomic JSON writes, the work-item store with its state machine, and the crew state. */
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { nowIso } from "./time.js";
import { FINAL_STATES, type CrewState, type ItemKind, type ItemState, type WorkItem } from "./types.js";

/** Write JSON to `<path>.tmp-<pid>` in the same folder, flush it, then rename it over `path`. */
export function writeJsonAtomic(path: string, data: unknown): void {
  writeTextAtomic(path, `${JSON.stringify(data, null, 2)}\n`);
}

/** Write text to `<path>.tmp-<pid>` in the same folder, flush it, then rename it over `path`. */
export function writeTextAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Read JSON from exactly `path` (stray `.tmp-` files are never read). Missing file → `fallback`. */
export function readJson<T>(path: string, fallback: T): T {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return fallback;
    throw err;
  }
  return JSON.parse(text) as T;
}

// ---- state machine (SPEC section 6) ----

/** Failure arrows shared by every step that follows the attempt rules (SPEC 5.3). */
const ATTEMPT_RULES: ItemState[] = ["PLANNED", "SKIPPED"];

export const ALLOWED_TRANSITIONS: Readonly<Record<ItemState, readonly ItemState[]>> = {
  QUEUED: ["PLANNED", "SKIPPED"],
  PLANNED: ["BRANCHED", "FIXED", ...ATTEMPT_RULES],
  BRANCHED: ["FIXED", "NEEDS_PERSON", ...ATTEMPT_RULES],
  FIXED: ["TESTED", ...ATTEMPT_RULES],
  TESTED: ["PR_OPEN", "MERGED", ...ATTEMPT_RULES],
  PR_OPEN: ["GATE_PASSED", "MERGED", "REWORK", "SKIPPED", "NEEDS_PERSON"],
  REWORK: ["FIXED", "SKIPPED"],
  GATE_PASSED: ["MERGED", "REWORK", "SKIPPED"],
  MERGED: ["VERIFIED"],
  VERIFIED: [],
  SKIPPED: [],
  NEEDS_PERSON: [],
};

/** The last attempt ended in a hand-over to a person. The flag alone isn't enough: a requeued copy can still carry it. */
export function personHasDecided(item: WorkItem, maxAttempts: number): boolean {
  return item.personDecides === true && item.attempts >= maxAttempts;
}

/** The number of the attempt under way; a hand-over belongs to the last attempt, which `attempts` already counts. */
export function attemptNumber(item: WorkItem, maxAttempts: number): number {
  return personHasDecided(item, maxAttempts) ? item.attempts : item.attempts + 1;
}

/** Progress order used by the reconciler to decide what "forward" means. */
const RANK: Readonly<Record<ItemState, number>> = {
  QUEUED: 0,
  PLANNED: 1,
  BRANCHED: 2,
  FIXED: 3,
  TESTED: 4,
  PR_OPEN: 5,
  REWORK: 5,
  GATE_PASSED: 6,
  MERGED: 7,
  VERIFIED: 8,
  SKIPPED: 9,
  NEEDS_PERSON: 9,
};

export function isAllowedTransition(from: ItemState, to: ItemState, reconcile = false): boolean {
  if (ALLOWED_TRANSITIONS[from].includes(to)) return true;
  if (!reconcile || from === "MERGED" || FINAL_STATES.includes(from)) return false;
  return RANK[to] > RANK[from];
}

export class InvalidTransitionError extends Error {
  constructor(
    readonly itemId: string,
    readonly from: ItemState,
    readonly to: ItemState,
  ) {
    super(`${itemId}: transition ${from} → ${to} is not allowed`);
    this.name = "InvalidTransitionError";
  }
}

export class UnknownItemError extends Error {
  constructor(readonly itemId: string) {
    super(`unknown item ${itemId}`);
    this.name = "UnknownItemError";
  }
}

export type ItemFilter =
  | { state?: ItemState | ItemState[]; kind?: ItemKind | ItemKind[] }
  | ((item: WorkItem) => boolean);

function matchesOne<T>(value: T, want: T | T[] | undefined): boolean {
  if (want === undefined) return true;
  return Array.isArray(want) ? want.includes(value) : value === want;
}

function matches(item: WorkItem, filter: ItemFilter | undefined): boolean {
  if (filter === undefined) return true;
  if (typeof filter === "function") return filter(item);
  return matchesOne(item.state, filter.state) && matchesOne(item.kind, filter.kind);
}

interface ItemsFile {
  items: WorkItem[];
}

/** `state/items.json`: `{ items: WorkItem[] }`. Every change is saved atomically at once. */
export class ItemStore {
  private items: WorkItem[] = [];

  constructor(
    readonly path: string,
    private readonly tz?: string,
  ) {}

  load(): this {
    this.items = readJson<ItemsFile>(this.path, { items: [] }).items;
    return this;
  }

  get(id: string): WorkItem | undefined {
    return this.items.find((item) => item.id === id);
  }

  list(filter?: ItemFilter): WorkItem[] {
    return this.items.filter((item) => matches(item, filter));
  }

  /** Insert a new item or replace the one with the same id; sets `updatedAt` and saves. */
  upsert(item: WorkItem): WorkItem {
    const stored: WorkItem = { ...item, updatedAt: nowIso(this.tz) };
    const index = this.items.findIndex((existing) => existing.id === item.id);
    if (index === -1) this.items.push(stored);
    else this.items[index] = stored;
    this.save();
    return stored;
  }

  /** Move an item to `to`, appending to its history. Throws on a move SPEC section 6 doesn't allow. */
  transition(id: string, to: ItemState, note?: string, opts: { reconcile?: boolean } = {}): WorkItem {
    const item = this.get(id);
    if (!item) throw new UnknownItemError(id);
    const reconcile = opts.reconcile ?? false;
    if (!isAllowedTransition(item.state, to, reconcile)) throw new InvalidTransitionError(id, item.state, to);
    const ts = nowIso(this.tz);
    const fullNote = reconcile ? `reconciled:${note === undefined ? "" : ` ${note}`}` : note;
    const entry: WorkItem["history"][number] = { ts, from: item.state, to };
    if (fullNote !== undefined) entry.note = fullNote;
    item.history.push(entry);
    item.state = to;
    item.updatedAt = ts;
    this.save();
    return item;
  }

  private save(): void {
    writeJsonAtomic(this.path, { items: this.items } satisfies ItemsFile);
  }
}

/** `state/crew.json`: the `CrewState` of the current or last run. */
export class CrewStateStore {
  constructor(readonly path: string) {}

  load(): CrewState | undefined {
    return readJson<CrewState | undefined>(this.path, undefined);
  }

  save(state: CrewState): CrewState {
    writeJsonAtomic(this.path, state);
    return state;
  }

  /** Merge `patch` into the saved state and save it. Throws if there is no saved state. */
  update(patch: Partial<CrewState>): CrewState {
    const current = this.load();
    if (!current) throw new Error(`no crew state at ${this.path}`);
    return this.save({ ...current, ...patch });
  }
}
