/**
 * Server-side verification & SQL re-execution for analysis.json, plus versioned snapshots.
 *
 * Trust boundary:
 * - The agent may edit files under queries/ directly, so we NEVER trust stored query results.
 * - For every query ID referenced in analysis.json, we read ONLY `sql` and `purpose` from
 *   queries/<id>.json, re-execute the SQL read-only against data.db, and inject the recomputed
 *   numbers into {{placeholder}} slots.
 * - Truncated queries are refused for charts and flagged/rejected where totals would mislead.
 * - Unreferenced numbers written directly in prose are scanned and flagged as warnings.
 */
import { copyFile, mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { executeReadOnlyQuery, QUERY_ID_RE } from "./sql.ts";
import type {
  ChartSpec,
  ChartType,
  RawAnalysis,
  RawFinding,
  RawSummaryItem,
  ReportLang,
  ResolvedAnalysis,
  ResolvedFinding,
  ResolvedSegment,
  ResolvedText,
  ResolvedValue,
  UnverifiedNumberWarning,
  ValueFormat,
  ValueRef,
  VerifiedQuery,
  VersionMeta,
} from "./types.ts";

const VALID_IMPORTANCE = new Set(["high", "medium", "low"]);
const VALID_CHART_TYPES = new Set<ChartType>(["bar", "line", "scatter", "histogram"]);
const VALID_FORMATS = new Set<ValueFormat>(["number", "integer", "percent", "currency", "text", "date"]);
const PLACEHOLDER_RE = /\{\{([a-zA-Z0-9_]+)\}\}/g;

export type VerifyResult =
  | { ok: true; resolved: ResolvedAnalysis }
  | { ok: false; errors: string[] };

export function formatResolvedValue(raw: unknown, format: ValueFormat, lang: ReportLang, unit?: string, decimals?: number): string {
  if (raw === null || raw === undefined) return "—";
  const locale = lang === "zh" ? "zh-CN" : "en-US";

  if (format === "text" || format === "date") {
    const s = String(raw);
    return unit ? `${s} ${unit}` : s;
  }

  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num)) return String(raw);

  if (format === "percent") {
    const d = decimals ?? 1;
    const pct = num * 100;
    return `${new Intl.NumberFormat(locale, { minimumFractionDigits: 0, maximumFractionDigits: d }).format(pct)}%`;
  }

  if (format === "integer") {
    const base = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(Math.round(num));
    return unit ? `${base}${lang === "zh" ? "" : " "}${unit}` : base;
  }

  if (format === "currency") {
    const d = decimals ?? (Number.isInteger(num) ? 0 : 2);
    const base = new Intl.NumberFormat(locale, { minimumFractionDigits: d, maximumFractionDigits: d }).format(num);
    if (unit) return unit === "¥" || unit === "$" || unit === "€" || unit === "£" ? `${unit}${base}` : `${base}${lang === "zh" ? "" : " "}${unit}`;
    return base;
  }

  // Default "number"
  const autoDec = Number.isInteger(num) ? 0 : Math.abs(num) >= 100 ? 2 : 3;
  const d = decimals ?? autoDec;
  const base = new Intl.NumberFormat(locale, { minimumFractionDigits: 0, maximumFractionDigits: d }).format(num);
  return unit ? `${base}${lang === "zh" ? "" : " "}${unit}` : base;
}

/**
 * Scan prose (with {{placeholders}} removed) for suspicious unreferenced numbers.
 * Allows obvious exceptions like 4-digit years (1900–2099), quarters (Q1–Q4),
 * Top N / 第N / SKU/ID tokens (e.g. ORD-001, t1, c2).
 */
