/** What the pages for people (the morning report and the replay) share: their colours and HTML escaping. */

export const COLOURS = {
  page: "#0f1420",
  panel: "#1a2233",
  line: "#2a3550",
  text: "#e8ecf3",
  muted: "#a9b3c6",
  accent: "#9fb4ff",
  good: "#5be49b",
  bad: "#ff7a7a",
  mid: "#ffd166",
} as const;

export function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}
