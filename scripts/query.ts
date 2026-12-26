#!/usr/bin/env bun
/**
 * Read-only SQL query tool for the Table Analysis agent in a run of an analysis (in a conversation: scripts/cli.ts).
 *
 * Usage:
 *   bun scripts/query.ts --dir <analysisDir> --purpose "<why>" --sql "<SELECT ...>" [--id q1] [--limit 200]
 *
 * Opens <analysisDir>/data.db read-only inside a bounded subprocess, saves the SQL and result
 * to <analysisDir>/queries/<id>.json, and prints a concise JSON response to stdout.
 */
import { resolve } from "node:path";
import { keepQuery, TRUNCATED_WARNING } from "../src/queries.ts";
import { DEFAULT_QUERY_MAX_ROWS, DEFAULT_QUERY_TIMEOUT_MS, QUERY_ID_RE } from "../src/sql.ts";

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

  const id0 = args.id?.trim();
  if (id0 !== undefined && !QUERY_ID_RE.test(id0)) {
    console.error(JSON.stringify({ ok: false, code: "invalid_query_id", error: `Query id "${id0}" must match ${QUERY_ID_RE}` }));
    process.exit(2);
  }

  const { id, res } = await keepQuery(resolve(dirArg), {
    id: id0,
    purpose,
    sql,
    maxRows: Number.isFinite(limit) ? limit : DEFAULT_QUERY_MAX_ROWS,
    timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : DEFAULT_QUERY_TIMEOUT_MS,
  });

  if (!res.ok) {
    console.log(JSON.stringify({ ok: false, id, code: res.code, error: res.error, durationMs: res.durationMs }));
    process.exit(1);
  }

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
    out.warning = TRUNCATED_WARNING;
  }

  console.log(JSON.stringify(out, null, 2));
}

void main();