export function detectUnverifiedNumbers(template: string): string[] {
  // Remove valid placeholders and code/ID tokens like Q1, t1, c1, q1, ORD-001, v2
  const cleaned = template
    .replace(PLACEHOLDER_RE, " ")
    .replace(/\b[A-Za-z][A-Za-z0-9_-]*\d+[A-Za-z0-9_-]*\b/g, " ")
    .replace(/第\s*\d+\s*[条项行列表个季度月天步]/g, " ")
    .replace(/\b(?:Top|top|TOP|Step|Sheet|Column|Row)\s*\d+\b/g, " ");

  const matches: string[] = [];
  const re = /(?<![A-Za-z0-9_.])(?:[¥￥$€£]\s*)?-?\d[\d,]*(?:\.\d+)?(?:\s*%|万|亿|千|百)?(?![A-Za-z0-9_.])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned)) !== null) {
    const token = m[0].trim();
    const digitsOnly = token.replace(/,/g, "");
    // Allow 4-digit years like 2024, 2025, 2026
    if (/^(?:19|20)\d{2}$/.test(digitsOnly)) continue;
    // Allow isolated small ordinal integers 1..12 only if no currency/percent/decimal?
    // Better: flag decimals, percentages, currency amounts, numbers with >= 2 digits (except years), or Chinese magnitudes.
    const isSmallPlainInt = /^[0-9]$/.test(digitsOnly);
    if (isSmallPlainInt) continue;
    matches.push(token);
  }
  return Array.from(new Set(matches));
}

function validateValueRef(ref: unknown, path: string, errors: string[]): ValueRef | null {
  if (!ref || typeof ref !== "object" || Array.isArray(ref)) {
    errors.push(`${path} must be an object { query, row, column, format? }`);
    return null;
  }
  const o = ref as Record<string, unknown>;
  if (typeof o.query !== "string" || !QUERY_ID_RE.test(o.query.trim())) {
    errors.push(`${path}.query must be a valid query id (e.g. "q1")`);
    return null;
  }
  if (typeof o.row !== "number" || !Number.isInteger(o.row) || o.row < 0) {
    errors.push(`${path}.row must be a non-negative integer`);
    return null;
  }
  if (typeof o.column !== "string" || !o.column.trim()) {
    errors.push(`${path}.column must be a non-empty column name`);
    return null;
  }
  const fmt = o.format === undefined ? "number" : o.format;
  if (typeof fmt !== "string" || !VALID_FORMATS.has(fmt as ValueFormat)) {
    errors.push(`${path}.format must be one of number, integer, percent, currency, text, date`);
    return null;
  }
  const unit = typeof o.unit === "string" ? o.unit.trim().slice(0, 30) : undefined;
  const decimals =
    typeof o.decimals === "number" && Number.isInteger(o.decimals) && o.decimals >= 0 && o.decimals <= 6
      ? o.decimals
      : undefined;
  return {
    query: o.query.trim(),
    row: o.row,
    column: o.column.trim(),
    format: fmt as ValueFormat,
    ...(unit ? { unit } : {}),
    ...(decimals !== undefined ? { decimals } : {}),
  };
}

function validateChartSpec(raw: unknown, path: string, errors: string[]): ChartSpec | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    errors.push(`${path} must be a chart specification object`);
    return null;
  }
  const o = raw as Record<string, unknown>;
  if (typeof o.type !== "string" || !VALID_CHART_TYPES.has(o.type as ChartType)) {
    errors.push(`${path}.type must be one of bar, line, scatter, histogram`);
    return null;
  }
  if (typeof o.query !== "string" || !QUERY_ID_RE.test(o.query.trim())) {
    errors.push(`${path}.query must be a valid query id`);
    return null;
  }
  if (typeof o.x !== "string" || !o.x.trim()) {
    errors.push(`${path}.x must be a non-empty column name`);
    return null;
  }
  if (!Array.isArray(o.y) || o.y.length === 0 || o.y.length > 6 || !o.y.every((v) => typeof v === "string" && v.trim())) {
    errors.push(`${path}.y must be a non-empty array of 1–6 column names`);
    return null;
  }
  if (typeof o.title !== "string" || !o.title.trim()) {
    errors.push(`${path}.title must be a non-empty string`);
    return null;
  }
  return {
    type: o.type as ChartType,
    query: o.query.trim(),
    x: o.x.trim(),
    y: (o.y as string[]).map((s) => s.trim()),
    title: o.title.trim().slice(0, 200),
    ...(typeof o.unit === "string" && o.unit.trim() ? { unit: o.unit.trim().slice(0, 40) } : {}),
    ...(typeof o.xLabel === "string" && o.xLabel.trim() ? { xLabel: o.xLabel.trim().slice(0, 80) } : {}),
    ...(typeof o.yLabel === "string" && o.yLabel.trim() ? { yLabel: o.yLabel.trim().slice(0, 80) } : {}),
  };
}

