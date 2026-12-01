/**
 * Pure SVG chart renderer shared by the browser UI and the offline single-file HTML exporter.
 * Follows visualization-builder principles:
 * - Bar charts ALWAYS include 0 on the value axis and handle negative values properly.
 * - Categories > 7 (or long labels) automatically switch to horizontal bars with dynamic height so
 *   every single category is rendered and nothing is silently omitted.
 * - Line charts break on null values (never fabricate interpolated points).
 * - Colorblind-safe palette using CSS custom properties with safe light-mode fallbacks.
 * - Every plotted datum carries data-tip-* attributes for interactive hover/focus tooltips.
 */
import type { ChartSpec, VerifiedQuery } from "./types.ts";

const PALETTE_VARS = [
  "var(--chart-1, #1B5E7A)",
  "var(--chart-2, #C96A1B)",
  "var(--chart-3, #2E7D6B)",
  "var(--chart-4, #7A4E9D)",
  "var(--chart-5, #B83B5E)",
  "var(--chart-6, #5E6B78)",
];

export function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function niceTicks(minVal: number, maxVal: number, count = 5): number[] {
  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) return [0, 1];
  if (minVal === maxVal) {
    if (minVal === 0) return [0, 1];
    return minVal > 0 ? [0, minVal] : [minVal, 0];
  }
  const range = maxVal - minVal;
  const rawStep = range / Math.max(1, count - 1);
  const mag = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / mag;
  let step = mag;
  if (norm <= 1) step = 1 * mag;
  else if (norm <= 2) step = 2 * mag;
  else if (norm <= 2.5) step = 2.5 * mag;
  else if (norm <= 5) step = 5 * mag;
  else step = 10 * mag;

  const start = Math.floor(minVal / step) * step;
  const end = Math.ceil(maxVal / step) * step;
  const ticks: number[] = [];
  for (let v = start; v <= end + step * 1e-6 && ticks.length < 12; v += step) {
    const rounded = Math.abs(v) < step * 1e-9 ? 0 : Number(v.toPrecision(12));
    ticks.push(rounded);
  }
  return ticks.length >= 2 ? ticks : [minVal, maxVal];
}

function formatAxisNum(v: number): string {
  if (!Number.isFinite(v)) return "";
  const abs = Math.abs(v);
  if (abs >= 1e9) return `${(v / 1e9).toFixed(1).replace(/\.0$/, "")}B`;
  if (abs >= 1e6) return `${(v / 1e6).toFixed(1).replace(/\.0$/, "")}M`;
  if (abs >= 1e4) return `${(v / 1e3).toFixed(1).replace(/\.0$/, "")}k`;
  if (Number.isInteger(v)) return v.toLocaleString("en-US");
  return Number(v.toFixed(2)).toString();
}

function formatTipNum(v: number, unit?: string): string {
  const s = Number.isInteger(v)
    ? v.toLocaleString("en-US")
    : v.toLocaleString("en-US", { maximumFractionDigits: 4 });
  return unit ? `${s} ${unit}` : s;
}

function truncateLabel(s: string, maxChars: number): string {
  const chars = Array.from(s);
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("")}…` : s;
}

function toFiniteNumber(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export type RenderedSvgChart = {
  svg: string;
  nullCount: number;
  categoryCount: number;
};

export function renderChartSvg(spec: ChartSpec, query: VerifiedQuery, opts: { width?: number } = {}): RenderedSvgChart {
  const xIdx = query.columns.indexOf(spec.x);
  const yIdxs = spec.y.map((col) => ({ name: col, idx: query.columns.indexOf(col) })).filter((c) => c.idx >= 0);

  if (xIdx < 0 || !yIdxs.length || query.rows.length === 0) {
    return {
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 160" role="img" aria-label="${escapeXml(spec.title)}"><text x="320" y="84" text-anchor="middle" fill="var(--ink-muted, #636A78)" font-size="13">No data available</text></svg>`,
      nullCount: 0,
      categoryCount: 0,
    };
  }

  const width = opts.width ?? 680;
  if (spec.type === "scatter") return renderScatter(spec, query, xIdx, yIdxs[0]!, width);
  if (spec.type === "line") return renderLine(spec, query, xIdx, yIdxs, width);
  if (spec.type === "histogram") return renderBar(spec, query, xIdx, [yIdxs[0]!], width, true);
  return renderBar(spec, query, xIdx, yIdxs, width, false);
}

