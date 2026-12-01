/**
 * Exporters for Table Analysis:
 * 1. Formula-injection-safe CSV (preserves true negative numbers; neutralizes =, +, -, @, \t, \r text)
 * 2. Structured Markdown report
 * 3. Self-contained offline single-file HTML report (embedded SVG charts, full HTML escaping)
 */
import { escapeXml, renderChartSvg } from "./charts.ts";
import type { AnalysisRecord, ProfileResult, ReportLang, ResolvedAnalysis } from "./types.ts";

const PURE_NEGATIVE_NUMBER_RE = /^-\d+(?:\.\d+)?$/;
const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

/**
 * Neutralize spreadsheet formula injection in text cells while leaving real negative numbers untouched.
 */
export function sanitizeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  let s = String(value);
  if (FORMULA_PREFIX_RE.test(s) && !PURE_NEGATIVE_NUMBER_RE.test(s)) {
    s = `'${s}`;
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function toSafeCsv(columns: string[], rows: unknown[][]): string {
  const lines: string[] = [];
  lines.push(columns.map((c) => sanitizeCsvCell(c)).join(","));
  for (const row of rows) {
    lines.push(columns.map((_, i) => sanitizeCsvCell(row[i])).join(","));
  }
  // UTF-8 BOM helps Excel on Windows/macOS open Chinese CSV cleanly without garbled characters
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}

export function escapeHtml(s: string): string {
  return escapeXml(s);
}

export function renderMarkdownReport(
  analysis: AnalysisRecord,
  resolved: ResolvedAnalysis,
  profile: ProfileResult | null,
  lang: ReportLang,
): string {
  const zh = lang === "zh";
  const lines: string[] = [];
  lines.push(`# ${resolved.title.rendered}`);
  lines.push("");
  lines.push(
    zh
      ? `- **源文件**：${analysis.fileName}  \n- **版本**：v${resolved.version}  \n- **验证时间**：${resolved.verifiedAt}${resolved.model ? `  \n- **模型**：${resolved.model}` : ""}`
      : `- **Source file**: ${analysis.fileName}  \n- **Version**: v${resolved.version}  \n- **Verified at**: ${resolved.verifiedAt}${resolved.model ? `  \n- **Model**: ${resolved.model}` : ""}`,
  );
  if (analysis.question) {
    lines.push(zh ? `- **分析问题**：${analysis.question}` : `- **Question**: ${analysis.question}`);
  }
  lines.push("");

  lines.push(zh ? "## 核心摘要" : "## Executive Summary");
  lines.push("");
  for (const s of resolved.summary) {
    const refs = s.queryIds.length ? ` _(${s.queryIds.join(", ")})_` : "";
    lines.push(`- ${s.rendered}${refs}`);
  }
  lines.push("");

  lines.push(zh ? "## 主要发现" : "## Key Findings");
  lines.push("");
  for (const f of resolved.findings) {
    const imp =
      zh
        ? f.importance === "high"
          ? "高"
          : f.importance === "medium"
            ? "中"
            : "低"
        : f.importance.toUpperCase();
    lines.push(`### ${f.title.rendered} [${imp}]`);
    lines.push("");
    lines.push(f.body.rendered);
    if (f.caveat) {
      lines.push("");
      lines.push(zh ? `> **注意事项**：${f.caveat}` : `> **Caveat**: ${f.caveat}`);
    }
    if (f.queryIds.length) {
      lines.push("");
      lines.push(zh ? `_依据查询：${f.queryIds.join(", ")}_` : `_Backed by queries: ${f.queryIds.join(", ")}_`);
    }
    lines.push("");
  }

  if (resolved.dataIssues.length) {
    lines.push(zh ? "## 数据说明与局限" : "## Data Issues & Limitations");
    lines.push("");
    for (const d of resolved.dataIssues) lines.push(`- ${d.rendered}`);
    lines.push("");
  }

  if (profile) {
    lines.push(zh ? "## 数据质量概览" : "## Data Quality Overview");
    lines.push("");
    for (const t of profile.tables) {
      lines.push(
        zh
          ? `- **${t.originalName}**（\`${t.internalName}\`）：${t.rowCount.toLocaleString("en-US")} 行 × ${t.columnCount} 列，整行重复 ${t.duplicates.fullRowDuplicates} 行`
          : `- **${t.originalName}** (\`${t.internalName}\`): ${t.rowCount.toLocaleString("en-US")} rows × ${t.columnCount} columns, ${t.duplicates.fullRowDuplicates} full-row duplicate(s)`,
      );
    }
    lines.push("");
  }

  if (resolved.questions.length) {
    lines.push(zh ? "## 建议继续追问" : "## Suggested Follow-up Questions");
    lines.push("");
    for (const q of resolved.questions) lines.push(`- ${q}`);
    lines.push("");
  }

  lines.push(zh ? "## 附录：可追溯 SQL 查询依据" : "## Appendix: Traceable SQL Evidence");
  lines.push("");
  for (const q of Object.values(resolved.queries)) {
    lines.push(`### ${q.id} — ${q.purpose}`);
    lines.push("");
    lines.push("```sql");
    lines.push(q.sql);
    lines.push("```");
    lines.push("");
    if (q.columns.length) {
      lines.push(`| ${q.columns.map((c) => c.replace(/\|/g, "\\|")).join(" | ")} |`);
      lines.push(`| ${q.columns.map(() => "---").join(" | ")} |`);
      for (const r of q.rows.slice(0, 30)) {
        lines.push(`| ${r.map((cell) => String(cell ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ")).join(" | ")} |`);
      }
      if (q.rows.length > 30) {
        lines.push("");
        lines.push(zh ? `_（仅展示前 30 行，共 ${q.rows.length} 行）_` : `_(Showing first 30 of ${q.rows.length} rows)_`);
      }
      lines.push("");
    }
  }

  return lines.join("\n");
}

/** Single-file offline HTML report with embedded SVGs and strict HTML escaping for all content. */
export function renderHtmlReport(
  analysis: AnalysisRecord,
  resolved: ResolvedAnalysis,
  profile: ProfileResult | null,
  lang: ReportLang,
): string {
  const zh = lang === "zh";
  const t = (z: string, e: string) => (zh ? z : e);

  const renderRichText = (segments: ResolvedAnalysis["title"]["segments"]) =>
    segments
      .map((seg) =>
        seg.kind === "text"
          ? escapeHtml(seg.text)
          : `<span class="num-chip" title="${escapeHtml(`${seg.value.query}[${seg.value.row}].${seg.value.column}`)}">${escapeHtml(
              seg.value.formatted,
            )}</span>`,
      )
      .join("");

  const findingsHtml = resolved.findings
    .map((f) => {
      const impLabel =
        f.importance === "high"
          ? t("高优先级", "HIGH")
          : f.importance === "medium"
            ? t("中优先级", "MEDIUM")
            : t("参考", "LOW");
      let chartHtml = "";
      if (f.chart && resolved.queries[f.chart.query]) {
        const rendered = renderChartSvg(f.chart, resolved.queries[f.chart.query]!, { width: 720 });
        chartHtml = `<figure class="chart-box"><figcaption>${escapeHtml(f.chart.title)}</figcaption>${rendered.svg}</figure>`;
      }
      const caveatHtml = f.caveat
        ? `<p class="caveat"><strong>${t("注意：", "Caveat: ")}</strong>${escapeHtml(f.caveat)}</p>`
        : "";
      const refsHtml = f.queryIds.length
        ? `<p class="refs">${t("依据查询：", "Evidence: ")}${f.queryIds
            .map((qid) => `<a href="#q-${escapeHtml(qid)}">${escapeHtml(qid)}</a>`)
            .join(", ")}</p>`
        : "";
      return `<article class="finding">
        <div class="finding-head">
          <h3>${renderRichText(f.title.segments)}</h3>
          <span class="badge badge-${escapeHtml(f.importance)}">${escapeHtml(impLabel)}</span>
        </div>
        <p class="finding-body">${renderRichText(f.body.segments)}</p>
        ${chartHtml}
        ${caveatHtml}
        ${refsHtml}
      </article>`;
    })
    .join("\n");

  const queriesHtml = Object.values(resolved.queries)
    .map((q) => {
      const head = q.columns.map((c) => `<th>${escapeHtml(c)}</th>`).join("");
      const body = q.rows
        .slice(0, 100)
        .map(
          (r) =>
            `<tr>${r
              .map((cell) => {
                const isNum = typeof cell === "number";
                return `<td class="${isNum ? "num" : ""}">${escapeHtml(cell === null || cell === undefined ? "—" : String(cell))}</td>`;
              })
              .join("")}</tr>`,
        )
        .join("");
      return `<section class="query-card" id="q-${escapeHtml(q.id)}">
        <div class="query-head"><strong>${escapeHtml(q.id)}</strong> — ${escapeHtml(q.purpose)} <span class="muted">(${q.rowCount} ${t("行", "rows")}, ${q.durationMs} ms)</span></div>
        <pre><code>${escapeHtml(q.sql)}</code></pre>
        <div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>
      </section>`;
    })
    .join("\n");

  const qualityHtml = profile
    ? `<section class="section">
        <h2>${t("数据质量概览", "Data Quality Overview")}</h2>
        <div class="table-wrap">
          <table>
            <thead><tr><th>${t("工作表", "Sheet")}</th><th>${t("内部表名", "Table")}</th><th class="num">${t("行数", "Rows")}</th><th class="num">${t("列数", "Columns")}</th><th class="num">${t("整行重复", "Duplicates")}</th></tr></thead>
            <tbody>
              ${profile.tables
                .map(
                  (tb) =>
                    `<tr><td>${escapeHtml(tb.originalName)}</td><td><code>${escapeHtml(tb.internalName)}</code></td><td class="num">${tb.rowCount.toLocaleString(
                      "en-US",
                    )}</td><td class="num">${tb.columnCount}</td><td class="num">${tb.duplicates.fullRowDuplicates}</td></tr>`,
                )
                .join("")}
            </tbody>
          </table>
        </div>
      </section>`
    : "";

  return `<!DOCTYPE html>
<html lang="${zh ? "zh-CN" : "en"}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(resolved.title.rendered)}</title>
<style>
  :root {
    --bg: #F8F7F4; --surface: #FFFFFF; --surface-subtle: #F1EFEA;
    --border: #DFDCD4; --border-strong: #C7C3B8;
    --ink: #181A1F; --ink-secondary: #4A505C; --ink-muted: #636A78;
    --accent: #1B5E7A; --accent-soft: #E6F0F4;
    --warn: #9A5508; --warn-bg: #FDF3E3;
    --danger: #B42828; --danger-bg: #FCEAEA;
    --chart-1: #1B5E7A; --chart-2: #C96A1B; --chart-3: #2E7D6B; --chart-4: #7A4E9D; --chart-5: #B83B5E; --chart-6: #5E6B78;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #111317; --surface: #181B21; --surface-subtle: #1E222A;
      --border: #2C313C; --border-strong: #3D4454;
      --ink: #EEF0F4; --ink-secondary: #B8C0CE; --ink-muted: #8E98A8;
      --accent: #5AB4D8; --accent-soft: #1B313D;
      --warn: #E8A64B; --warn-bg: #362814;
      --danger: #EE7373; --danger-bg: #3A1C1C;
      --chart-1: #5AB4D8; --chart-2: #EE9A4D; --chart-3: #56C29C; --chart-4: #B48CE2; --chart-5: #EB7A99; --chart-6: #9AA7B8;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink); font: 15px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif; }
  main { max-width: 920px; margin: 0 auto; padding: 32px 24px 64px; background: var(--surface); min-height: 100vh; border-left: 1px solid var(--border); border-right: 1px solid var(--border); }
  h1 { margin: 0 0 8px; font-size: 24px; line-height: 1.3; }
  h2 { margin: 32px 0 12px; font-size: 18px; padding-bottom: 6px; border-bottom: 1px solid var(--border); }
  h3 { margin: 0; font-size: 16px; }
  .meta { color: var(--ink-muted); font-size: 13px; display: flex; flex-wrap: wrap; gap: 12px 20px; margin-bottom: 20px; }
  .summary-list { padding-left: 20px; margin: 0; }
  .summary-list li { margin-bottom: 8px; }
  .num-chip { display: inline-block; padding: 0 5px; border-radius: 4px; background: var(--accent-soft); color: var(--accent); font-weight: 600; font-variant-numeric: tabular-nums; }
  .finding { padding: 18px 0; border-bottom: 1px solid var(--border); }
  .finding-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
  .badge { font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 3px; white-space: nowrap; }
  .badge-high { background: var(--danger-bg); color: var(--danger); }
  .badge-medium { background: var(--warn-bg); color: var(--warn); }
  .badge-low { background: var(--surface-subtle); color: var(--ink-secondary); }
  .chart-box { margin: 14px 0; padding: 12px; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); }
  .chart-box figcaption { font-size: 13px; font-weight: 600; color: var(--ink-secondary); margin-bottom: 8px; }
  .ta-svg-chart { width: 100%; height: auto; display: block; }
  .caveat { margin: 10px 0 0; padding: 8px 12px; background: var(--warn-bg); color: var(--ink); border-left: 3px solid var(--warn); font-size: 13.5px; }
  .refs { margin: 8px 0 0; font-size: 12.5px; color: var(--ink-muted); }
  .refs a { color: var(--accent); text-decoration: none; }
  .refs a:hover { text-decoration: underline; }
  .query-card { margin: 16px 0; padding: 14px; border: 1px solid var(--border); border-radius: 6px; background: var(--surface-subtle); }
  .query-head { font-size: 13.5px; margin-bottom: 8px; }
  .muted { color: var(--ink-muted); }
  pre { margin: 0 0 10px; padding: 10px 12px; background: var(--surface); border: 1px solid var(--border); border-radius: 4px; overflow-x: auto; font: 12.5px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .table-wrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; background: var(--surface); }
  th, td { padding: 6px 10px; border-bottom: 1px solid var(--border); text-align: left; }
  th { background: var(--surface-subtle); font-weight: 600; color: var(--ink-secondary); }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  .footer { margin-top: 40px; padding-top: 12px; border-top: 1px solid var(--border); font-size: 12px; color: var(--ink-muted); }
</style>
</head>
<body>
<main>
  <h1>${renderRichText(resolved.title.segments)}</h1>
  <div class="meta">
    <span>${t("文件：", "File: ")}${escapeHtml(analysis.fileName)}</span>
    <span>${t("版本：", "Version: ")}v${resolved.version}</span>
    <span>${t("验证时间：", "Verified: ")}${escapeHtml(resolved.verifiedAt)}</span>
    ${resolved.model ? `<span>${t("模型：", "Model: ")}${escapeHtml(resolved.model)}</span>` : ""}
  </div>
  ${analysis.question ? `<p><strong>${t("分析目标：", "Question: ")}</strong>${escapeHtml(analysis.question)}</p>` : ""}

  <section class="section">
    <h2>${t("核心摘要", "Executive Summary")}</h2>
    <ul class="summary-list">
      ${resolved.summary.map((s) => `<li>${renderRichText(s.segments)}</li>`).join("")}
    </ul>
  </section>

  <section class="section">
    <h2>${t("主要发现", "Key Findings")}</h2>
    ${findingsHtml}
  </section>

  ${
    resolved.dataIssues.length
      ? `<section class="section"><h2>${t("数据说明与局限", "Data Issues & Limitations")}</h2><ul>${resolved.dataIssues
          .map((d) => `<li>${renderRichText(d.segments)}</li>`)
          .join("")}</ul></section>`
      : ""
  }

  ${qualityHtml}

  <section class="section">
    <h2>${t("可追溯 SQL 查询依据", "Traceable SQL Evidence")}</h2>
    ${queriesHtml}
  </section>

  <div class="footer">${t("本报告所有统计数字均由服务端重新执行只读 SQL 核验生成。相关性不等于因果关系，异常值仅表示值得复核。", "All numbers in this report were recomputed by server-side read-only SQL verification. Correlation does not imply causation; outliers are flagged for review rather than assumed to be errors.")}</div>
</main>
</body>
</html>`;
}