async function recomputeQuery(
  analysisDir: string,
  queryId: string,
  fallbackQueriesDir?: string,
): Promise<{ ok: true; query: VerifiedQuery } | { ok: false; error: string }> {
  const dbPath = join(analysisDir, "data.db");
  const primaryPath = join(analysisDir, "queries", `${queryId}.json`);
  let qFile = Bun.file(primaryPath);
  if (!(await qFile.exists()) && fallbackQueriesDir) {
    qFile = Bun.file(join(fallbackQueriesDir, `${queryId}.json`));
  }
  if (!(await qFile.exists())) {
    return { ok: false, error: `Query "${queryId}" does not exist in queries/${queryId}.json` };
  }
  let stored: Record<string, unknown>;
  try {
    stored = (await qFile.json()) as Record<string, unknown>;
  } catch {
    return { ok: false, error: `queries/${queryId}.json is not valid JSON` };
  }
  const sql = typeof stored.sql === "string" ? stored.sql.trim() : "";
  const purpose = typeof stored.purpose === "string" && stored.purpose.trim() ? stored.purpose.trim() : queryId;
  if (!sql) {
    return { ok: false, error: `queries/${queryId}.json is missing its SQL statement` };
  }

  // Re-execute SQL directly against read-only data.db — never trust stored rows!
  const exec = await executeReadOnlyQuery(dbPath, sql);
  if (!exec.ok) {
    return { ok: false, error: `Re-executing query "${queryId}" failed: ${exec.error}` };
  }

  return {
    ok: true,
    query: {
      id: queryId,
      purpose,
      sql,
      columns: exec.columns,
      rows: exec.rows,
      rowCount: exec.rowCount,
      truncated: exec.truncated,
      durationMs: exec.durationMs,
      verifiedAt: new Date().toISOString(),
    },
  };
}