function estimateTextWidth(s: string, fontSize = 11.5): number {
  let w = 0;
  for (const ch of s) {
    // CJK / full-width characters are roughly 1em wide; ASCII characters ~0.6em
    w += ch.charCodeAt(0) > 0x2e7f ? fontSize * 1.05 : fontSize * 0.62;
  }
  return w;
}

function renderLegend(series: Array<{ name: string }>, width: number, topY: number): { html: string; height: number } {
  if (series.length <= 1) return { html: "", height: 0 };
  let x = 16;
  let y = topY;
  const parts: string[] = [];
  for (let i = 0; i < series.length; i++) {
    const label = truncateLabel(series[i]!.name, 22);
    const itemW = 16 + estimateTextWidth(label, 11.5) + 20;
    if (x > 16 && x + itemW > width - 16) {
      x = 16;
      y += 20;
    }
    const color = PALETTE_VARS[i % PALETTE_VARS.length]!;
    parts.push(`<rect x="${x.toFixed(1)}" y="${y}" width="10" height="10" rx="2" fill="${color}"/>`);
    parts.push(
      `<text x="${(x + 15).toFixed(1)}" y="${y + 9}" font-size="11.5" fill="var(--ink-secondary, #4A505C)">${escapeXml(label)}</text>`,
    );
    x += itemW;
  }
  return { html: `<g class="chart-legend">${parts.join("")}</g>`, height: y - topY + 22 };
}

