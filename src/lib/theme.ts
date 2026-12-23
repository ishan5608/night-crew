/**
 * The look the public pages share (`docs/DESIGN.md`): colours, base CSS, and the HTML of a panel, a key hint and the
 * status bar. Every helper escapes the texts it is given; `body` is HTML that the page made itself.
 */
import { escapeHtml } from "./html.js";

export const THEME = {
  night: "#0A0F14",
  panel: "#10181F",
  raised: "#17222B",
  line: "#263641",
  text: "#E6EEF3",
  slate: "#7D99AA",
  cyan: "#66F4FF",
  blue: "#66C4FF",
  amber: "#FFC067",
  coral: "#FF8573",
} as const;

const T = THEME;

/** Sizes are in rem, where 1rem is the base of 15px or more: .87 is small, 1.2 larger, 1.87 large. */
export const BASE_CSS = `
*{box-sizing:border-box}html{font-size:15px;background:${T.night};color-scheme:dark}
body{margin:0;background:${T.night};color:${T.text};font:400 1rem/1.55 ui-monospace,"Cascadia Code","JetBrains Mono","SF Mono",Menlo,Consolas,monospace;font-variant-ligatures:none}
h1,h2,p,ol,ul,dl,dd,fieldset{margin:0;padding:0}ol,ul{list-style:none}h1,h2{font-size:1rem;font-weight:700}
[hidden]{display:none!important}
a{color:${T.blue}}
button,input{font:inherit;color:${T.text}}
button{background:${T.panel};border:1px solid ${T.line};border-radius:2px;padding:.2rem .6rem;cursor:pointer}button:hover{background:${T.raised}}
input{background:${T.raised};border:1px solid ${T.line};border-radius:2px;padding:.2rem .5rem;caret-color:${T.cyan};caret-shape:block}
:focus-visible{outline:2px solid ${T.cyan};outline-offset:1px}
.quiet,kbd{color:${T.slate}}kbd{font:inherit;font-size:.87rem}
.panel{position:relative;min-width:0;background:${T.panel};border:1px solid ${T.line};border-radius:2px;padding:.8rem .8rem .4rem}
.panel>h2{position:absolute;top:0;left:.6rem;transform:translateY(-50%);padding:0 .4rem;line-height:1.2;color:${T.slate};background:${T.panel};z-index:1}
.panel:focus-within{border-color:${T.cyan}}.panel:focus-within>h2{color:${T.cyan}}
.cursor{display:inline-block;width:.6em;height:1.1em;vertical-align:text-bottom;background:${T.cyan};animation:blink 1s steps(1) infinite}
@keyframes blink{50%{opacity:0}}
.status{position:fixed;left:0;right:0;bottom:0;z-index:5;display:flex;align-items:stretch;height:1.8rem;line-height:1.8rem;white-space:nowrap;background:${T.raised}}
.status>*{padding:0 .7rem}.status-name{background:${T.cyan};color:${T.night};font-weight:700}
.status a{text-decoration:none}.status a:hover{background:${T.line}}.status a[aria-current]{background:${T.blue};color:${T.night}}
.status a:focus-visible{outline-offset:-2px}.status-text{margin-left:auto;color:${T.slate}}
@media(max-width:800px){.status{height:40px;line-height:40px;overflow-x:auto}button{min-height:40px}}
@media(prefers-reduced-motion:reduce){.cursor{animation:none}}
`;

export interface Panel {
  id: string;
  title: string;
  /** HTML, already escaped. */
  body: string;
  /** What a screen reader calls it; the title when absent. */
  label?: string;
  /** The title as HTML the page made itself, in place of `title`, for a title with parts. */
  titleHtml?: string;
}

/** A box with its title in the top border. The title has the id `<id>-title`. */
export function panelHtml({ id, title, body, label, titleHtml }: Panel): string {
  const e = escapeHtml;
  return `<section class="panel" id="${e(id)}" aria-label="${e(label ?? title)}"><h2 id="${e(id)}-title">${titleHtml ?? e(title)}</h2>${body}</section>`;
}

/** A key like `[space]`. */
export const keyHtml = (key: string): string => `<kbd>[${escapeHtml(key)}]</kbd>`;

export interface StatusWindow {
  /** Like `2:replay`. */
  name: string;
  href: string;
  current?: boolean;
}

/** The bar at the bottom of every page: the windows as links, and a short text at the right. */
export function statusBarHtml(windows: readonly StatusWindow[], text: string): string {
  const e = escapeHtml;
  const links = windows.map((w) => `<a href="${e(w.href)}"${w.current === true ? ' aria-current="page"' : ""}>${e(w.name)}${w.current === true ? "*" : ""}</a>`);
  return `<nav class="status" aria-label="Pages"><span class="status-name">night-crew</span>${links.join("")}<span class="status-text">${e(text)}</span></nav>`;
}
