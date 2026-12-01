/**
 * Automated security & export tests:
 * - CSV formula injection (preserves real negative numbers!)
 * - HTML escaping in offline single-file HTML report
 * - Safe Markdown renderer
 * - Path traversal rejection on HTTP API routes
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderSafeMarkdown } from "../src/markdown.ts";
import { AnalysesService } from "../src/analyses.ts";
import { apiRoutes } from "../src/api.ts";
import { renderHtmlReport, sanitizeCsvCell, toSafeCsv } from "../src/export.ts";
import { PythonEnv } from "../src/python.ts";
import { Store } from "../src/store.ts";
import type { AnalysisRecord, ResolvedAnalysis } from "../src/types.ts";

describe("CSV formula injection protection", () => {
  test("neutralizes formula prefixes in text while keeping real negative numbers intact", () => {
    // True negative numbers (JS numbers and pure numeric strings) MUST NOT be prefixed with '
    expect(sanitizeCsvCell(-42.5)).toBe("-42.5");
    expect(sanitizeCsvCell(-100)).toBe("-100");
    expect(sanitizeCsvCell("-123.45")).toBe("-123.45");
    expect(sanitizeCsvCell("-0")).toBe("-0");

    // Dangerous formula/control prefixes in text MUST be prefixed with '
    expect(sanitizeCsvCell("=SUM(A1:A5)")).toBe("'=SUM(A1:A5)");
    expect(sanitizeCsvCell("+1+1")).toBe("'+1+1");
    expect(sanitizeCsvCell("-1+1")).toBe("'-1+1");
    expect(sanitizeCsvCell("-cmd|' /C calc'!A0")).toBe("'-cmd|' /C calc'!A0");
    expect(sanitizeCsvCell("@SUM(1,2)")).toBe("\"'@SUM(1,2)\"");
    expect(sanitizeCsvCell("\t=1+1")).toBe("'\t=1+1");
    expect(sanitizeCsvCell("\r=1+1")).toBe("\"'\r=1+1\"");

    const csv = toSafeCsv(["Label", "Profit"], [
      ["=EVIL()", -250.75],
      ["-2+3", "-19.5"],
    ]);
    expect(csv).toContain("'=EVIL(),-250.75");
    expect(csv).toContain("'-2+3,-19.5");
  });
});

describe("HTML escaping & safe Markdown", () => {
  test("escapes malicious HTML/JS in offline HTML report", () => {
    const xss = '<script>alert("xss")</script><img src=x onerror=alert(1)>';
    const analysis: AnalysisRecord = {
      id: "abc123def456",
      title: xss,
      fileName: `${xss}.csv`,
      fileExt: ".csv",
      fileBytes: 120,
      question: xss,
      rowGrain: "",
      lang: "en",
      model: "claude/junior",
      sessionId: null,
      sessionRuntime: null,
      status: "done",
      currentVersion: 1,
      lastError: null,
      lastErrorDetail: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const resolved: ResolvedAnalysis = {
      version: 1,
      verifiedAt: new Date().toISOString(),
      model: "claude/junior",
      lang: "en",
      title: { rawTemplate: xss, rendered: xss, segments: [{ kind: "text", text: xss }], values: {} },
      summary: [{ rawTemplate: xss, rendered: xss, segments: [{ kind: "text", text: xss }], values: {}, queryIds: ["q1"] }],
      findings: [
        {
          id: "f1",
          title: { rawTemplate: xss, rendered: xss, segments: [{ kind: "text", text: xss }], values: {} },
          importance: "high",
          body: { rawTemplate: xss, rendered: xss, segments: [{ kind: "text", text: xss }], values: {} },
          chart: { type: "bar", query: "q1", x: "cat", y: ["val"], title: xss },
          caveat: xss,
          queryIds: ["q1"],
        },
      ],
      dataIssues: [],
      questions: [],
      queries: {
        q1: {
          id: "q1",
          purpose: xss,
          sql: `SELECT '${xss}' AS cat, 10 AS val`,
          columns: ["cat", "val"],
          rows: [[xss, 10]],
          rowCount: 1,
          truncated: false,
          durationMs: 2,
          verifiedAt: new Date().toISOString(),
        },
      },
      unverifiedNumbers: [],
    };

    const html = renderHtmlReport(analysis, resolved, null, "en");
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
    expect(html).toContain("<svg ");
  });

  test("renderSafeMarkdown escapes HTML and restricts links to http/https", () => {
    const out = renderSafeMarkdown(
      'Hello <script>x</script> [ok](https://example.com/a) and [bad](javascript:alert(1))',
    );
    expect(out).not.toContain("<script>");
    expect(out).not.toContain('href="javascript:');
    expect(out).toContain('<a href="https://example.com/a" target="_blank" rel="noopener noreferrer">ok</a>');
  });
});

describe("API path traversal protection", () => {
  let tmp = "";
  let store: Store;
  let server: ReturnType<typeof Bun.serve>;

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "ta-api-sec-"));
    store = new Store(join(tmp, "app.db"));
    const pyEnv = new PythonEnv(tmp, join(import.meta.dir, "..", "python", "requirements.txt"));
    const svc = new AnalysesService(store, tmp, join(import.meta.dir, ".."), pyEnv, null);
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      routes: {
        ...apiRoutes(svc),
      },
      fetch: () => new Response("Not Found", { status: 404 }),
    });
  });

  afterAll(() => {
    server.stop();
    store.close();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  test("rejects traversal IDs and traversal query IDs", async () => {
    const base = `http://127.0.0.1:${server.port}`;
    const paths = [
      "/api/analyses/..%2F..%2Fetc",
      "/api/analyses/..%2Fapp.db/data",
      "/api/analyses/abc123def456/queries/..%2F..%2Fapp/csv",
      "/api/analyses/abc123def456/export/html",
      "/api/analyses/INVALID_ID/data",
    ];
    for (const p of paths) {
      const res = await fetch(`${base}${p}`);
      expect(res.status).toBe(404);
    }
  });
});