function renderBar(
  spec: ChartSpec,
  query: VerifiedQuery,
  xIdx: number,
  yCols: Array<{ name: string; idx: number }>,
  width: number,
  isHistogram: boolean,
): RenderedSvgChart {
  const rows = query.rows;
  const labels = rows.map((r) => (r[xIdx] === null || r[xIdx] === undefined ? "(null)" : String(r[xIdx])));
  const maxLabelLen = labels.reduce((m, s) => Math.max(m, Array.from(s).length), 0);

  // Use horizontal bar chart when > 7 categories or long labels (unless histogram)
  const horizontal = !isHistogram && (labels.length > 7 || (labels.length > 4 && maxLabelLen > 12));

  let minV = 0;
  let maxV = 0;
  let nullCount = 0;
  const matrix: Array<Array<number | null>> = rows.map((r) =>
    yCols.map((yc) => {
      const n = toFiniteNumber(r[yc.idx]);
      if (n === null) {
        nullCount++;
        return null;
      }
      if (n < minV) minV = n;
      if (n > maxV) maxV = n;
      return n;
    }),
  );

  // Bar charts MUST always include 0 on value axis
  const ticks = niceTicks(Math.min(0, minV), Math.max(0, maxV), 5);
  const domMin = Math.min(0, ticks[0]!);
  const domMax = Math.max(0, ticks[ticks.length - 1]!);
  const span = domMax - domMin || 1;

  const legend = renderLegend(yCols, width, 6);

  if (horizontal) {
    const rowH = Math.max(24, yCols.length * 14 + 12);
    const topPad = 14 + legend.height;
    const bottomPad = 36;
    const leftPad = Math.min(190, Math.max(84, maxLabelLen * 8 + 16));
    const rightPad = 56;
    const plotW = Math.max(180, width - leftPad - rightPad);
    const plotH = Math.max(120, rows.length * rowH);
    const height = topPad + plotH + bottomPad;

    const xOf = (v: number) => leftPad + ((v - domMin) / span) * plotW;
    const zeroX = xOf(0);
    const out: string[] = [];

    // Vertical gridlines & x-axis ticks
    for (const tk of ticks) {
      const gx = xOf(tk);
      const isZero = tk === 0;
      out.push(
        `<line x1="${gx.toFixed(1)}" y1="${topPad}" x2="${gx.toFixed(1)}" y2="${topPad + plotH}" stroke="${
          isZero ? "var(--border-strong, #C7C3B8)" : "var(--border, #DFDCD4)"
        }" stroke-width="${isZero ? 1.4 : 1}" ${isZero ? "" : 'stroke-dasharray="2 3"'}/>`,
      );
      out.push(
        `<text x="${gx.toFixed(1)}" y="${topPad + plotH + 18}" text-anchor="middle" font-size="11" fill="var(--ink-muted, #636A78)" style="font-variant-numeric:tabular-nums">${escapeXml(
          formatAxisNum(tk),
        )}</text>`,
      );
    }

    if (spec.unit) {
      out.push(
        `<text x="${width - 10}" y="${height - 6}" text-anchor="end" font-size="11" fill="var(--ink-muted, #636A78)">${escapeXml(spec.unit)}</text>`,
      );
    }

    // Bars
    const subH = Math.max(8, (rowH - 8) / yCols.length);
    for (let r = 0; r < rows.length; r++) {
      const groupY = topPad + r * rowH + 4;
      const lbl = labels[r]!;
      out.push(
        `<text x="${leftPad - 8}" y="${(groupY + (rowH - 8) / 2 + 4).toFixed(1)}" text-anchor="end" font-size="11.5" fill="var(--ink, #181A1F)"><title>${escapeXml(
          lbl,
        )}</title>${escapeXml(truncateLabel(lbl, 22))}</text>`,
      );

      for (let s = 0; s < yCols.length; s++) {
        const val = matrix[r]![s];
        const by = groupY + s * subH;
        const color = PALETTE_VARS[s % PALETTE_VARS.length]!;
        if (val === null) {
          out.push(
            `<line x1="${zeroX.toFixed(1)}" y1="${(by + subH / 2).toFixed(1)}" x2="${(zeroX + 12).toFixed(1)}" y2="${(
              by +
              subH / 2
            ).toFixed(1)}" stroke="var(--ink-muted, #636A78)" stroke-dasharray="2 2" stroke-width="1.5" class="chart-datum" tabindex="0" data-tip-label="${escapeXml(
              lbl,
            )}" data-tip-series="${escapeXml(yCols[s]!.name)}" data-tip-value="null"/>`,
          );
          continue;
        }
        const vx = xOf(val);
        const rx = Math.min(zeroX, vx);
        const rw = Math.max(1.5, Math.abs(vx - zeroX));
        const tipVal = formatTipNum(val, spec.unit);
        out.push(
          `<rect x="${rx.toFixed(1)}" y="${by.toFixed(1)}" width="${rw.toFixed(1)}" height="${Math.max(4, subH - 2).toFixed(
            1,
          )}" rx="2" fill="${color}" class="chart-datum" tabindex="0" data-tip-label="${escapeXml(lbl)}" data-tip-series="${escapeXml(
            yCols[s]!.name,
          )}" data-tip-value="${escapeXml(tipVal)}"><title>${escapeXml(`${lbl} · ${yCols[s]!.name}: ${tipVal}`)}</title></rect>`,
        );
        if (yCols.length === 1) {
          const textX = val >= 0 ? rx + rw + 5 : rx - 5;
          const anchor = val >= 0 ? "start" : "end";
          out.push(
            `<text x="${textX.toFixed(1)}" y="${(by + subH / 2 + 3.5).toFixed(
              1,
            )}" text-anchor="${anchor}" font-size="10.5" fill="var(--ink-secondary, #4A505C)" style="font-variant-numeric:tabular-nums">${escapeXml(
              formatAxisNum(val),
            )}</text>`,
          );
        }
      }
    }

    return {
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" class="ta-svg-chart" role="img" aria-label="${escapeXml(
        spec.title,
      )}">${legend.html}${out.join("")}</svg>`,
      nullCount,
      categoryCount: rows.length,
    };
  }

  // Vertical bar chart / histogram
  const height = 290 + legend.height;
  const topPad = 18 + legend.height;
  const bottomPad = maxLabelLen > 8 ? 64 : 46;
  const leftPad = 64;
  const rightPad = 20;
  const plotW = width - leftPad - rightPad;
  const plotH = height - topPad - bottomPad;

  const yOf = (v: number) => topPad + plotH - ((v - domMin) / span) * plotH;
  const zeroY = yOf(0);
  const out: string[] = [];

  for (const tk of ticks) {
    const gy = yOf(tk);
    const isZero = tk === 0;
    out.push(
      `<line x1="${leftPad}" y1="${gy.toFixed(1)}" x2="${leftPad + plotW}" y2="${gy.toFixed(1)}" stroke="${
        isZero ? "var(--border-strong, #C7C3B8)" : "var(--border, #DFDCD4)"
      }" stroke-width="${isZero ? 1.4 : 1}" ${isZero ? "" : 'stroke-dasharray="2 3"'}/>`,
    );
    out.push(
      `<text x="${leftPad - 8}" y="${(gy + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="var(--ink-muted, #636A78)" style="font-variant-numeric:tabular-nums">${escapeXml(
        formatAxisNum(tk),
      )}</text>`,
    );
  }

  if (spec.unit) {
    out.push(
      `<text x="${leftPad}" y="${topPad - 6}" text-anchor="start" font-size="11" fill="var(--ink-muted, #636A78)">${escapeXml(spec.unit)}</text>`,
    );
  }

  const slotW = plotW / Math.max(1, rows.length);
  const groupPad = isHistogram ? Math.min(4, slotW * 0.08) : slotW * 0.22;
  const innerW = Math.max(6, slotW - groupPad * 2);
  const barW = Math.max(4, innerW / yCols.length);

  for (let r = 0; r < rows.length; r++) {
    const gx = leftPad + r * slotW + groupPad;
    const lbl = labels[r]!;
    const cx = leftPad + (r + 0.5) * slotW;
    const labelY = topPad + plotH + 18;
    const rotate = maxLabelLen > 8 && rows.length > 4;
    if (rotate) {
      out.push(
        `<text x="${cx.toFixed(1)}" y="${labelY}" text-anchor="end" transform="rotate(-28 ${cx.toFixed(1)} ${labelY})" font-size="11" fill="var(--ink-secondary, #4A505C)"><title>${escapeXml(
          lbl,
        )}</title>${escapeXml(truncateLabel(lbl, 16))}</text>`,
      );
    } else {
      out.push(
        `<text x="${cx.toFixed(1)}" y="${labelY}" text-anchor="middle" font-size="11.5" fill="var(--ink-secondary, #4A505C)"><title>${escapeXml(
          lbl,
        )}</title>${escapeXml(truncateLabel(lbl, 16))}</text>`,
      );
    }

    for (let s = 0; s < yCols.length; s++) {
      const val = matrix[r]![s];
      const bx = gx + s * barW;
      const color = PALETTE_VARS[s % PALETTE_VARS.length]!;
      if (val === null) {
        out.push(
          `<line x1="${bx.toFixed(1)}" y1="${(zeroY - 2).toFixed(1)}" x2="${(bx + barW - 2).toFixed(1)}" y2="${(
            zeroY - 2
          ).toFixed(1)}" stroke="var(--ink-muted, #636A78)" stroke-dasharray="2 2" stroke-width="2" class="chart-datum" tabindex="0" data-tip-label="${escapeXml(
            lbl,
          )}" data-tip-series="${escapeXml(yCols[s]!.name)}" data-tip-value="null"/>`,
        );
        continue;
      }
      const vy = yOf(val);
      const ry = Math.min(zeroY, vy);
      const rh = Math.max(1.5, Math.abs(vy - zeroY));
      const tipVal = formatTipNum(val, spec.unit);
      out.push(
        `<rect x="${bx.toFixed(1)}" y="${ry.toFixed(1)}" width="${Math.max(3, barW - (isHistogram ? 1 : 2)).toFixed(
          1,
        )}" height="${rh.toFixed(1)}" rx="2" fill="${color}" class="chart-datum" tabindex="0" data-tip-label="${escapeXml(
          lbl,
        )}" data-tip-series="${escapeXml(yCols[s]!.name)}" data-tip-value="${escapeXml(tipVal)}"><title>${escapeXml(
          `${lbl} · ${yCols[s]!.name}: ${tipVal}`,
        )}</title></rect>`,
      );
      if (yCols.length === 1 && rows.length <= 10) {
        const valY = val >= 0 ? ry - 5 : ry + rh + 12;
        out.push(
          `<text x="${(bx + barW / 2).toFixed(1)}" y="${valY.toFixed(
            1,
          )}" text-anchor="middle" font-size="10.5" fill="var(--ink-secondary, #4A505C)" style="font-variant-numeric:tabular-nums">${escapeXml(
            formatAxisNum(val),
          )}</text>`,
        );
      }
    }
  }

  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" class="ta-svg-chart" role="img" aria-label="${escapeXml(
      spec.title,
    )}">${legend.html}${out.join("")}</svg>`,
    nullCount,
    categoryCount: rows.length,
  };
}

