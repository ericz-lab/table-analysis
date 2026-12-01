/**
 * Strict read-only SQL validator and isolated subprocess executor for analysis SQLite databases.
 * Shared by scripts/query.ts (agent tool), src/verify.ts (server re-execution), and the Data tab.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

export const DEFAULT_QUERY_TIMEOUT_MS = 5_000;
export const DEFAULT_QUERY_MAX_ROWS = 200;
export const MAX_SQL_LENGTH = 20_000;

export const QUERY_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/;

const FORBIDDEN_KEYWORDS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "DROP",
  "ALTER",
  "CREATE",
  "REPLACE",
  "ATTACH",
  "DETACH",
  "PRAGMA",
  "VACUUM",
  "REINDEX",
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "SAVEPOINT",
  "RELEASE",
  "TRIGGER",
  "ANALYZE",
  "LOAD_EXTENSION",
]);

export type SqlCheckResult = { ok: true; normalizedSql: string } | { ok: false; code: string; error: string };

/**
 * Tokenize SQL skipping string literals, quoted identifiers, and comments,
 * enforcing a single SELECT or WITH ... SELECT statement with no write/pragma/attach operations.
 */
export function validateReadOnlySql(rawSql: string): SqlCheckResult {
  if (typeof rawSql !== "string") return { ok: false, code: "sql_empty", error: "SQL must be a string" };
  const trimmed = rawSql.trim();
  if (!trimmed) return { ok: false, code: "sql_empty", error: "SQL statement is empty" };
  if (trimmed.length > MAX_SQL_LENGTH) {
    return { ok: false, code: "sql_too_long", error: `SQL exceeds ${MAX_SQL_LENGTH} characters` };
  }

  // Strip a single trailing semicolon (ignoring trailing comments/whitespace)
  let sql = trimmed;
  const keywords: string[] = [];
  let i = 0;
  const n = sql.length;
  let semicolonCount = 0;
  let lastSemicolonIndex = -1;
  let hasContentAfterSemicolon = false;

  while (i < n) {
    const ch = sql[i]!;
    const next = i + 1 < n ? sql[i + 1]! : "";

    // Whitespace
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Line comment --
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }

    // Block comment /* ... */
    if (ch === "/" && next === "*") {
      i += 2;
      let closed = false;
      while (i + 1 < n) {
        if (sql[i] === "*" && sql[i + 1] === "/") {
          i += 2;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return { ok: false, code: "sql_syntax", error: "Unterminated block comment in SQL" };
      continue;
    }

    // If we already saw a semicolon and encounter any non-whitespace/non-comment token -> multiple statements!
    if (semicolonCount > 0) {
      hasContentAfterSemicolon = true;
      break;
    }

    // Semicolon
    if (ch === ";") {
      semicolonCount++;
      lastSemicolonIndex = i;
      i++;
      continue;
    }

    // Single-quoted string literal '...' (doubled '' escapes)
    if (ch === "'") {
      i++;
      let closed = false;
      while (i < n) {
        if (sql[i] === "'") {
          if (i + 1 < n && sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return { ok: false, code: "sql_syntax", error: "Unterminated string literal in SQL" };
      continue;
    }

    // Double-quoted identifier "..." or backtick `...` or bracket [...]
    if (ch === '"' || ch === "`" || ch === "[") {
      const closeCh = ch === "[" ? "]" : ch;
      i++;
      let closed = false;
      while (i < n) {
        if (sql[i] === closeCh) {
          if (closeCh !== "]" && i + 1 < n && sql[i + 1] === closeCh) {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return { ok: false, code: "sql_syntax", error: "Unterminated identifier in SQL" };
      continue;
    }

    // Identifier / keyword token
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i++;
      while (i < n && /[A-Za-z0-9_]/.test(sql[i]!)) i++;
      const word = sql.slice(start, i).toUpperCase();
      keywords.push(word);
      continue;
    }

    i++;
  }

  if (hasContentAfterSemicolon) {
    return { ok: false, code: "sql_multi_statement", error: "Multiple SQL statements are not allowed" };
  }
  if (lastSemicolonIndex >= 0) {
    sql = sql.slice(0, lastSemicolonIndex).trim();
  }
  if (!keywords.length) {
    return { ok: false, code: "sql_empty", error: "SQL contains no executable statement" };
  }

  const first = keywords[0]!;
  if (first !== "SELECT" && first !== "WITH") {
    return { ok: false, code: "sql_not_select", error: `Only SELECT or WITH ... SELECT statements are allowed (got ${first})` };
  }

  if (first === "WITH" && !keywords.includes("SELECT")) {
    return { ok: false, code: "sql_not_select", error: "WITH clause must contain a SELECT statement" };
  }

  for (const kw of keywords) {
    if (FORBIDDEN_KEYWORDS.has(kw)) {
      return { ok: false, code: "sql_forbidden", error: `Forbidden SQL keyword or function: ${kw}` };
    }
  }

  return { ok: true, normalizedSql: sql };
}

export type QueryExecSuccess = {
  ok: true;
  columns: string[];
  rows: unknown[][];
  rowCount: number;
  truncated: boolean;
  durationMs: number;
};

export type QueryExecFailure = {
  ok: false;
  code: string;
  error: string;
  durationMs: number;
};

export type QueryExecResult = QueryExecSuccess | QueryExecFailure;

const WORKER_PATH = join(import.meta.dir, "..", "scripts", "sql-worker.ts");

/**
 * Run a validated read-only SQL query against `dbPath` inside an isolated Bun subprocess
 * with strict timeout (SIGKILL on expiry) and row cap.
 */
export async function executeReadOnlyQuery(
  dbPath: string,
  rawSql: string,
  opts: { timeoutMs?: number; maxRows?: number; params?: unknown[] } = {},
): Promise<QueryExecResult> {
  const started = Date.now();
  const check = validateReadOnlySql(rawSql);
  if (!check.ok) {
    return { ok: false, code: check.code, error: check.error, durationMs: Date.now() - started };
  }
  if (!existsSync(dbPath)) {
    return { ok: false, code: "db_not_found", error: "Analysis database not found", durationMs: Date.now() - started };
  }

  const timeoutMs = Math.max(100, Math.min(opts.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS, 60_000));
  const maxRows = Math.max(1, Math.min(opts.maxRows ?? DEFAULT_QUERY_MAX_ROWS, 5_000));

  const payload = JSON.stringify({
    dbPath,
    sql: check.normalizedSql,
    maxRows,
    params: opts.params ?? [],
  });

  const proc = Bun.spawn([process.execPath, WORKER_PATH], {
    stdin: new Response(payload),
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH ?? "",
      TMPDIR: process.env.TMPDIR ?? "/tmp",
    },
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      // already exited
    }
  }, timeoutMs);

  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  const durationMs = Date.now() - started;

  if (timedOut) {
    return {
      ok: false,
      code: "query_timeout",
      error: `Query exceeded the ${timeoutMs} ms time limit and was terminated`,
      durationMs,
    };
  }

  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(stdout.trim()) as Record<string, unknown>;
  } catch {
    parsed = null;
  }

  if (code !== 0 || !parsed || parsed.ok !== true) {
    const errMsg =
      (parsed && typeof parsed.error === "string" && parsed.error) ||
      stderr.trim().slice(0, 400) ||
      `SQL worker exited with code ${code}`;
    const errCode = (parsed && typeof parsed.code === "string" && parsed.code) || "sql_error";
    return { ok: false, code: errCode, error: errMsg, durationMs };
  }

  return {
    ok: true,
    columns: Array.isArray(parsed.columns) ? (parsed.columns as string[]) : [],
    rows: Array.isArray(parsed.rows) ? (parsed.rows as unknown[][]) : [],
    rowCount: typeof parsed.rowCount === "number" ? parsed.rowCount : 0,
    truncated: Boolean(parsed.truncated),
    durationMs,
  };
}
