/**
 * Automated tests for read-only SQL validator, subprocess timeout killing, truncation marking,
 * and the scripts/query.ts CLI tool.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeReadOnlyQuery, validateReadOnlySql } from "../src/sql.ts";

let tmpDir = "";
let dbPath = "";

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "ta-sql-test-"));
  dbPath = join(tmpDir, "data.db");
  const db = new Database(dbPath, { create: true });
  db.exec("CREATE TABLE t1 (c1 TEXT, c2 REAL);");
  const ins = db.query("INSERT INTO t1 VALUES (?, ?)");
  for (let i = 1; i <= 50; i++) ins.run(`item-${i}`, i * 10);
  db.close();
});

afterAll(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe("Read-only SQL validation & execution", () => {
  test("allows single SELECT and WITH ... SELECT", () => {
    expect(validateReadOnlySql("SELECT c1, SUM(c2) FROM t1 GROUP BY c1;").ok).toBe(true);
    expect(validateReadOnlySql("WITH agg AS (SELECT c1, c2 FROM t1) SELECT * FROM agg").ok).toBe(true);
    // String literal containing forbidden words should be allowed
    expect(validateReadOnlySql("SELECT * FROM t1 WHERE c1 = 'DROP TABLE; ATTACH'").ok).toBe(true);
  });

  test("rejects writes, multi-statement, ATTACH, PRAGMA, and load_extension", () => {
    const forbidden = [
      "INSERT INTO t1 VALUES ('x', 1)",
      "UPDATE t1 SET c2 = 0",
      "DELETE FROM t1",
      "DROP TABLE t1",
      "CREATE TABLE evil (x INT)",
      "ALTER TABLE t1 ADD COLUMN x INT",
      "SELECT 1; DROP TABLE t1",
      "SELECT 1; SELECT 2",
      "ATTACH DATABASE '/tmp/other.db' AS other",
      "PRAGMA table_info(t1)",
      "SELECT load_extension('/tmp/evil.so')",
      "WITH x AS (SELECT 1) DELETE FROM t1",
    ];
    for (const sql of forbidden) {
      const check = validateReadOnlySql(sql);
      expect(check.ok).toBe(false);
    }
  });

  test("marks truncated results accurately when rows exceed maxRows", async () => {
    const res = await executeReadOnlyQuery(dbPath, "SELECT c1, c2 FROM t1 ORDER BY c2", { maxRows: 10 });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.rowCount).toBe(10);
      expect(res.truncated).toBe(true);
    }

    const full = await executeReadOnlyQuery(dbPath, "SELECT c1, c2 FROM t1 ORDER BY c2", { maxRows: 100 });
    expect(full.ok).toBe(true);
    if (full.ok) {
      expect(full.rowCount).toBe(50);
      expect(full.truncated).toBe(false);
    }
  });

  test("kills runaway query subprocess when timeout is exceeded", async () => {
    const slowSql = `
      WITH RECURSIVE cnt(x) AS (
        SELECT 1
        UNION ALL
        SELECT x + 1 FROM cnt WHERE x < 50000000
      )
      SELECT SUM(x) FROM cnt
    `;
    const res = await executeReadOnlyQuery(dbPath, slowSql, { timeoutMs: 250 });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("query_timeout");
    }
  });

  test("scripts/query.ts CLI runs read-only query and writes queries/q1.json", async () => {
    const queryScript = join(import.meta.dir, "..", "scripts", "query.ts");
    const proc = Bun.spawn(
      [
        process.execPath,
        queryScript,
        "--dir",
        tmpDir,
        "--purpose",
        "Total sum of c2",
        "--sql",
        "SELECT COUNT(*) AS n, SUM(c2) AS total FROM t1",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(exitCode).toBe(0);
    const out = JSON.parse(stdout) as { ok: boolean; id: string; rows: unknown[][] };
    expect(out.ok).toBe(true);
    expect(out.id).toBe("q1");
    expect(out.rows[0]).toEqual([50, 12750]);

    const saved = (await Bun.file(join(tmpDir, "queries", "q1.json")).json()) as { purpose: string; rows: unknown[][] };
    expect(saved.purpose).toBe("Total sum of c2");
    expect(saved.rows[0]).toEqual([50, 12750]);
  });
});
