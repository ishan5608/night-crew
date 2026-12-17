/** Time helpers. Every timestamp is ISO 8601 with the local offset, e.g. `2026-12-21T03:12:40+05:30`. */

const ISO_LOCAL = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/;

/** The system's IANA zone, used when no zone is given. */
export function systemTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}

function zoneParts(date: Date, tz: string): Record<string, number> {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const out: Record<string, number> = {};
  for (const part of fmt.formatToParts(date)) {
    if (part.type !== "literal") out[part.type] = Number(part.value);
  }
  return out;
}

function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  return `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** Current (or given) time as ISO 8601 in zone `tz`, with that zone's offset. */
export function nowIso(tz: string = systemTimeZone(), date: Date = new Date()): string {
  const p = zoneParts(date, tz);
  const year = p.year ?? 0;
  const month = p.month ?? 1;
  const day = p.day ?? 1;
  const hour = p.hour ?? 0;
  const minute = p.minute ?? 0;
  const second = p.second ?? 0;
  const asUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const wholeSeconds = Math.floor(date.getTime() / 1000) * 1000;
  const offsetMinutes = Math.round((asUtc - wholeSeconds) / 60_000);
  return (
    `${pad(year, 4)}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}` +
    formatOffset(offsetMinutes)
  );
}

function localParts(iso: string): [string, string] {
  const m = ISO_LOCAL.exec(iso);
  if (!m?.[1] || !m[2]) throw new Error(`not an ISO 8601 timestamp: ${iso}`);
  return [m[1], m[2]];
}

/** `HH:MM:SS` of an ISO timestamp, in the timestamp's own (local) offset. */
export function hms(iso: string): string {
  return localParts(iso)[1];
}

/** `YYYY-MM-DD` of an ISO timestamp, in the timestamp's own (local) offset. */
export function localDate(iso: string): string {
  return localParts(iso)[0];
}

/** Minutes from `a` to `b` (negative when `b` is earlier). */
export function minutesBetween(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isNaN(ta) || Number.isNaN(tb)) throw new Error(`invalid timestamp: ${a} / ${b}`);
  return (tb - ta) / 60_000;
}
