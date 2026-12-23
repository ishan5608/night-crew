/**
 * The morning report page's own script. `renderHtml` (`src/agents/reporthtml.ts`) copies the source of every function in
 * `REPORT_PAGE_FUNCTIONS` into the page, as the replay does, so the page and the tests run the same code. That is why
 * each one is a plain function declaration that uses only its arguments and the other functions here: no imports, no
 * module constants.
 *
 * What the reader decided is kept in `Choices`, and the page is always drawn again from it and from the filter, never
 * from the picture before.
 */

/** `api`: a merged fix changed the public API. `dispute`: Tirion and the Verifier disagree. `saidno`: SonarQube or a check said no. */
export type CaseKind = "api" | "dispute" | "saidno" | "person";

/** A row of `your turn`. */
export interface CaseRow {
  id: string;
  kind: CaseKind;
}

/** A row of the merged list, with what the filter looks at. */
export interface MergedRow {
  id: string;
  /** What changed, as plain text. */
  text: string;
  rule: string;
  pr: number | null;
  /** `02:14`, or empty when the merge time isn't known. */
  time: string;
  /** `02`, the hour of `time`. */
  hour: string;
}

export interface ReportData {
  runId: string;
  cases: CaseRow[];
  merged: MergedRow[];
  /** The rules of the rule buttons, in their order: button `rule-<i>`. */
  rules: string[];
  /** The hours of the hour lines, in their order: button `hour-<i>`. */
  hours: string[];
}

/** Item id → the index of its chosen choice, 0 or 1. */
export type Choices = Record<string, number>;

export interface Filter {
  text: string;
  rule?: string;
  hour?: string;
  /** `Show all` was pressed. */
  all: boolean;
}

/** Without a filter, the merged list shows this many rows until `Show all`. */
export function firstRows(): number {
  return 10;
}

export function choicesOf(kind: CaseKind): string[] {
  if (kind === "api") return ["Put the old name back", "Release as a breaking change"];
  if (kind === "dispute") return ["Tirion is right: try again", "The Verifier is right: leave it"];
  if (kind === "saidno") return ["Try again", "I'll fix it by hand"];
  return ["Try again", "I'll look at it"];
}

/** The choice gives the crew another try, so its id goes into the command. */
export function triesAgain(kind: CaseKind, choice: number | undefined): boolean {
  return kind !== "api" && choice === 0;
}

/** How a choice that isn't another try is told in the handover. */
export function handoverLabel(kind: CaseKind, choice: number): string {
  if (kind === "api") return choice === 0 ? "Put the old name back" : "Release as a breaking change";
  if (kind === "dispute") return "The Verifier is right";
  return kind === "saidno" ? "By hand" : "You look at it";
}

// ---- what was decided ----

export function storageKey(runId: string): string {
  return `night-crew:report:${runId}`;
}

/** The page's storage; null when the browser doesn't allow it. */
export function storageOf(win: Window): Storage | null {
  try {
    return win.localStorage ?? null;
  } catch {
    return null;
  }
}

/** The saved choices of this run, only for its own rows and only 0 or 1; nothing when storage is missing or broken. */
export function readChoices(storage: Pick<Storage, "getItem"> | null, data: Pick<ReportData, "runId" | "cases">): Choices {
  let saved: unknown;
  try {
    saved = JSON.parse(storage?.getItem(storageKey(data.runId)) ?? "{}");
  } catch {
    return {};
  }
  const out: Choices = {};
  if (typeof saved !== "object" || saved === null) return out;
  for (const c of data.cases) {
    const n = (saved as Record<string, unknown>)[c.id];
    if (n === 0 || n === 1) out[c.id] = n;
  }
  return out;
}

/** True when it was saved. */
export function saveChoices(storage: Pick<Storage, "setItem"> | null, runId: string, choices: Choices): boolean {
  if (storage === null) return false;
  try {
    storage.setItem(storageKey(runId), JSON.stringify(choices));
    return true;
  } catch {
    return false;
  }
}

export function decidedCount(cases: readonly CaseRow[], choices: Choices): number {
  return cases.filter((c) => choices[c.id] !== undefined).length;
}

/** `███░░░░░░░` for 3 of 10. */
export function progressBar(decided: number, total: number, width: number): string {
  const full = total === 0 ? width : Math.round((decided / total) * width);
  return "█".repeat(full) + "░".repeat(width - full);
}

