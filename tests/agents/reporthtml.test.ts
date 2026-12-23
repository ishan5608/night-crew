import { describe, expect, it } from "vitest";
import { templateWords, type Facts } from "../../src/agents/reporter.js";
import {
  BAR_PER_MERGE, casesOf, findingOf, KIND_WORDS, mergedRows, numbersHtml, renderHtml, reportData, ruleHtml, RULE_WORDS, shortText, textHtml, turnWords,
} from "../../src/agents/reporthtml.js";
import { PAGE_CSP } from "../../src/lib/replay.js";
import { caseFacts, DISPUTED, fixtureFacts, merged } from "../fixtures/report.js";

const page = (f: Facts, opts: Parameters<typeof renderHtml>[2] = {}): string => renderHtml(f, templateWords(f), opts);
/** The page's body without its script and data, where the markup is. */
const markup = (html: string): string => html.split("<body>")[1]?.split('<script type="application/json"')[0] ?? "";

describe("the top of the page", () => {
  it("names the page and the night, with the run line in slate", () => {
    const html = page(fixtureFacts());
    expect(html).toContain('<h1>night-crew report <span class="quiet">· night of Dec 20 to 21</span></h1><p class="quiet">Ran 21:58 to 01:30');
    expect(page({ ...fixtureFacts(), dryRun: true })).toContain("· night of Dec 20 to 21 · dry run</span>");
  });

  it("shows the whole greeting as the large lead, then your turn pointing at the first row, and one row of numbers without boxes", () => {
    const html = page(fixtureFacts());
    expect(html).toMatch(/<p class="hello">Good morning\. While you slept, the crew merged 4 fixes[^<]*<\/p><p><b>Your turn:<\/b>/);
    expect(html).toContain("<p><b>Your turn:</b> 1 item needs a person, 1 item didn&#39;t make it, and 1 item is still in flight. Start with the first one.</p>");
    expect(turnWords("2 items didn't make it. Start with the first table.")).toBe("2 items didn't make it. Start with the first one.");
    expect(turnWords("Nothing needs you. Go get a coffee.")).toBe("Nothing needs you. Go get a coffee.");
    expect(numbersHtml(fixtureFacts())).toBe(
      [
        '<span class="num"><b class="cyan">4</b> <span class="quiet">merged</span></span>',
        '<span class="num"><b class="amber">1</b> <span class="quiet">didn&#39;t make it</span></span>',
        '<span class="num"><b class="amber">1</b> <span class="quiet">need a person</span></span>',
        '<span class="num"><b class="amber">1</b> <span class="quiet">still in flight</span></span>',
        '<span class="num"><b>214 → 209</b> <span class="quiet">open issues</span></span>',
        '<span class="num"><b>58.2% → 58.9%</b> <span class="quiet">coverage</span></span>',
        '<span class="num"><b>$1.32</b></span>',
      ].join(""),
    );
  });

  it("shows a number that didn't change once, and leaves out what isn't known or is 0", () => {
    const f = { ...fixtureFacts(), skipped: [], needsPerson: [], open: [], coverage: { first: 88.8, last: 88.8 }, openIssues: null };
    const row = numbersHtml(f);
    expect(row).toContain('<b>88.8%</b> <span class="quiet">coverage</span>');
    expect(row).toContain('<b>0</b> <span class="quiet">didn&#39;t make it</span>');
    expect(row).not.toMatch(/open issues|need a person|in flight/);
    expect(numbersHtml({ ...f, coverage: { first: null, last: null } })).not.toContain("coverage");
  });

  it("warns when the counts don't add up", () => {
    expect(page({ ...fixtureFacts(), consistent: false })).toContain('<p class="warn">⚠️ Counts don&#39;t add up');
  });
});