function renderLine(
  spec: ChartSpec,
  query: VerifiedQuery,
  xIdx: number,
  yCols: Array<{ name: string; idx: number }>,
  width: number,
): RenderedSvgChart {
  const rows = query.rows;
  const labels = rows.map((r) => (r[xIdx] === null || r[xIdx] === undefined ? "(null)" : String(r[xIdx])));

  let minV = Infinity;
  let maxV = -Infinity;
  let nullCount = 0;
  const seriesData: Array<Array<number | null>> = yCols.map((yc) =>
    rows.map((r) => {
      const n = toFiniteNumber(r[yc.idx]);
      if (n === null) {
        nullCount++;
        return null;
      }
      if (n < minV) minV = n;
      if (n > maxV) maxV = n;
      return n;
    }),
  );

  if (!Number.isFinite(minV)) {
    minV = 0;
    maxV = 1;
  }
  const pad = (maxV - minV) * 0.08 || Math.abs(maxV) * 0.1 || 1;
  const domStart = minV >= 0 && minV - pad <= 0 ? 0 : minV - pad;
  const ticks = niceTicks(domStart, maxV + pad, 5);
  const domMin = ticks[0]!;
  const domMax = ticks[ticks.length - 1]!;
  const span = domMax - domMin || 1;

  const legend = renderLegend(yCols, width, 6);
  const height = 290 + legend.height;
  const topPad = 18 + legend.height;
  const bottomPad = 48;
  const leftPad = 64;
  const rightPad = 24;
  const plotW = width - leftPad - rightPad;
  const plotH = height - topPad - bottomPad;

  const xOf = (i: number) => (rows.length <= 1 ? leftPad + plotW / 2 : leftPad + (i / (rows.length - 1)) * plotW);
  const yOf = (v: number) => topPad + plotH - ((v - domMin) / span) * plotH;

  const out: string[] = [];

  for (const tk of ticks) {
    const gy = yOf(tk);
    const isZero = tk === 0;
    out.push(
      `<line x1="${leftPad}" y1="${gy.toFixed(1)}" x2="${leftPad + plotW}" y2="${gy.toFixed(1)}" stroke="${
        isZero ? "var(--border-strong, #C7C3B8)" : "var(--border, #DFDCD4)"
      }" stroke-width="${isZero ? 1.3 : 1}" ${isZero ? "" : 'stroke-dasharray="2 3"'}/>`,
    );
    out.push(
      `<text x="${leftPad - 8}" y="${(gy + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="var(--ink-muted, #636A78)" style="font-variant-numeric:tabular-nums">${escapeXml(
        formatAxisNum(tk),
      )}</text>`,
    );
  }

  if (spec.unit) {
    out.push(
      `<text x="${leftPad}" y="${topPad - 6}" text-anchor="start" font-size="11" fill="var(--ink-muted, #636A78)">${escapeXml(spec.unit)}</text>`,
    );
  }

  // X-axis tick labels (up to 8 evenly spaced ticks so labels never collide)
  const maxTicks = Math.min(rows.length, 8);
  const step = rows.length <= maxTicks ? 1 : Math.ceil((rows.length - 1) / (maxTicks - 1));
  const shownIdx = new Set<number>();
  for (let i = 0; i < rows.length; i += step) shownIdx.add(i);
  if (rows.length > 1) shownIdx.add(rows.length - 1);
  for (const i of shownIdx) {
    const lx = xOf(i);
    out.push(
      `<text x="${lx.toFixed(1)}" y="${topPad + plotH + 20}" text-anchor="middle" font-size="11" fill="var(--ink-muted, #636A78)">${escapeXml(
        truncateLabel(labels[i]!, 14),
      )}</text>`,
    );
  }

  // Draw series paths (breaking at null points — never interpolate!)
  for (let s = 0; s < yCols.length; s++) {
    const color = PALETTE_VARS[s % PALETTE_VARS.length]!;
    const vals = seriesData[s]!;
    const dParts: string[] = [];
    let penDown = false;
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i];
      if (v === null) {
        penDown = false;
        continue;
      }
      const px = xOf(i).toFixed(1);
      const py = yOf(v).toFixed(1);
      dParts.push(`${penDown ? "L" : "M"}${px},${py}`);
      penDown = true;
    }
    if (dParts.length) {
      out.push(`<path d="${dParts.join(" ")}" fill="none" stroke="${color}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>`);
    }
    const r = rows.length > 40 ? 2.8 : 4;
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i];
      if (v === null) continue;
      const tipVal = formatTipNum(v, spec.unit);
      out.push(
        `<circle cx="${xOf(i).toFixed(1)}" cy="${yOf(v).toFixed(1)}" r="${r}" fill="var(--surface, #FFFFFF)" stroke="${color}" stroke-width="2" class="chart-datum" tabindex="0" data-tip-label="${escapeXml(
          labels[i]!,
        )}" data-tip-series="${escapeXml(yCols[s]!.name)}" data-tip-value="${escapeXml(tipVal)}"><title>${escapeXml(
          `${labels[i]!} · ${yCols[s]!.name}: ${tipVal}`,
        )}</title></circle>`,
      );
    }
  }

  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" class="ta-svg-chart" role="img" aria-label="${escapeXml(
      spec.title,
    )}">${legend.html}${out.join("")}</svg>`,
    nullCount,
    categoryCount: rows.length,
  };
}