/** The title's words; on a phone they are all of it, so that it stays on one line in the border. */
export function progressWords(decided: number, total: number): string {
  return total === 0 ? "your turn ─ nothing needs you" : `your turn ─ ${decided} of ${total} decided`;
}

/** The title's bar, after its words; empty when nothing needs deciding. */
export function progressTail(decided: number, total: number): string {
  return total === 0 ? "" : ` ${progressBar(decided, total, 10)}`;
}

export function progressTitle(decided: number, total: number): string {
  return progressWords(decided, total) + progressTail(decided, total);
}

/** Without a filter, the rule chips show this many until `+N more`. */
export function firstRules(): number {
  return 6;
}

/** The text of the button that shows the other rule chips; empty when there are none. */
export function moreRulesText(total: number): string {
  return total > firstRules() ? `+${total - firstRules()} more` : "";
}

/** The status bar's text at the right. */
export function decidedText(decided: number, total: number): string {
  return total === 0 ? "nothing to decide" : `${decided} of ${total} decided`;
}

/** The ids to give another try, in the order of the rows. */
export function requeueIds(cases: readonly CaseRow[], choices: Choices): string[] {
  return cases.filter((c) => triesAgain(c.kind, choices[c.id])).map((c) => c.id);
}

export function commandText(ids: readonly string[]): string {
  return ids.length === 0 ? "" : `npm run requeue -- ${ids.join(" ")}`;
}

/** What else was decided, in words: `By hand: NC-072. Put the old name back: NC-013.` */
export function handoverWords(cases: readonly CaseRow[], choices: Choices): string {
  const order = ["By hand", "You look at it", "The Verifier is right", "Put the old name back", "Release as a breaking change"];
  const ids: Record<string, string[]> = {};
  for (const c of cases) {
    const choice = choices[c.id];
    if (choice === undefined || triesAgain(c.kind, choice)) continue;
    const label = handoverLabel(c.kind, choice);
    ids[label] = [...(ids[label] ?? []), c.id];
  }
  return order.flatMap((label) => (ids[label] === undefined ? [] : [`${label}: ${ids[label].join(", ")}.`])).join(" ");
}

/** The handover's last line. */
export function handoverEnd(decided: number, total: number): string {
  if (total === 0) return "Nothing needs you. Go get a coffee.";
  if (decided === total) return "All decided. Go get a coffee.";
  return decided === 0 ? "Decide each row above; the command to paste shows up here." : "";
}

/** The next row without a choice after `from`, going round; -1 when every row has one. */
export function nextOpen(cases: readonly CaseRow[], choices: Choices, from: number): number {
  for (let step = 1; step <= cases.length; step++) {
    const i = (from + step) % cases.length;
    const c = cases[i];
    if (c !== undefined && choices[c.id] === undefined) return i;
  }
  return -1;
}

// ---- the merged list ----

/** `97`, `#97`, `pr 97` or `PR #97` as 97. */
export function prOf(query: string): number | undefined {
  let q = query.trim().toLowerCase();
  if (q.startsWith("pr")) q = q.slice(2).trimStart();
  if (q.startsWith("#")) q = q.slice(1);
  return q !== "" && [...q].every((c) => c >= "0" && c <= "9") ? Number(q) : undefined;
}

export function isFiltered(filter: Filter): boolean {
  return filter.text.trim() !== "" || filter.rule !== undefined || filter.hour !== undefined;
}

/** All parts of the filter hold: the text is in the id, what changed or the rule, or it names the PR. */
export function mergedMatches(row: MergedRow, filter: Filter): boolean {
  if (filter.rule !== undefined && row.rule !== filter.rule) return false;
  if (filter.hour !== undefined && row.hour !== filter.hour) return false;
  const q = filter.text.trim().toLowerCase();
  if (q === "" || (row.pr !== null && prOf(q) === row.pr)) return true;
  return [row.id, row.text, row.rule].some((s) => s.toLowerCase().includes(q));
}

/** The indexes of the rows that match; without a filter the first ones, until `Show all`. */
export function shownRows(rows: readonly MergedRow[], filter: Filter): number[] {
  const matches = rows.flatMap((r, i) => (mergedMatches(r, filter) ? [i] : []));
  return isFiltered(filter) || filter.all ? matches : matches.slice(0, firstRows());
}

