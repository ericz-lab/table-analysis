#!/usr/bin/env bun
/**
 * Read-only SQL query tool for the Table Analysis agent.
 *
 * Usage:
 *   bun scripts/query.ts --dir <analysisDir> --purpose "<why>" --sql "<SELECT ...>" [--id q1] [--limit 200]
 *
 * Opens <analysisDir>/data.db read-only inside a bounded subprocess, saves the SQL and result
 * to <analysisDir>/queries/<id>.json, and prints a concise JSON response to stdout.
 */
import { mkdir, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DEFAULT_QUERY_MAX_ROWS, DEFAULT_QUERY_TIMEOUT_MS, executeReadOnlyQuery, QUERY_ID_RE } from "../src/sql.ts";

function parseArgs(argv: string[]) {
  const map: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) {
        map[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        const val = argv[i + 1];
        if (val !== undefined && !val.startsWith("--")) {
          map[key] = val;
          i++;
        } else {
          map[key] = "true";
        }
      }
    }
  }
  return map;
}

async function nextQueryId(queriesDir: string): Promise<string> {
  let names: string[] = [];
  try {
    names = await readdir(queriesDir);
  } catch {
    return "q1";
  }
  let maxN = 0;
  for (const name of names) {
    const m = /^q(\d+)\.json$/.exec(name);
    if (m) {
      const n = Number(m[1]);
      if (n > maxN) maxN = n;
    }
  }
  return `q${maxN + 1}`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dirArg = args.dir?.trim();
  const purpose = (args.purpose ?? "").trim();
  const sql = args.sql ?? "";
  const limit = args.limit ? Number(args.limit) : DEFAULT_QUERY_MAX_ROWS;
  const timeoutMs = args.timeout ? Number(args.timeout) : DEFAULT_QUERY_TIMEOUT_MS;

  if (!dirArg || !sql.trim()) {
    console.error(JSON.stringify({ ok: false, code: "bad_args", error: "Usage: bun scripts/query.ts --dir <analysisDir> --purpose <purpose> --sql <SELECT ...> [--id q1]" }));
    process.exit(2);
  }
  if (!purpose) {
    console.error(JSON.stringify({ ok: false, code: "purpose_required", error: "--purpose is required to explain what this query calculates" }));
    process.exit(2);
  }

  const analysisDir = resolve(dirArg);
  const dbPath = join(analysisDir, "data.db");
  const queriesDir = join(analysisDir, "queries");
  await mkdir(queriesDir, { recursive: true });

  const id = args.id ? args.id.trim() : await nextQueryId(queriesDir);
  if (!QUERY_ID_RE.test(id)) {
    console.error(JSON.stringify({ ok: false, code: "invalid_query_id", error: `Query id "${id}" must match ${QUERY_ID_RE}` }));
    process.exit(2);
  }

  const res = await executeReadOnlyQuery(dbPath, sql, {
    maxRows: Number.isFinite(limit) ? limit : DEFAULT_QUERY_MAX_ROWS,
    timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : DEFAULT_QUERY_TIMEOUT_MS,
  });

  if (!res.ok) {
    console.log(JSON.stringify({ ok: false, id, code: res.code, error: res.error, durationMs: res.durationMs }));
    process.exit(1);
  }

  const record = {
    id,
    purpose,
    sql: sql.trim(),
    columns: res.columns,
    rows: res.rows,
    rowCount: res.rowCount,
    truncated: res.truncated,
    durationMs: res.durationMs,
    executedAt: new Date().toISOString(),
  };

  await Bun.write(join(queriesDir, `${id}.json`), JSON.stringify(record, null, 2));

  // Print concise output for the agent (cap printed rows at 50 to keep context lean)
  const previewRows = res.rows.slice(0, 50);
  const out: Record<string, unknown> = {
    ok: true,
    id,
    purpose,
    columns: res.columns,
    rowCount: res.rowCount,
    truncated: res.truncated,
    durationMs: res.durationMs,
    rows: previewRows,
  };
  if (res.rows.length > previewRows.length) {
    out.previewNote = `Showing first ${previewRows.length} of ${res.rows.length} returned rows; all ${res.rows.length} rows saved to queries/${id}.json.`;
  }
  if (res.truncated) {
    out.warning =
      "RESULT TRUNCATED AT ROW LIMIT. Do NOT use this query to compute totals or build full charts; aggregate in SQL with GROUP BY / SUM / COUNT instead.";
  }

  console.log(JSON.stringify(out, null, 2));
}

void main();