function renderScatter(
  spec: ChartSpec,
  query: VerifiedQuery,
  xIdx: number,
  yCol: { name: string; idx: number },
  width: number,
): RenderedSvgChart {
  const pts: Array<{ x: number; y: number }> = [];
  let nullCount = 0;
  for (const r of query.rows) {
    const xv = toFiniteNumber(r[xIdx]);
    const yv = toFiniteNumber(r[yCol.idx]);
    if (xv === null || yv === null) {
      nullCount++;
      continue;
    }
    pts.push({ x: xv, y: yv });
  }
  if (!pts.length) {
    return {
      svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} 180"><text x="${width / 2}" y="90" text-anchor="middle" fill="var(--ink-muted, #636A78)" font-size="13">No numeric points available</text></svg>`,
      nullCount,
      categoryCount: 0,
    };
  }

  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const xTicks = niceTicks(Math.min(...xs), Math.max(...xs), 5);
  const yTicks = niceTicks(Math.min(...ys), Math.max(...ys), 5);
  const xMin = xTicks[0]!;
  const xMax = xTicks[xTicks.length - 1]!;
  const yMin = yTicks[0]!;
  const yMax = yTicks[yTicks.length - 1]!;

  const height = 300;
  const topPad = 20;
  const bottomPad = 48;
  const leftPad = 66;
  const rightPad = 24;
  const plotW = width - leftPad - rightPad;
  const plotH = height - topPad - bottomPad;

  const xOf = (v: number) => leftPad + ((v - xMin) / (xMax - xMin || 1)) * plotW;
  const yOf = (v: number) => topPad + plotH - ((v - yMin) / (yMax - yMin || 1)) * plotH;

  const out: string[] = [];
  for (const tk of yTicks) {
    const gy = yOf(tk);
    out.push(`<line x1="${leftPad}" y1="${gy.toFixed(1)}" x2="${leftPad + plotW}" y2="${gy.toFixed(1)}" stroke="var(--border, #DFDCD4)" stroke-dasharray="2 3"/>`);
    out.push(`<text x="${leftPad - 8}" y="${(gy + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="var(--ink-muted, #636A78)" style="font-variant-numeric:tabular-nums">${escapeXml(formatAxisNum(tk))}</text>`);
  }
  for (const tk of xTicks) {
    const gx = xOf(tk);
    out.push(`<line x1="${gx.toFixed(1)}" y1="${topPad}" x2="${gx.toFixed(1)}" y2="${topPad + plotH}" stroke="var(--border, #DFDCD4)" stroke-dasharray="2 3"/>`);
    out.push(`<text x="${gx.toFixed(1)}" y="${topPad + plotH + 18}" text-anchor="middle" font-size="11" fill="var(--ink-muted, #636A78)" style="font-variant-numeric:tabular-nums">${escapeXml(formatAxisNum(tk))}</text>`);
  }

  out.push(`<text x="${leftPad + plotW / 2}" y="${height - 8}" text-anchor="middle" font-size="11.5" fill="var(--ink-secondary, #4A505C)">${escapeXml(spec.xLabel || spec.x)}</text>`);
  out.push(`<text x="${leftPad}" y="${topPad - 6}" text-anchor="start" font-size="11" fill="var(--ink-muted, #636A78)">${escapeXml(spec.yLabel || yCol.name)}${spec.unit ? ` (${escapeXml(spec.unit)})` : ""}</text>`);

  const color = PALETTE_VARS[0]!;
  for (const p of pts) {
    const lbl = `${spec.x}: ${formatTipNum(p.x)}`;
    const tipVal = formatTipNum(p.y, spec.unit);
    out.push(
      `<circle cx="${xOf(p.x).toFixed(1)}" cy="${yOf(p.y).toFixed(1)}" r="4" fill="${color}" fill-opacity="0.72" stroke="${color}" stroke-width="1" class="chart-datum" tabindex="0" data-tip-label="${escapeXml(
        lbl,
      )}" data-tip-series="${escapeXml(yCol.name)}" data-tip-value="${escapeXml(tipVal)}"><title>${escapeXml(
        `${lbl}, ${yCol.name}: ${tipVal}`,
      )}</title></circle>`,
    );
  }

  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" class="ta-svg-chart" role="img" aria-label="${escapeXml(
      spec.title,
    )}">${out.join("")}</svg>`,
    nullCount,
    categoryCount: pts.length,
  };
}
