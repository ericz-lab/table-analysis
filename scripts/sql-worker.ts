/**
 * Isolated child process worker that executes one read-only SQLite query and exits.
 * Killed with SIGKILL by the parent process if it exceeds the timeout.
 */
import { Database } from "bun:sqlite";

type WorkerRequest = {
  dbPath: string;
  sql: string;
  maxRows: number;
  params?: unknown[];
};

function sanitizeCell(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "bigint") {
    const num = Number(v);
    return Number.isSafeInteger(num) ? num : v.toString();
  }
  if (v instanceof Uint8Array) return `<blob ${v.byteLength} bytes>`;
  return v;
}

async function main() {
  const raw = await new Response(Bun.stdin.stream()).text();
  const req = JSON.parse(raw) as WorkerRequest;
  let db: Database | null = null;
  try {
    db = new Database(req.dbPath, { readonly: true });
    db.exec("PRAGMA query_only = ON;");
    const stmt = db.query(req.sql);
    const params = Array.isArray(req.params) ? (req.params as (string | number | null | Uint8Array)[]) : [];
    const columns = stmt.columnNames;
    const rows: unknown[][] = [];
    let truncated = false;
    let count = 0;

    for (const row of stmt.iterate(...params)) {
      if (count >= req.maxRows) {
        truncated = true;
        break;
      }
      const obj = row as Record<string, unknown>;
      const arr = columns.map((col) => sanitizeCell(obj[col]));
      rows.push(arr);
      count++;
    }

    process.stdout.write(
      JSON.stringify({
        ok: true,
        columns,
        rows,
        rowCount: rows.length,
        truncated,
      }),
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    process.stdout.write(JSON.stringify({ ok: false, code: "sql_error", error: msg }));
    process.exitCode = 1;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

void main();
