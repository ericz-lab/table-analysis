/** Minimal, safe Markdown renderer: escapes HTML first; allows only http/https links with rel="noopener noreferrer". */
import { escapeXml } from "./charts.ts";

export function renderSafeMarkdown(raw: string): string {
  const escaped = escapeXml(raw);
  const lines = escaped.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inList = false;

  const formatInline = (s: string) =>
    s
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
      continue;
    }
    if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
      if (!inList) {
        out.push("<ul>");
        inList = true;
      }
      out.push(`<li>${formatInline(trimmed.slice(2))}</li>`);
    } else {
      if (inList) {
        out.push("</ul>");
        inList = false;
      }
      out.push(`<p>${formatInline(trimmed)}</p>`);
    }
  }
  if (inList) out.push("</ul>");
  return `<div class="md-prose">${out.join("")}</div>`;
}
