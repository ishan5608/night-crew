import { describe, expect, it } from "vitest";
import { hms, localDate, minutesBetween, nowIso, systemTimeZone } from "../../src/lib/time.js";

describe("time", () => {
  const instant = new Date("2026-12-20T21:42:40.789Z");

  it("formats with the zone's offset", () => {
    expect(nowIso("Asia/Kolkata", instant)).toBe("2026-12-21T03:12:40+05:30");
    expect(nowIso("UTC", instant)).toBe("2026-12-20T21:42:40+00:00");
    expect(nowIso("America/New_York", instant)).toBe("2026-12-20T16:42:40-05:00");
  });

  it("defaults to the system zone and the current time", () => {
    expect(systemTimeZone()).toBeTruthy();
    expect(nowIso()).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
    const iso = nowIso("Asia/Kolkata");
    expect(Math.abs(minutesBetween(iso, new Date().toISOString()))).toBeLessThan(1);
  });

  it("extracts local time and date", () => {
    expect(hms("2026-12-21T03:12:40+05:30")).toBe("03:12:40");
    expect(localDate("2026-12-21T03:12:40+05:30")).toBe("2026-12-21");
    expect(() => hms("yesterday")).toThrow("not an ISO 8601");
  });

  it("measures minutes between timestamps", () => {
    expect(minutesBetween("2026-12-21T03:12:58+05:30", "2026-12-21T03:14:28+05:30")).toBe(1.5);
    expect(minutesBetween("2026-12-21T03:00:00+05:30", "2026-12-20T21:00:00+00:00")).toBe(-30);
    expect(() => minutesBetween("x", "2026-12-21T03:00:00+05:30")).toThrow("invalid timestamp");
  });
});