describe("your turn", () => {
  it("has one row per item to decide, in the order of the Markdown report, with mark, id, the finding, the kind of case and the PR", () => {
    const f = caseFacts();
    expect(casesOf(f).map((c) => `${c.mark} ${c.f.id} ${c.kind}`)).toEqual(["! NC-100 api", "▲ NC-006 person", "× NC-005 saidno", "× NC-021 dispute"]);
    const html = page(f);
    expect(html).toContain(
      '<section class="panel" id="turn" aria-label="Your turn"><h2 id="turn-title"><span id="turn-words">your turn ─ 0 of 4 decided</span><span class="turn-bar" id="turn-bar"> ░░░░░░░░░░</span></h2>',
    );
    expect(html).toContain(
      '<li class="case" id="case-0" data-kind="api" data-mark="!" data-decided="no"><div class="case-top"><button type="button" class="case-head" id="case-head-0" aria-expanded="true" aria-controls="case-body-0">' +
        '<span class="mark" id="case-mark-0">!</span><span class="case-id"><span class="id">NC-100</span></span><span class="short">Fix number 0 in boltons/f0.py</span><span class="kind quiet">changed the public API</span></button>' +
        '<span class="case-pr"><a href="https://github.com/o/r/pull/90">#90</a></span></div>',
    );
    const kinds = [...html.matchAll(/<span class="kind quiet">([^<]+)<\/span>/g)].map((m) => m[1]);
    expect(kinds).toEqual(["changed the public API", "needs a person", "SonarQube said no", "disagreement"]);
    const ids = [...html.matchAll(/<li class="case" id="case-(\d)"/g)].map((m) => m[1]);
    expect(ids).toEqual(["0", "1", "2", "3"]);
    expect(html).toContain('name="choice-3" id="choice-3-0"');
    expect(html).toContain('<span class="id">NC-021</span></span><span class="short">t</span><span class="kind quiet">disagreement</span>');
    expect(html).not.toContain("Tirion and the Verifier disagree.");
  });

  it("takes the finding from the title without its file", () => {
    expect(findingOf('boltons/cacheutils.py:686 Use the opposite operator ("!=") instead.')).toBe('Use the opposite operator ("!=") instead.');
    expect(findingOf("setup.py Remove this.")).toBe("Remove this.");
    expect(findingOf("Fix number 0 in boltons/f0.py")).toBe("Fix number 0 in boltons/f0.py");
    expect(findingOf("t")).toBe("t");
    expect(KIND_WORDS).toEqual({ dispute: "disagreement", saidno: "SonarQube said no", api: "changed the public API", person: "needs a person" });
  });

  it("shows each kind of case with its own two choices, as radio buttons", () => {
    const html = page(caseFacts());
    const choices = [...html.matchAll(/<input type="radio" name="choice-(\d)" id="choice-\d-(\d)" value="\d"><span class="dot" aria-hidden="true"><\/span>([^<]+)<\/label>/g)].map((m) => `${m[1]}${m[2]} ${m[3]}`);
    expect(choices).toEqual([
      "00 Put the old name back",
      "01 Release as a breaking change",
      "10 Try again",
      "11 I&#39;ll look at it",
      "20 Try again",
      "21 I&#39;ll fix it by hand",
      "30 Tirion is right: try again",
      "31 The Verifier is right: leave it",
    ]);
    expect(html).toContain('<div class="case-body" id="case-body-0"><p>In <code>boltons/f0.py</code>: slugify removed</p><p><span class="quiet">Why it matters:</span> It passed every test');
    expect(html).not.toContain("What changed:");
    expect(html).toContain('<p><span class="quiet">Why:</span> the hash is a cache key, not security; marking it safe is a person&#39;s call</p>');
    expect(html).toContain('<p><span class="quiet">Advice:</span> Review the finding in SonarQube and decide by hand; the crew never marks it safe.</p>');
    expect(html).toContain('<p><span class="quiet">What went wrong:</span> Tests failed twice: the fix changed rounding output</p>');
    expect(html).toContain('<div class="sides"><div><h3>The Verifier says</h3><p>It breaks the loop.</p></div><div><h3>Tirion says</h3><p>The loop still ends.</p></div></div>');
    expect(html).toContain(".sides{display:grid;grid-template-columns:1fr 1fr;");
    expect(html).toMatch(/@media\(max-width:800px\)\{[^\n]*\.sides\{grid-template-columns:1fr\}/);
    expect(html).toContain('.dot::before{content:"( )"');
    expect(html).toContain('.choices input:checked+.dot::before{content:"(•)"');
  });

  it("ends with the handover, ready for the page's script", () => {
    const html = page(caseFacts());
    expect(html).toContain('<div class="handover js" id="handover" tabindex="-1"><h3>handover</h3><p id="handover-cmd" hidden><code id="cmd"></code> <button type="button" id="copy"><span id="copy-text">Copy command</span> <kbd>[c]</kbd></button></p>');
    expect(html).toContain('<p class="coffee" id="handover-end">Decide each row above; the command to paste shows up here.</p>');
  });

  it("says that nothing needs you when there is nothing to decide, without rows or handover", () => {
    const f = { ...fixtureFacts(), skipped: [], needsPerson: [], open: [] };
    const html = page(f);
    expect(html).toContain('<span id="turn-words">your turn ─ nothing needs you</span><span class="turn-bar" id="turn-bar"></span></h2><p class="coffee">Nothing needs you. Go get a coffee.</p>');
    expect(markup(html)).not.toMatch(/class="case"|id="handover"/);
    expect(html).toContain('<span class="status-text">nothing to decide</span>');
  });

  it("cuts a long sentence at a word, and keeps a short one", () => {
    expect(shortText("short")).toBe("short");
    expect(shortText(`${"word ".repeat(30)}end`, 20)).toBe("word word word word…");
    expect(shortText("x".repeat(30), 10)).toBe(`${"x".repeat(10)}…`);
  });
});

describe("the other panels", () => {
  it("writes the crew notes as three lines, the agent first", () => {
    const html = page(fixtureFacts());
    expect(html).toMatch(/<p><span class="agent">scout<\/span> <span class="quiet">›<\/span> [^<]+<\/p><p><span class="agent">gatekeeper<\/span>/);
    expect(html).toContain('<span class="agent">builder</span>');
  });

  it("draws an hour as a bar of 4 blocks per merge with the number after it, and links to the replay at that hour when there is one", () => {
    const f = caseFacts();
    const html = page(f, { replay: true });
    expect(html).toContain(
      '<li><button type="button" class="hour" id="hour-1" aria-pressed="false" aria-label="01h: 5 merged"><span class="quiet">01h</span>' +
        `<span class="bar" style="--n:5" aria-hidden="true">${"█".repeat(20)}</span><span class="n">5</span></button><a class="replay" href="REPLAY.html#at=01:00&amp;play">replay 01:00</a></li>`,
    );
    expect(html).toContain('<ol class="hours" style="--top:5">');
    expect(page(f)).not.toContain("REPLAY.html");
    const busy = { ...f, hours: [{ hour: "03", merged: 80 }, { hour: "04", merged: 1 }, { hour: "05", merged: 0 }] };
    const bars = [...page(busy).matchAll(/<span class="bar" style="--n:(\d+)" aria-hidden="true">([^<]+)<\/span>/g)].map((m) => `${m[1]} ${(m[2] ?? "").length}`);
    expect(bars).toEqual(["80 320", "1 4", "0 1"]);
    expect(page({ ...f, hours: [] })).toContain("No hours recorded.");
  });

  it("lines the bars, numbers and replay links up at the same columns, and halves the bars on a phone", () => {
    const html = page(caseFacts(), { replay: true });
    expect(BAR_PER_MERGE).toBe(4);
    expect(html).toContain(".hours{--per:4ch}");
    expect(html).toContain(".hour{display:grid;grid-template-columns:3ch min(calc(var(--top) * var(--per)),calc(100vw - 30ch)) 3ch;");
    expect(html).toContain(".hour .bar{width:calc(var(--n) / var(--top) * 100%);");
    expect(html).toMatch(/@media\(max-width:800px\)\{[^}]*\}[^@]*\.hours\{--per:2ch\}/);
  });

  it("lists the merged fixes with time, id, what changed, rule and PR, and the rules as buttons with their counts", () => {
    const f = caseFacts();
    const html = page(f);
    expect(html).toContain('<h2 id="merged-title">merged (12)</h2>');
    expect(html).toContain("<thead><tr><th>time</th><th>id</th><th>what changed</th><th>rule</th><th>PR</th></tr></thead>");
    expect(html).toMatch(
      /<tr id="m-0"><td class="quiet c-time">00:05<\/td><td class="c-id"><span class="id">NC-100<\/span><\/td><td class="c-text">[^<]+<\/td><td class="quiet c-rule">python:S3626<\/td><td class="c-pr"><a href="https:\/\/github.com\/o\/r\/pull\/90">#90<\/a><\/td><\/tr>/,
    );
    expect(html).toContain(
      '<button type="button" class="rule" id="rule-0" aria-pressed="false" aria-label="6 names of parameters and variables, python:S117"><b>6</b> names of parameters and variables <span class="rule-id quiet">python:S117</span></button>',
    );
    expect(html).toContain(
      '<button type="button" class="rule" id="rule-2" aria-pressed="false" aria-label="0 python:S1244, 1 didn&#39;t make it" title="1 didn&#39;t make it"><b>0</b> python:S1244</button>',
    );
    expect(html).toContain(
      'aria-label="0 a comparison turned around, python:S1940, 1 didn&#39;t make it" title="1 didn&#39;t make it"><b>0</b> a comparison turned around <span class="rule-id quiet">python:S1940</span>',
    );
    expect(html).not.toContain('id="rules-more"');
    expect(html).toContain('<input id="filter-input" type="search"');
    expect(html).toContain('<button type="button" id="show-all" class="js" hidden>Show all 12</button>');
    expect(RULE_WORDS.size).toBe(12);
  });

  it("gives the page's script the time, hour and rule of every merge", () => {
    const f = caseFacts();
    const rows = mergedRows(f, templateWords(f));
    expect(rows[8]).toEqual({ id: "NC-108", text: expect.any(String) as string, rule: "python:S3626", pr: 98, time: "02:10", hour: "02" });
    const data = reportData(f, templateWords(f));
    expect(data.cases).toEqual([
      { id: "NC-100", kind: "api" },
      { id: "NC-006", kind: "person" },
      { id: "NC-005", kind: "saidno" },
      { id: "NC-021", kind: "dispute" },
    ]);
    expect([data.rules, data.hours]).toEqual([["python:S117", "python:S3626", "python:S1244", "python:S1940"], ["00", "01", "02"]]);
    expect(mergedRows({ ...f, merged: [{ ...DISPUTED, state: "MERGED" }] }, templateWords(f))[0]).toMatchObject({ time: "", hour: "", pr: 50 });
  });

  it("still lists the items in flight, and shows up next and the small print in slate", () => {
    const html = page(fixtureFacts());
    expect(html).toContain('<h2 id="flight-title">still in flight (1)</h2><table>');
    expect(html).toContain('<td><a href="https://github.com/ishan5608/boltons-nightcrew/pull/35">#35</a></td>');
    expect(html).toContain('<h2 id="next-title">up next tonight</h2><div class="quiet"><p>The next 3 items in the queue:</p>');
    expect(html).toContain('<h2 id="small-title">small print</h2><div class="quiet small"><p>Known: checks 3.8 and 3.9');
    expect(page({ ...fixtureFacts(), upNext: [] })).toContain("<p>The queue is empty: the Scout looks again when the next run starts.</p>");
  });

  it("looks right for a dry run without merges", () => {
    const f = { ...fixtureFacts(), dryRun: true, merged: [], skipped: [], needsPerson: [], open: [], hours: [{ hour: "21", merged: 0 }] };
    const html = page(f);
    expect(html).toContain('<h2 id="merged-title">merged (0)</h2><p class="quiet">Nothing merged tonight.</p>');
    expect(markup(html)).not.toMatch(/filter-input|show-all|merged-all|class="rule"/);
    expect(html).toContain("This was a dry run, so nothing merged.");
    expect(reportData(f, templateWords(f)).rules).toEqual([]);
  });

  it("shows the rules as plain text when nothing merged but something didn't make it", () => {
    const f = { ...fixtureFacts(), merged: [] };
    const html = markup(page(f));
    expect(html).toContain('<ul class="rules" id="rules"><li class="rule"');
    expect(html).not.toContain('class="rule" id="rule-');
    expect(html).not.toContain('id="rules-more"');
    expect(ruleHtml({ rule: "python:S1940", merged: 0, skipped: 2 }, 0, false)).toBe(
      '<li class="rule" title="2 didn&#39;t make it"><b>0</b> a comparison turned around <span class="rule-id quiet">python:S1940</span><span class="said">, 2 didn&#39;t make it</span></li>',
    );
  });

  it("flows the rule chips in rows, shows the first 6 and +N more for the rest, and hides the rule ids on a phone", () => {
    const f = caseFacts();
    const rules = [...RULE_WORDS.keys()];
    const many = { ...f, skipped: [], needsPerson: [], merged: rules.map((rule, i) => merged(i, "01:00", rule)) };
    const html = page(many);
    expect(html).toContain('<li class="js more-line"><button type="button" id="rules-more">+6 more</button></li></ul>');
    expect([...markup(html).matchAll(/class="rule" id="rule-\d+"/g)]).toHaveLength(12);
    expect(html).toContain(".panel .rules{display:flex;flex-flow:row wrap;");
    expect(html).toContain("[data-js] #rules:not([data-all]) li:nth-child(n+7):not(.more-line),[data-all] .more-line{display:none}");
    expect(html).toMatch(/@media\(max-width:800px\)\{[^@]*\.turn-bar,\.keys-line,\.rule-id\{display:none\}/);
  });

  it("puts time, id and PR on the first line of a merged row on a phone, and what changed under it", () => {
    const html = page(caseFacts());
    expect(html).toContain("#merged thead,#merged .c-rule{display:none}");
    expect(html).toContain(".c-time{grid-area:1/1}.c-id{grid-area:1/2}.c-pr{grid-area:1/3}.c-text{grid-area:2/1/3/4}");
    expect(html).toContain("#turn-title{white-space:nowrap}");
  });
});

describe("texts", () => {
  it("turns backticks into code after escaping, leaves a lone one, and never lets an item id wrap", () => {
    expect(textHtml("Use `a<b>` and `__x__` in __y__ for NC-001")).toBe('Use <code>a&lt;b&gt;</code> and <code>__x__</code> in __y__ for <span class="id">NC-001</span>');
    expect(textHtml("Call `f()` not `g…")).toBe("Call <code>f()</code> not `g…");
    expect(page(fixtureFacts())).toContain("<code>actions/setup-python</code>");
  });

  it("escapes what the items say, also inside the page's data", () => {
    const f = caseFacts();
    const evil = { ...f, merged: [{ ...(f.merged[0] as Facts["merged"][number]), title: "</script><b>x</b>" }] };
    const html = renderHtml(evil, { ...templateWords(evil), changed: new Map() });
    expect(markup(html)).toContain("&lt;/script&gt;&lt;b&gt;x&lt;/b&gt;");
    expect(html.split('id="data">')[1]?.split("</script>")[0]).toContain(String.raw`\u003c/script>\u003cb>x\u003c/b>`);
  });
});

describe("the page as a whole", () => {
  it("asks for nothing from anywhere, under the replay's policy, and never writes markup from its script", () => {
    const html = page(caseFacts(), { replay: true });
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="${PAGE_CSP}">`);
    expect(html).not.toMatch(/<link rel="stylesheet"|<script src|src="http|@import|url\(/);
    expect(html).not.toMatch(/innerHTML|insertAdjacentHTML|document\.write/);
    expect(html).toContain("startReport(document, window);</script></body></html>");
  });

  it("works without JavaScript: every row open, the choices, filter and buttons hidden, every merge in a details", () => {
    const html = page(caseFacts());
    expect(html).toContain("<noscript><style>.js{display:none!important}</style></noscript>");
    expect(markup(html)).not.toMatch(/id="case-body-\d"[^>]* hidden/);
    expect(html).toMatch(/<fieldset class="choices js">/);
    expect(html).toContain('<div class="tools js">');
    expect(html).toContain('<p class="js keys-line"><button type="button" id="keys">');
    expect(html).toContain('<details id="merged-all"><summary class="nojs">All 12 merged fixes</summary>');
    expect(html).toContain("[data-js] .nojs{display:none}");
    expect([...markup(html).matchAll(/<tr id="m-\d+"/g)]).toHaveLength(12);
  });

  it("has the status bar of the replay, with this page current and the decided count at the right", () => {
    const links = { home: "https://h.example/", video: "https://youtu.be/x", code: "https://github.com/o/c" };
    const bar = (opts: Parameters<typeof renderHtml>[2]): string[] => [...page(caseFacts(), opts).matchAll(/<a href="([^"]*)"[^>]*>(\d:\w+\*?)</g)].map((m) => `${m[2]} ${m[1]}`);
    expect(bar({ replay: true, links })).toEqual([
      "1:shell https://h.example/",
      "2:replay REPLAY.html",
      "3:report* MORNING_REPORT.html",
      "4:log run.log",
      "5:video https://youtu.be/x",
      "6:code https://github.com/o/c",
    ]);
    expect(bar({})).toEqual(["3:report* MORNING_REPORT.html", "4:log run.log"]);
    expect(page(caseFacts())).toContain('<span class="status-text">0 of 4 decided</span>');
  });
});