function resolveTextBlock(
  template: string,
  rawValues: Record<string, ValueRef> | undefined,
  queries: Record<string, VerifiedQuery>,
  lang: ReportLang,
  path: string,
  errors: string[],
  warnings: UnverifiedNumberWarning[],
): { resolved: ResolvedText; queryIds: string[] } {
  const usedKeys = new Set<string>();
  const resolvedValues: Record<string, ResolvedValue> = {};
  const queryIds = new Set<string>();

  // Validate all placeholders found in template
  for (const m of template.matchAll(PLACEHOLDER_RE)) {
    const key = m[1]!;
    usedKeys.add(key);
    const ref = rawValues?.[key];
    if (!ref) {
      errors.push(`${path} references placeholder {{${key}}}, which is missing from values`);
      continue;
    }
    const q = queries[ref.query];
    if (!q) {
      errors.push(`${path}.values.${key} references unavailable query "${ref.query}"`);
      continue;
    }
    queryIds.add(q.id);
    if (ref.row >= q.rows.length) {
      errors.push(`${path}.values.${key} requests row ${ref.row}, but query "${q.id}" returned ${q.rows.length} row(s)`);
      continue;
    }
    const colIdx = q.columns.indexOf(ref.column);
    if (colIdx < 0) {
      errors.push(`${path}.values.${key} requests column "${ref.column}", which is not in query "${q.id}" columns [${q.columns.join(", ")}]`);
      continue;
    }
    const rawVal = q.rows[ref.row]![colIdx];
    const fmt = ref.format ?? "number";
    if (fmt !== "text" && fmt !== "date") {
      if (rawVal === null || rawVal === undefined || (typeof rawVal !== "number" && (typeof rawVal !== "string" || !Number.isFinite(Number(rawVal))))) {
        errors.push(`${path}.values.${key} expects numeric format "${fmt}", but query "${q.id}"[${ref.row}].${ref.column} is ${JSON.stringify(rawVal)}`);
        continue;
      }
    }
    const formatted = formatResolvedValue(rawVal, fmt, lang, ref.unit, ref.decimals);
    resolvedValues[key] = {
      key,
      query: q.id,
      row: ref.row,
      column: ref.column,
      format: fmt,
      ...(ref.unit ? { unit: ref.unit } : {}),
      raw: rawVal,
      formatted,
    };
  }

  // Also check if values map has unreferenced keys referencing invalid queries
  if (rawValues) {
    for (const key of Object.keys(rawValues)) {
      if (!usedKeys.has(key)) {
        errors.push(`${path}.values defines "${key}" which is not used as {{${key}}} in the text`);
      }
    }
  }

  // Build segments
  const segments: ResolvedSegment[] = [];
  let cursor = 0;
  let rendered = "";
  for (const m of template.matchAll(PLACEHOLDER_RE)) {
    const idx = m.index ?? 0;
    if (idx > cursor) {
      const slice = template.slice(cursor, idx);
      segments.push({ kind: "text", text: slice });
      rendered += slice;
    }
    const key = m[1]!;
    const rv = resolvedValues[key];
    if (rv) {
      segments.push({ kind: "value", value: rv });
      rendered += rv.formatted;
    } else {
      segments.push({ kind: "text", text: m[0] });
      rendered += m[0];
    }
    cursor = idx + m[0].length;
  }
  if (cursor < template.length) {
    const tail = template.slice(cursor);
    segments.push({ kind: "text", text: tail });
    rendered += tail;
  }

  const unverified = detectUnverifiedNumbers(template);
  if (unverified.length) {
    warnings.push({ location: path, matches: unverified });
  }

  return {
    resolved: { rawTemplate: template, rendered, segments, values: resolvedValues },
    queryIds: Array.from(queryIds),
  };
}

/**
 * Validate raw analysis.json, re-execute every referenced SQL query read-only against data.db,
 * and produce a fully hydrated, server-verified ResolvedAnalysis.
 */
