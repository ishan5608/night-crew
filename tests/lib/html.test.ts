import { expect, it } from "vitest";
import { COLOURS, escapeHtml } from "../../src/lib/html.js";

it("escapes markup and quotes", () => {
  expect(escapeHtml(`<a href="x">'&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
});

it("has plain hex colours", () => {
  for (const c of Object.values(COLOURS)) expect(c).toMatch(/^#[0-9a-f]{6}$/);
});