/** `12 of 44` while a filter is on. */
export function countText(matches: number, total: number, filtered: boolean): string {
  return filtered ? `${matches} of ${total}` : "";
}

// ---- drawing ----

export interface ReportPage {
  doc: Document;
  win: Window;
  data: ReportData;
  choices: Choices;
  filter: Filter;
  storage: Storage | null;
}

export function putText(doc: Document, id: string, text: string): void {
  const el = doc.getElementById(id);
  if (el !== null && el.textContent !== text) el.textContent = text;
}

export function putHidden(doc: Document, id: string, hidden: boolean): void {
  const el = doc.getElementById(id);
  if (el !== null) el.hidden = hidden;
}

/** A row's mark, `✓` once decided, and its choices as chosen. */
export function drawCase(page: ReportPage, i: number): void {
  const { doc, data, choices } = page;
  const c = data.cases[i];
  const row = doc.getElementById(`case-${i}`);
  if (c === undefined || row === null) return;
  const choice = choices[c.id];
  row.setAttribute("data-decided", choice === undefined ? "no" : "yes");
  putText(doc, `case-mark-${i}`, choice === undefined ? (row.getAttribute("data-mark") ?? "") : "✓");
  for (const n of [0, 1]) {
    const radio = doc.getElementById(`choice-${i}-${n}`) as HTMLInputElement | null;
    if (radio !== null) radio.checked = choice === n;
  }
  putHidden(doc, `undo-${i}`, choice === undefined);
}

export function drawTurn(page: ReportPage): void {
  const { doc, data, choices } = page;
  const total = data.cases.length;
  const decided = decidedCount(data.cases, choices);
  data.cases.forEach((_, i) => drawCase(page, i));
  putText(doc, "turn-words", progressWords(decided, total));
  putText(doc, "turn-bar", progressTail(decided, total));
  const status = doc.querySelector(".status-text");
  if (status !== null) status.textContent = decidedText(decided, total);
  const command = commandText(requeueIds(data.cases, choices));
  putText(doc, "cmd", command);
  putHidden(doc, "handover-cmd", command === "");
  putText(doc, "handover-words", handoverWords(data.cases, choices));
  putText(doc, "handover-end", handoverEnd(decided, total));
}

export function drawMerged(page: ReportPage): void {
  const { doc, data, filter } = page;
  const shown = new Set(shownRows(data.merged, filter));
  const filtered = isFiltered(filter);
  const total = data.merged.length;
  data.merged.forEach((_, i) => putHidden(doc, `m-${i}`, !shown.has(i)));
  putText(doc, "merged-count", countText(shown.size, total, filtered));
  putHidden(doc, "merged-empty", !filtered || shown.size > 0);
  putHidden(doc, "clear", !filtered);
  putHidden(doc, "show-all", filtered || filter.all || total <= firstRows());
  data.rules.forEach((rule, i) => doc.getElementById(`rule-${i}`)?.setAttribute("aria-pressed", String(filter.rule === rule)));
  data.hours.forEach((hour, i) => doc.getElementById(`hour-${i}`)?.setAttribute("aria-pressed", String(filter.hour === hour)));
}

// ---- what the reader does ----

export function setOpen(page: ReportPage, i: number, open: boolean): void {
  putHidden(page.doc, `case-body-${i}`, !open);
  page.doc.getElementById(`case-head-${i}`)?.setAttribute("aria-expanded", String(open));
}

export function toggleCase(page: ReportPage, i: number): void {
  setOpen(page, i, page.doc.getElementById(`case-body-${i}`)?.hidden === true);
}

/** Keep the choice, close the row, and open the next one without a choice. */
export function choose(page: ReportPage, i: number, n: number): void {
  const c = page.data.cases[i];
  if (c === undefined) return;
  page.choices[c.id] = n;
  saveChoices(page.storage, page.data.runId, page.choices);
  drawTurn(page);
  const next = nextOpen(page.data.cases, page.choices, i);
  if (next === -1) {
    page.doc.getElementById("handover")?.focus();
    return;
  }
  setOpen(page, i, false);
  setOpen(page, next, true);
  page.doc.getElementById(`case-head-${next}`)?.focus();
}