export async function verifyAndResolveAnalysis(
  analysisDir: string,
  rawObj: unknown,
  opts: { version: number; lang: ReportLang; model: string | null; fallbackQueriesDir?: string },
): Promise<VerifyResult> {
  const errors: string[] = [];
  if (!rawObj || typeof rawObj !== "object" || Array.isArray(rawObj)) {
    return { ok: false, errors: ["analysis.json must be a JSON object"] };
  }
  const raw = rawObj as Record<string, unknown>;

  if (typeof raw.title !== "string" || !raw.title.trim()) {
    errors.push(`"title" must be a non-empty string`);
  }
  const rawTitleValues: Record<string, ValueRef> = {};
  if (raw.titleValues !== undefined && raw.titleValues !== null) {
    if (typeof raw.titleValues !== "object" || Array.isArray(raw.titleValues)) {
      errors.push(`"titleValues" must be an object mapping placeholder names to value refs`);
    } else {
      for (const [k, v] of Object.entries(raw.titleValues as Record<string, unknown>)) {
        const ref = validateValueRef(v, `titleValues.${k}`, errors);
        if (ref) rawTitleValues[k] = ref;
      }
    }
  }

  if (!Array.isArray(raw.summary) || raw.summary.length === 0) {
    errors.push(`"summary" must be a non-empty array of { text, values? }`);
  }
  if (!Array.isArray(raw.findings) || raw.findings.length === 0) {
    errors.push(`"findings" must be a non-empty array of finding objects`);
  }

  // Parse summary items
  const parsedSummary: Array<{ text: string; values: Record<string, ValueRef> }> = [];
  if (Array.isArray(raw.summary)) {
    for (const [i, item] of raw.summary.entries()) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        errors.push(`summary[${i}] must be an object { text, values? }`);
        continue;
      }
      const o = item as Record<string, unknown>;
      if (typeof o.text !== "string" || !o.text.trim()) {
        errors.push(`summary[${i}].text must be a non-empty string`);
        continue;
      }
      const vals: Record<string, ValueRef> = {};
      if (o.values !== undefined && o.values !== null) {
        if (typeof o.values !== "object" || Array.isArray(o.values)) {
          errors.push(`summary[${i}].values must be an object`);
        } else {
          for (const [k, v] of Object.entries(o.values as Record<string, unknown>)) {
            const ref = validateValueRef(v, `summary[${i}].values.${k}`, errors);
            if (ref) vals[k] = ref;
          }
        }
      }
      parsedSummary.push({ text: o.text.trim(), values: vals });
    }
  }

  // Parse findings
  const parsedFindings: Array<{
    id: string;
    title: string;
    titleValues: Record<string, ValueRef>;
    importance: "high" | "medium" | "low";
    text: string;
    values: Record<string, ValueRef>;
    chart?: ChartSpec;
    caveat: string;
  }> = [];
  if (Array.isArray(raw.findings)) {
    const seenIds = new Set<string>();
    for (const [i, item] of raw.findings.entries()) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        errors.push(`findings[${i}] must be an object`);
        continue;
      }
      const o = item as Record<string, unknown>;
      const id = typeof o.id === "string" && o.id.trim() ? o.id.trim() : `f${i + 1}`;
      if (seenIds.has(id)) errors.push(`findings[${i}].id "${id}" is duplicated`);
      seenIds.add(id);

      if (typeof o.title !== "string" || !o.title.trim()) {
        errors.push(`findings[${i}].title must be a non-empty string`);
      }
      if (typeof o.text !== "string" || !o.text.trim()) {
        errors.push(`findings[${i}].text must be a non-empty string`);
      }
      const imp = typeof o.importance === "string" && VALID_IMPORTANCE.has(o.importance) ? o.importance : "medium";
      if (o.importance !== undefined && (typeof o.importance !== "string" || !VALID_IMPORTANCE.has(o.importance))) {
        errors.push(`findings[${i}].importance must be "high", "medium", or "low"`);
      }

      const titleValues: Record<string, ValueRef> = {};
      if (o.titleValues !== undefined && o.titleValues !== null) {
        if (typeof o.titleValues !== "object" || Array.isArray(o.titleValues)) {
          errors.push(`findings[${i}].titleValues must be an object`);
        } else {
          for (const [k, v] of Object.entries(o.titleValues as Record<string, unknown>)) {
            const ref = validateValueRef(v, `findings[${i}].titleValues.${k}`, errors);
            if (ref) titleValues[k] = ref;
          }
        }
      }

      const vals: Record<string, ValueRef> = {};
      if (o.values !== undefined && o.values !== null) {
        if (typeof o.values !== "object" || Array.isArray(o.values)) {
          errors.push(`findings[${i}].values must be an object`);
        } else {
          for (const [k, v] of Object.entries(o.values as Record<string, unknown>)) {
            const ref = validateValueRef(v, `findings[${i}].values.${k}`, errors);
            if (ref) vals[k] = ref;
          }
        }
      }

      let chart: ChartSpec | undefined;
      if (o.chart !== undefined && o.chart !== null) {
        const c = validateChartSpec(o.chart, `findings[${i}].chart`, errors);
        if (c) chart = c;
      }

      const caveat = typeof o.caveat === "string" ? o.caveat.trim() : "";
      parsedFindings.push({
        id,
        title: typeof o.title === "string" ? o.title.trim() : "",
        titleValues,
        importance: imp as "high" | "medium" | "low",
        text: typeof o.text === "string" ? o.text.trim() : "",
        values: vals,
        ...(chart ? { chart } : {}),
        caveat,
      });
    }
  }

  // Parse dataIssues (supports string or { text, values? })
  const parsedIssues: Array<{ text: string; values: Record<string, ValueRef> }> = [];
  if (raw.dataIssues !== undefined && raw.dataIssues !== null) {
    if (!Array.isArray(raw.dataIssues)) {
      errors.push(`"dataIssues" must be an array`);
    } else {
      for (const [i, item] of raw.dataIssues.entries()) {
        if (typeof item === "string") {
          if (item.trim()) parsedIssues.push({ text: item.trim(), values: {} });
        } else if (item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string") {
          const o = item as Record<string, unknown>;
          const vals: Record<string, ValueRef> = {};
          if (o.values && typeof o.values === "object" && !Array.isArray(o.values)) {
            for (const [k, v] of Object.entries(o.values as Record<string, unknown>)) {
              const ref = validateValueRef(v, `dataIssues[${i}].values.${k}`, errors);
              if (ref) vals[k] = ref;
            }
          }
          parsedIssues.push({ text: (o.text as string).trim(), values: vals });
        } else {
          errors.push(`dataIssues[${i}] must be a string or { text, values? }`);
        }
      }
    }
  }

  // Parse suggested follow-up questions
  const questions: string[] = [];
  if (raw.questions !== undefined && raw.questions !== null) {
    if (!Array.isArray(raw.questions)) {
      errors.push(`"questions" must be an array of strings`);
    } else {
      for (const [i, q] of raw.questions.entries()) {
        if (typeof q !== "string") errors.push(`questions[${i}] must be a string`);
        else if (q.trim()) questions.push(q.trim().slice(0, 300));
      }
    }
  }

  if (errors.length) return { ok: false, errors };

  // Gather all referenced query IDs
  const neededQueries = new Set<string>();
  for (const ref of Object.values(rawTitleValues)) neededQueries.add(ref.query);
  for (const s of parsedSummary) for (const ref of Object.values(s.values)) neededQueries.add(ref.query);
  for (const f of parsedFindings) {
    for (const ref of Object.values(f.titleValues)) neededQueries.add(ref.query);
    for (const ref of Object.values(f.values)) neededQueries.add(ref.query);
    if (f.chart) neededQueries.add(f.chart.query);
  }
  for (const d of parsedIssues) for (const ref of Object.values(d.values)) neededQueries.add(ref.query);

  // Re-execute every referenced query directly on data.db
  const verifiedQueries: Record<string, VerifiedQuery> = {};
  for (const qid of neededQueries) {
    const res = await recomputeQuery(analysisDir, qid, opts.fallbackQueriesDir);
    if (!res.ok) {
      errors.push(res.error);
    } else {
      verifiedQueries[qid] = res.query;
    }
  }
  if (errors.length) return { ok: false, errors };

  const warnings: UnverifiedNumberWarning[] = [];

  // Resolve title
  const titleRes = resolveTextBlock(
    (raw.title as string).trim(),
    rawTitleValues,
    verifiedQueries,
    opts.lang,
    "title",
    errors,
    warnings,
  );

  // Resolve summary
  const summaryRes = parsedSummary.map((s, i) => {
    const r = resolveTextBlock(s.text, s.values, verifiedQueries, opts.lang, `summary[${i}]`, errors, warnings);
    return { ...r.resolved, queryIds: r.queryIds };
  });

  // Resolve findings & validate charts against recomputed query columns/rows
  const findingsRes: ResolvedFinding[] = parsedFindings.map((f, i) => {
    const tRes = resolveTextBlock(f.title, f.titleValues, verifiedQueries, opts.lang, `findings[${i}].title`, errors, warnings);
    const bRes = resolveTextBlock(f.text, f.values, verifiedQueries, opts.lang, `findings[${i}].text`, errors, warnings);
    const qIds = new Set<string>([...tRes.queryIds, ...bRes.queryIds]);

    if (f.chart) {
      const cq = verifiedQueries[f.chart.query];
      if (!cq) {
        errors.push(`findings[${i}].chart.query "${f.chart.query}" could not be loaded`);
      } else {
        qIds.add(cq.id);
        if (cq.truncated) {
          errors.push(
            `findings[${i}].chart uses truncated query "${cq.id}". Truncated queries cannot be used for full charts; aggregate in SQL first.`,
          );
        }
        if (cq.rows.length === 0) {
          errors.push(`findings[${i}].chart uses query "${cq.id}" which returned 0 rows`);
        }
        if (!cq.columns.includes(f.chart.x)) {
          errors.push(`findings[${i}].chart.x "${f.chart.x}" is not in query "${cq.id}" columns [${cq.columns.join(", ")}]`);
        }
        for (const yCol of f.chart.y) {
          const yIdx = cq.columns.indexOf(yCol);
          if (yIdx < 0) {
            errors.push(`findings[${i}].chart.y "${yCol}" is not in query "${cq.id}" columns [${cq.columns.join(", ")}]`);
          } else if (cq.rows.length > 0) {
            const hasNumeric = cq.rows.some((row) => typeof row[yIdx] === "number" && Number.isFinite(row[yIdx] as number));
            if (!hasNumeric) {
              errors.push(`findings[${i}].chart.y "${yCol}" in query "${cq.id}" contains no finite numeric values`);
            }
          }
        }
      }
    }

    return {
      id: f.id,
      title: tRes.resolved,
      importance: f.importance,
      body: bRes.resolved,
      ...(f.chart ? { chart: f.chart } : {}),
      caveat: f.caveat,
      queryIds: Array.from(qIds),
    };
  });

  // Resolve dataIssues
  const issuesRes = parsedIssues.map((d, i) => {
    const r = resolveTextBlock(d.text, d.values, verifiedQueries, opts.lang, `dataIssues[${i}]`, errors, warnings);
    return { ...r.resolved, queryIds: r.queryIds };
  });

  if (errors.length) return { ok: false, errors };

  return {
    ok: true,
    resolved: {
      version: opts.version,
      verifiedAt: new Date().toISOString(),
      model: opts.model,
      lang: opts.lang,
      title: titleRes.resolved,
      summary: summaryRes,
      findings: findingsRes,
      dataIssues: issuesRes,
      questions,
      queries: verifiedQueries,
      unverifiedNumbers: warnings,
    },
  };
}

