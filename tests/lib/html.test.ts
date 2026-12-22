import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import * as html from "../../src/lib/html.js";

it("escapes markup and quotes", () => {
  expect(html.escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
});

it("has no colours of its own any more: the pages take theirs from theme.ts", () => {
  expect(Object.keys(html)).toEqual(["escapeHtml"]);
  const src = join(import.meta.dirname, "..", "..", "src");
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
  expect(files.filter((f) => readFileSync(join(src, f), "utf8").includes("COLOURS"))).toEqual([]);
});