export function undo(page: ReportPage, i: number): void {
  const c = page.data.cases[i];
  if (c === undefined) return;
  delete page.choices[c.id];
  saveChoices(page.storage, page.data.runId, page.choices);
  drawTurn(page);
  page.doc.getElementById(`choice-${i}-0`)?.focus();
}

/** When the page may not copy: the command is selected, ready for Ctrl+C. */
export function selectCommand(page: ReportPage): void {
  const el = page.doc.getElementById("cmd");
  if (el !== null) page.win.getSelection()?.selectAllChildren(el);
  putText(page.doc, "copy-note", "Copying isn't allowed here. The command is selected: press Ctrl+C.");
}

export function copyCommand(page: ReportPage): void {
  const text = commandText(requeueIds(page.data.cases, page.choices));
  if (text === "") return;
  const clipboard = page.win.navigator?.clipboard;
  if (clipboard === undefined) {
    selectCommand(page);
    return;
  }
  clipboard.writeText(text).then(
    () => {
      putText(page.doc, "copy-text", "Copied");
      putText(page.doc, "copy-note", "");
      page.win.setTimeout(() => putText(page.doc, "copy-text", "Copy command"), 2000);
    },
    () => selectCommand(page),
  );
}

export function filterBy(page: ReportPage, part: "rule" | "hour", value: string | undefined): void {
  const { filter } = page;
  if (value === undefined || filter[part] === value) delete filter[part];
  else filter[part] = value;
  drawMerged(page);
}

/** `+N more`: every rule chip shows, and the focus goes to the first one that was hidden. */
export function showAllRules(page: ReportPage): void {
  page.doc.getElementById("rules")?.setAttribute("data-all", "yes");
  putHidden(page.doc, "rules-more", true);
  page.doc.getElementById(`rule-${firstRules()}`)?.focus();
}

export function clearFilter(page: ReportPage): void {
  page.filter = { text: "", all: page.filter.all };
  const input = page.doc.getElementById("filter-input") as HTMLInputElement | null;
  if (input !== null) input.value = "";
  drawMerged(page);
}

/** The row of `your turn` that has the focus, or -1. */
export function focusedCase(page: ReportPage): number {
  const id = page.doc.activeElement?.id ?? "";
  return id.startsWith("case-head-") ? Number(id.slice("case-head-".length)) : -1;
}

export function moveCase(page: ReportPage, step: number): void {
  const total = page.data.cases.length;
  if (total === 0) return;
  const at = focusedCase(page);
  const to = at === -1 ? (step > 0 ? 0 : total - 1) : Math.max(0, Math.min(total - 1, at + step));
  page.doc.getElementById(`case-head-${to}`)?.focus();
}

/** The status bar's link `<digit>:name`. */
export function openWindow(page: ReportPage, digit: string): void {
  const links = [...page.doc.querySelectorAll<HTMLAnchorElement>(".status a")];
  links.find((a) => (a.textContent ?? "").startsWith(`${digit}:`))?.click();
}

export function toggleReportKeys(page: ReportPage): void {
  const box = page.doc.getElementById("keys-box") as HTMLDialogElement | null;
  if (box === null) return;
  if (box.open) box.close();
  else box.showModal();
}

export function reportAction(key: string): string | undefined {
  const keys: Record<string, string> = { j: "down", ArrowDown: "down", k: "up", ArrowUp: "up", "/": "find", c: "copy", "?": "keys" };
  return keys[key] ?? (key.length === 1 && key >= "1" && key <= "6" ? `window ${key}` : undefined);
}

/** Keys that belong to the browser or to what has the focus: shortcuts, typing, a button's space bar, a choice's arrows. */
export function reportKeyTaken(e: KeyboardEvent): boolean {
  if (e.ctrlKey || e.metaKey || e.altKey) return true;
  const { tagName, id } = (e.target ?? {}) as HTMLInputElement;
  // Arrows move between rows only from a row; elsewhere they scroll the page.
  if (e.key.startsWith("Arrow") && !(id ?? "").startsWith("case-head-")) return true;
  return tagName === "INPUT" || tagName === "TEXTAREA";
}