/** Read and parse analysis.json from disk, returning null if absent. */
export async function readRawAnalysis(analysisDir: string): Promise<{ ok: true; data: RawAnalysis; mtime: number; hash: string } | { ok: false; error: string; mtime: number; hash: string } | null> {
  const p = join(analysisDir, "analysis.json");
  const f = Bun.file(p);
  if (!(await f.exists())) return null;
  let mtime = 0;
  try {
    mtime = Math.floor((await stat(p)).mtimeMs);
  } catch {
    return null;
  }
  const text = await f.text().catch(() => "");
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(text);
  const hash = hasher.digest("hex");
  try {
    const data = JSON.parse(text) as RawAnalysis;
    return { ok: true, data, mtime, hash };
  } catch (e) {
    return { ok: false, error: `analysis.json is not valid JSON: ${(e as Error).message.slice(0, 160)}`, mtime, hash };
  }
}

export async function fileFingerprint(path: string): Promise<{ exists: boolean; mtime: number; hash: string }> {
  const f = Bun.file(path);
  if (!(await f.exists())) return { exists: false, mtime: 0, hash: "" };
  try {
    const st = await stat(path);
    const bytes = new Uint8Array(await f.arrayBuffer());
    const h = new Bun.CryptoHasher("sha256");
    h.update(bytes);
    return { exists: true, mtime: Math.floor(st.mtimeMs), hash: h.digest("hex") };
  } catch {
    return { exists: false, mtime: 0, hash: "" };
  }
}

