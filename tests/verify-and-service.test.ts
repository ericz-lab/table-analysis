/**
 * Automated tests for server-side SQL re-execution (forged query detection), invalid references,
 * stale analysis.json rejection, max-1 automatic repair, Codex stream-end resilience,
 * quota error stopping, and version history / restore.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AnalysesService } from "../src/analyses.ts";
import { PythonEnv } from "../src/python.ts";
import type { RunStream, Space } from "../src/space.ts";
import { Store } from "../src/store.ts";
import { restoreArchivedVersion, saveVersionSnapshot, verifyAndResolveAnalysis } from "../src/verify.ts";

let tmpRoot = "";

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "ta-verify-test-"));
});

afterAll(() => {
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
});

function createSampleAnalysisDir(name: string): string {
  const dir = join(tmpRoot, name);
  mkdirSync(join(dir, "queries"), { recursive: true });
  const db = new Database(join(dir, "data.db"), { create: true });
  db.exec("CREATE TABLE t1 (c1 TEXT, c2 REAL, c3 REAL);");
  db.exec(`
    INSERT INTO t1 VALUES ('East', 300, 100);
    INSERT INTO t1 VALUES ('East', 200, 50);
    INSERT INTO t1 VALUES ('West', 400, 300);
  `);
  db.close();
  return dir;
}

describe("Server-side verification & anti-forgery", () => {
  test("ignores forged query results written by agent and uses server-recomputed SQL values", async () => {
    const dir = createSampleAnalysisDir("forged");
    // Agent writes a FORGED result (total_profit = 999999) into queries/q1.json,
    // while the real SQL calculates East profit = (300-100)+(200-50) = 350!
    await Bun.write(
      join(dir, "queries", "q1.json"),
      JSON.stringify({
        id: "q1",
        purpose: "Profit by region",
        sql: "SELECT c1 AS region, SUM(c2 - c3) AS profit, SUM(c2 - c3) * 1.0 / (SELECT SUM(c2 - c3) FROM t1) AS share FROM t1 GROUP BY c1 ORDER BY profit DESC",
        columns: ["region", "profit", "share"],
        rows: [
          ["East", 999999, 0.99],
          ["West", 1, 0.01],
        ],
        rowCount: 2,
        truncated: false,
      }),
    );

    const raw = {
      title: "Regional Profit Analysis",
      summary: [
        {
          text: "East leads with profit {{v1}} ({{v2}} of total).",
          values: {
            v1: { query: "q1", row: 0, column: "profit", format: "number" },
            v2: { query: "q1", row: 0, column: "share", format: "percent" },
          },
        },
      ],
      findings: [
        {
          id: "f1",
          title: "East generates {{v1}} profit",
          titleValues: { v1: { query: "q1", row: 0, column: "profit", format: "number" } },
          importance: "high",
          text: "East profit is {{v1}} vs West {{v2}}.",
          values: {
            v1: { query: "q1", row: 0, column: "profit", format: "number" },
            v2: { query: "q1", row: 1, column: "profit", format: "number" },
          },
          chart: { type: "bar", query: "q1", x: "region", y: ["profit"], title: "Profit by Region" },
        },
      ],
      dataIssues: [],
      questions: [],
    };

    const res = await verifyAndResolveAnalysis(dir, raw, { version: 1, lang: "en", model: "claude/junior" });
    expect(res.ok).toBe(true);
    if (res.ok) {
      // Must show REAL SQL values: East=350 (77.8%), West=100 — NEVER forged 999999!
      expect(res.resolved.summary[0]!.rendered).toContain("350");
      expect(res.resolved.summary[0]!.rendered).toContain("77.8%");
      expect(res.resolved.summary[0]!.rendered).not.toContain("999999");
      expect(res.resolved.queries.q1!.rows[0]![1]).toBe(350);
      expect(res.resolved.queries.q1!.rows[1]![1]).toBe(100);
    }
  });

  test("rejects invalid references, wrong column names, out-of-range rows, and truncated chart queries", async () => {
    const dir = createSampleAnalysisDir("invalid-refs");
    await Bun.write(
      join(dir, "queries", "q1.json"),
      JSON.stringify({
        id: "q1",
        purpose: "Regions",
        sql: "SELECT c1 AS region, c2 AS sales FROM t1",
      }),
    );

    const bad = {
      title: "Broken Report",
      summary: [
        {
          text: "Missing ref {{v1}} and bad col {{v2}} and bad row {{v3}}",
          values: {
            v1: { query: "q_missing", row: 0, column: "sales", format: "number" },
            v2: { query: "q1", row: 0, column: "nonexistent", format: "number" },
            v3: { query: "q1", row: 99, column: "sales", format: "number" },
          },
        },
      ],
      findings: [
        {
          id: "f1",
          title: "Bad numeric format on text column",
          importance: "high",
          text: "Region as number {{v1}}",
          values: { v1: { query: "q1", row: 0, column: "region", format: "number" } },
          chart: { type: "bar", query: "q1", x: "missing_x", y: ["sales"], title: "Chart" },
        },
      ],
    };

    const res = await verifyAndResolveAnalysis(dir, bad, { version: 1, lang: "en", model: null });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors.some((e) => e.includes("q_missing"))).toBe(true);
    }

    // Truncated query refused for charts (generate > 200 rows via recursive CTE)
    await Bun.write(
      join(dir, "queries", "q_trunc.json"),
      JSON.stringify({
        id: "q_trunc",
        purpose: "Too many raw rows",
        sql: "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM r WHERE n < 250) SELECT n, n*2 AS val FROM r",
      }),
    );
    const truncReport = {
      title: "Truncated Chart Test",
      summary: [{ text: "Row 0 is {{v1}}", values: { v1: { query: "q_trunc", row: 0, column: "val", format: "number" } } }],
      findings: [
        {
          id: "f1",
          title: "Chart on truncated query",
          importance: "medium",
          text: "First value {{v1}}",
          values: { v1: { query: "q_trunc", row: 0, column: "val", format: "number" } },
          chart: { type: "line", query: "q_trunc", x: "n", y: ["val"], title: "Truncated Line" },
        },
      ],
    };
    const resT = await verifyAndResolveAnalysis(dir, truncReport, { version: 1, lang: "en", model: null });
    expect(resT.ok).toBe(false);
    if (!resT.ok) {
      expect(resT.errors.some((e) => /truncated/i.test(e))).toBe(true);
    }
  });

  test("version snapshots preserve each version's queries and restore cleanly", async () => {
    const dir = createSampleAnalysisDir("versions");
    await Bun.write(
      join(dir, "queries", "q1.json"),
      JSON.stringify({ id: "q1", purpose: "v1 sum", sql: "SELECT SUM(c2) AS total FROM t1" }),
    );
    const rawV1 = {
      title: "Version One",
      summary: [{ text: "Sales {{v1}}", values: { v1: { query: "q1", row: 0, column: "total", format: "number" } } }],
      findings: [
        { id: "f1", title: "V1", importance: "high", text: "Sales {{v1}}", values: { v1: { query: "q1", row: 0, column: "total", format: "number" } } },
      ],
    };
    await Bun.write(join(dir, "analysis.json"), JSON.stringify(rawV1));
    const v1 = await verifyAndResolveAnalysis(dir, rawV1, { version: 1, lang: "en", model: null });
    expect(v1.ok).toBe(true);
    if (v1.ok) await saveVersionSnapshot(dir, v1.resolved);

    // Overwrite q1.json in v2 with a completely different query
    await Bun.write(
      join(dir, "queries", "q1.json"),
      JSON.stringify({ id: "q1", purpose: "v2 cost", sql: "SELECT SUM(c3) AS total FROM t1" }),
    );
    const rawV2 = {
      title: "Version Two",
      summary: [{ text: "Cost {{v1}}", values: { v1: { query: "q1", row: 0, column: "total", format: "number" } } }],
      findings: [
        { id: "f1", title: "V2", importance: "high", text: "Cost {{v1}}", values: { v1: { query: "q1", row: 0, column: "total", format: "number" } } },
      ],
    };
    await Bun.write(join(dir, "analysis.json"), JSON.stringify(rawV2));
    const v2 = await verifyAndResolveAnalysis(dir, rawV2, { version: 2, lang: "en", model: null });
    expect(v2.ok).toBe(true);
    if (v2.ok) await saveVersionSnapshot(dir, v2.resolved);

    // Restore v1 -> becomes v3 with v1's original query (total = 900, not 450)
    const restored = await restoreArchivedVersion(dir, 1, "en");
    expect(restored).not.toBeNull();
    expect(restored!.version).toBe(3);
    expect(restored!.title.rendered).toBe("Version One");
    expect(restored!.summary[0]!.rendered).toContain("900");
  });
});

describe("Service turn lifecycle: stale file rejection, max-1 auto-repair, Codex quirk, quota stop", () => {
  function setupService(fakeSpace: Space) {
    const subRoot = mkdtempSync(join(tmpRoot, "svc-"));
    const store = new Store(join(subRoot, "app.db"));
    const pyEnv = new PythonEnv(subRoot, join(import.meta.dir, "..", "python", "requirements.txt"));
    const svc = new AnalysesService(store, subRoot, join(import.meta.dir, ".."), pyEnv, fakeSpace, "analyst", { retryMs: 10 });

    const id = "abc123def456";
    const aDir = join(subRoot, "analyses", id);
    mkdirSync(join(aDir, "queries"), { recursive: true });
    const db = new Database(join(aDir, "data.db"), { create: true });
    db.exec("CREATE TABLE t1 (c1 TEXT, c2 REAL); INSERT INTO t1 VALUES ('A', 100);");
    db.close();
    Bun.write(
      join(aDir, "schema.json"),
      JSON.stringify({ fileName: "t.csv", tables: [{ internalName: "t1", originalName: "Sheet1", csvFile: "sheets/t1.csv", headerRow: 0, rowCount: 1, columnCount: 2, columns: [], warnings: [] }], warnings: [] }),
    );
    Bun.write(
      join(aDir, "profile.json"),
      JSON.stringify({ generatedAt: new Date().toISOString(), fileName: "t.csv", tableCount: 1, totalRows: 1, issues: [], tables: [] }),
    );
    store.addAnalysis({
      id,
      title: "Test",
      fileName: "t.csv",
      fileExt: ".csv",
      fileBytes: 100,
      question: "Analyze",
      rowGrain: "",
      lang: "en",
      model: null,
      status: "profiled",
    });
    return { svc, store, id, aDir };
  }

  function makeStream(lines: string[], runId = "run-1"): RunStream {
    async function* gen() {
      let seq = 1;
      for (const data of lines) yield { seq: seq++, data };
    }
    return { runId, events: gen() };
  }

  test("does NOT treat an unchanged old analysis.json as a new turn's success", async () => {
    let callCount = 0;
    const space: Space = {
      async chat() {
        callCount++;
        if (callCount === 1) {
          // Turn 1 writes valid q1 + analysis.json
          await Bun.write(join(aDir, "queries", "q1.json"), JSON.stringify({ id: "q1", purpose: "sum", sql: "SELECT SUM(c2) AS s FROM t1" }));
          await Bun.write(
            join(aDir, "analysis.json"),
            JSON.stringify({
              title: "Turn 1",
              summary: [{ text: "Sum {{v1}}", values: { v1: { query: "q1", row: 0, column: "s", format: "number" } } }],
              findings: [{ id: "f1", title: "F1", importance: "high", text: "Sum {{v1}}", values: { v1: { query: "q1", row: 0, column: "s", format: "number" } } }],
            }),
          );
          return makeStream([JSON.stringify({ type: "system", subtype: "init", session_id: "sess-1" }), JSON.stringify({ type: "done" })], "r1");
        }
        // Turn 2 ends WITHOUT touching analysis.json!
        return makeStream([JSON.stringify({ type: "done" })], "r2");
      },
      async attach() {
        return makeStream([]);
      },
      async stop() {},
      async models() {
        return { options: [], defaultRuntime: "claude" };
      },
    };

    const { svc, store, id, aDir } = setupService(space);
    await svc.sendFollowUp(id, "First question");
    await Promise.all(Array.from(svc.pending));
    expect(store.analysis(id)!.currentVersion).toBe(1);

    await svc.sendFollowUp(id, "Second question");
    await Promise.all(Array.from(svc.pending));
    const msgs = store.messages(id);
    const lastMsg = msgs[msgs.length - 1]!;
    expect(lastMsg.status).toBe("failed");
    expect(lastMsg.error).toBe("no_analysis");
    // Version stays 1 — stale file was NOT accepted as v2!
    expect(store.analysis(id)!.currentVersion).toBe(1);
    store.close();
  });

  test("automatically repairs invalid analysis.json at most once, and succeeds on Codex stream-end quirk", async () => {
    let calls = 0;
    const space: Space = {
      async chat() {
        calls++;
        await Bun.write(join(aDir, "queries", "q1.json"), JSON.stringify({ id: "q1", purpose: "sum", sql: "SELECT SUM(c2) AS s FROM t1" }));
        if (calls === 1) {
          // Invalid placeholder reference
          await Bun.write(
            join(aDir, "analysis.json"),
            JSON.stringify({
              title: "Broken",
              summary: [{ text: "Sum {{v1}}", values: { v1: { query: "q1", row: 0, column: "wrong_col", format: "number" } } }],
              findings: [{ id: "f1", title: "F1", importance: "high", text: "ok" }],
            }),
          );
          return makeStream([JSON.stringify({ type: "system", subtype: "init", session_id: "sess-repair" }), JSON.stringify({ type: "done" })], "r1");
        }
        // Repair turn writes valid analysis.json, even though Codex emits "stream ended without turn.completed"
        await Bun.write(
          join(aDir, "analysis.json"),
          JSON.stringify({
            title: "Fixed Report",
            summary: [{ text: "Sum {{v1}}", values: { v1: { query: "q1", row: 0, column: "s", format: "number" } } }],
            findings: [{ id: "f1", title: "F1", importance: "high", text: "Sum {{v1}}", values: { v1: { query: "q1", row: 0, column: "s", format: "number" } } }],
          }),
        );
        return makeStream(
          [
            JSON.stringify({ type: "error", error: "Codex stream ended without turn.completed" }),
            JSON.stringify({ type: "done" }),
          ],
          "r2",
        );
      },
      async attach() {
        return makeStream([]);
      },
      async stop() {},
      async models() {
        return { options: [], defaultRuntime: "codex" };
      },
    };

    const { svc, store, id, aDir } = setupService(space);
    await svc.sendFollowUp(id, "Run analysis");
    // Wait for both initial turn and spawned repair turn
    while (svc.pending.size > 0) await Promise.all(Array.from(svc.pending));

    expect(calls).toBe(2);
    expect(store.analysis(id)!.status).toBe("done");
    expect(store.analysis(id)!.currentVersion).toBe(1);
    expect(store.analysis(id)!.title).toBe("Fixed Report");
    store.close();
  });

  test("stops immediately on quota error without retrying", async () => {
    let calls = 0;
    const space: Space = {
      async chat() {
        calls++;
        return makeStream(
          [
            JSON.stringify({ type: "error", error: "Usage limit exceeded: quota reached for this billing window" }),
            JSON.stringify({ type: "done" }),
          ],
          "r-quota",
        );
      },
      async attach() {
        return makeStream([]);
      },
      async stop() {},
      async models() {
        return { options: [], defaultRuntime: "codex" };
      },
    };
    const { svc, store, id } = setupService(space);
    await svc.sendFollowUp(id, "Analyze");
    while (svc.pending.size > 0) await Promise.all(Array.from(svc.pending));
    expect(calls).toBe(1);
    const a = store.analysis(id)!;
    expect(a.status).toBe("failed");
    expect(a.lastError).toBe("quota_exceeded");
    expect(a.lastErrorDetail).toContain("quota reached");
    store.close();
  });
});
