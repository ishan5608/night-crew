import { describe, expect, it } from "vitest";
import { BASE_CSS, keyHtml, panelHtml, statusBarHtml, THEME } from "../../src/lib/theme.js";

describe("the shared look", () => {
  it("has plain hex colours and loads nothing from outside", () => {
    for (const c of Object.values(THEME)) expect(c).toMatch(/^#[0-9A-F]{6}$/);
    expect(BASE_CSS).not.toMatch(/@import|url\(|gradient|shadow/);
  });

  it("puts a panel's title in its border and escapes it", () => {
    expect(panelHtml({ id: "log", title: "<log>", body: "<p>x</p>" })).toBe(
      '<section class="panel" id="log" aria-label="&lt;log&gt;"><h2 id="log-title">&lt;log&gt;</h2><p>x</p></section>',
    );
    expect(panelHtml({ id: "log", title: "log", label: "Events", body: "" })).toContain('aria-label="Events"');
  });

  it("writes a key like [space]", () => {
    expect(keyHtml("space")).toBe("<kbd>[space]</kbd>");
    expect(keyHtml("<")).toBe("<kbd>[&lt;]</kbd>");
  });

  it("links the windows and marks the current one", () => {
    const bar = statusBarHtml([{ name: "2:replay", href: "a.html", current: true }, { name: "4:log", href: 'run.log"' }], "1 < 2");
    expect(bar).toContain('<a href="a.html" aria-current="page">2:replay*</a><a href="run.log&quot;">4:log</a>');
    expect(bar).toContain('<span class="status-text">1 &lt; 2</span>');
  });
});