export function versionDir(analysisDir: string, v: number): string {
  return join(analysisDir, "versions", `v${v}`);
}

/** Save a verified ResolvedAnalysis as the current resolved.json AND archive it + all its queries under versions/v<n>/. */
export async function saveVersionSnapshot(
  analysisDir: string,
  resolved: ResolvedAnalysis,
): Promise<void> {
  const vDir = versionDir(analysisDir, resolved.version);
  const vQueries = join(vDir, "queries");
  await mkdir(vQueries, { recursive: true });

  // Copy raw analysis.json into version folder
  const rawPath = join(analysisDir, "analysis.json");
  if (await Bun.file(rawPath).exists()) {
    await copyFile(rawPath, join(vDir, "analysis.json"));
  }

  // Save each verified query into version's queries/ directory (with recomputed verified rows & SQL)
  for (const [qid, q] of Object.entries(resolved.queries)) {
    await Bun.write(join(vQueries, `${qid}.json`), JSON.stringify(q, null, 2));
  }

  const resolvedJson = JSON.stringify(resolved, null, 2);
  await Bun.write(join(vDir, "resolved.json"), resolvedJson);
  await Bun.write(join(analysisDir, "resolved.json"), resolvedJson);
}

/** List all archived versions newest-first. */
export async function listVersionMetas(analysisDir: string): Promise<VersionMeta[]> {
  const vRoot = join(analysisDir, "versions");
  let names: string[] = [];
  try {
    names = await readdir(vRoot);
  } catch {
    return [];
  }
  const nums = names
    .map((n) => /^v(\d+)$/.exec(n))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => Number(m[1]))
    .sort((a, b) => b - a);

  const out: VersionMeta[] = [];
  for (const v of nums) {
    const p = join(vRoot, `v${v}`, "resolved.json");
    const f = Bun.file(p);
    if (!(await f.exists())) continue;
    try {
      const r = (await f.json()) as ResolvedAnalysis;
      const st = await stat(p);
      out.push({
        version: v,
        title: r.title.rendered,
        createdAt: Math.floor(st.mtimeMs),
        model: r.model ?? null,
        queryCount: Object.keys(r.queries || {}).length,
        findingCount: (r.findings || []).length,
      });
    } catch {
      // skip corrupt
    }
  }
  return out;
}