export function reportAct(page: ReportPage, action: string): void {
  const actions: Record<string, () => void> = {
    down: () => moveCase(page, 1),
    up: () => moveCase(page, -1),
    find: () => page.doc.getElementById("filter-input")?.focus(),
    copy: () => copyCommand(page),
    keys: () => toggleReportKeys(page),
  };
  const run = actions[action];
  if (run !== undefined) run();
  else openWindow(page, action.slice("window ".length));
}

export function onReportKey(page: ReportPage, e: KeyboardEvent): void {
  const action = reportAction(e.key);
  if (action === undefined || reportKeyTaken(e)) return;
  // The dialog closes itself on Escape; behind it nothing moves.
  if ((page.doc.getElementById("keys-box") as HTMLDialogElement | null)?.open === true && action !== "keys") return;
  e.preventDefault();
  reportAct(page, action);
}

export function wireCases(page: ReportPage): void {
  const { doc, data } = page;
  data.cases.forEach((_, i) => {
    doc.getElementById(`case-head-${i}`)?.addEventListener("click", () => toggleCase(page, i));
    doc.getElementById(`undo-${i}`)?.addEventListener("click", () => undo(page, i));
    for (const n of [0, 1]) doc.getElementById(`choice-${i}-${n}`)?.addEventListener("change", () => choose(page, i, n));
  });
  doc.getElementById("copy")?.addEventListener("click", () => copyCommand(page));
}

export function wireMerged(page: ReportPage): void {
  const { doc, data } = page;
  const input = doc.getElementById("filter-input") as HTMLInputElement | null;
  input?.addEventListener("input", () => {
    page.filter.text = input.value;
    drawMerged(page);
  });
  input?.addEventListener("keydown", (e) => {
    if (e.key === "Escape") clearFilter(page);
  });
  data.rules.forEach((rule, i) => doc.getElementById(`rule-${i}`)?.addEventListener("click", () => filterBy(page, "rule", rule)));
  data.hours.forEach((hour, i) => doc.getElementById(`hour-${i}`)?.addEventListener("click", () => filterBy(page, "hour", hour)));
  doc.getElementById("clear")?.addEventListener("click", () => clearFilter(page));
  doc.getElementById("rules-more")?.addEventListener("click", () => showAllRules(page));
  doc.getElementById("show-all")?.addEventListener("click", () => {
    page.filter.all = true;
    drawMerged(page);
  });
}

/** Opens the first row without a choice and closes the others; the page without JavaScript shows them all open. */
export function startReport(doc: Document, win: Window): void {
  const data = JSON.parse(doc.getElementById("data")?.textContent ?? "") as ReportData;
  const storage = storageOf(win);
  const page: ReportPage = { doc, win, data, choices: readChoices(storage, data), filter: { text: "", all: false }, storage };
  doc.documentElement.setAttribute("data-js", "yes");
  const all = doc.getElementById("merged-all") as HTMLDetailsElement | null;
  if (all !== null) all.open = true;
  const first = nextOpen(data.cases, page.choices, data.cases.length - 1);
  data.cases.forEach((_, i) => setOpen(page, i, i === first));
  wireCases(page);
  wireMerged(page);
  doc.getElementById("keys")?.addEventListener("click", () => toggleReportKeys(page));
  doc.getElementById("keys-close")?.addEventListener("click", () => toggleReportKeys(page));
  doc.addEventListener("keydown", (e) => onReportKey(page, e));
  drawTurn(page);
  drawMerged(page);
}

export const REPORT_PAGE_FUNCTIONS = [
  firstRows,
  choicesOf,
  triesAgain,
  handoverLabel,
  storageKey,
  storageOf,
  readChoices,
  saveChoices,
  decidedCount,
  progressBar,
  progressWords,
  progressTail,
  progressTitle,
  firstRules,
  moreRulesText,
  decidedText,
  requeueIds,
  commandText,
  handoverWords,
  handoverEnd,
  nextOpen,
  prOf,
  isFiltered,
  mergedMatches,
  shownRows,
  countText,
  putText,
  putHidden,
  drawCase,
  drawTurn,
  drawMerged,
  setOpen,
  toggleCase,
  choose,
  undo,
  selectCommand,
  copyCommand,
  filterBy,
  showAllRules,
  clearFilter,
  focusedCase,
  moveCase,
  openWindow,
  toggleReportKeys,
  reportAction,
  reportKeyTaken,
  reportAct,
  onReportKey,
  wireCases,
  wireMerged,
  startReport,
];