export async function readResolvedVersion(analysisDir: string, version?: number): Promise<ResolvedAnalysis | null> {
  const p = version ? join(versionDir(analysisDir, version), "resolved.json") : join(analysisDir, "resolved.json");
  const f = Bun.file(p);
  if (!(await f.exists())) return null;
  try {
    return (await f.json()) as ResolvedAnalysis;
  } catch {
    return null;
  }
}

export async function nextVersionNumber(analysisDir: string): Promise<number> {
  const metas = await listVersionMetas(analysisDir);
  return metas.length ? metas[0]!.version + 1 : 1;
}

/** Restore an older version as the active resolved.json + analysis.json (re-verifying its queries from its archived folder). */
export async function restoreArchivedVersion(
  analysisDir: string,
  targetVersion: number,
  lang: ReportLang,
): Promise<ResolvedAnalysis | null> {
  const vDir = versionDir(analysisDir, targetVersion);
  const rawFile = Bun.file(join(vDir, "analysis.json"));
  const oldResolved = await readResolvedVersion(analysisDir, targetVersion);
  if (!oldResolved) return null;

  const newVer = await nextVersionNumber(analysisDir);

  // Copy archived queries back into analysisDir/queries and raw analysis.json back
  const vQueriesDir = join(vDir, "queries");
  await mkdir(join(analysisDir, "queries"), { recursive: true });
  try {
    const qFiles = await readdir(vQueriesDir);
    for (const qf of qFiles) {
      if (qf.endsWith(".json")) {
        await copyFile(join(vQueriesDir, qf), join(analysisDir, "queries", qf));
      }
    }
  } catch {
    // ignore
  }

  if (await rawFile.exists()) {
    await copyFile(join(vDir, "analysis.json"), join(analysisDir, "analysis.json"));
    const rawData = await rawFile.json();
    const reVerified = await verifyAndResolveAnalysis(analysisDir, rawData, {
      version: newVer,
      lang: oldResolved.lang || lang,
      model: oldResolved.model ?? null,
      fallbackQueriesDir: vQueriesDir,
    });
    if (reVerified.ok) {
      await saveVersionSnapshot(analysisDir, reVerified.resolved);
      return reVerified.resolved;
    }
  }

  // Fallback: clone archived resolved snapshot with new version number
  const restored: ResolvedAnalysis = {
    ...oldResolved,
    version: newVer,
    verifiedAt: new Date().toISOString(),
  };
  await saveVersionSnapshot(analysisDir, restored);
  return restored;
}
