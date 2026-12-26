/** The analyst's command line in a conversation: reading by id, calculating, saving a version, the old chats. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.ts";

const ID = "abc123def456";
let dataDir = "";
const aDir = () => join(dataDir, "analyses", ID);

async function cli(args: string[], input = "", dir = dataDir) {
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "..", "scripts", "cli.ts"), ...args], {
    stdin: new Response(input),
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH ?? "", HOME: dataDir, SPACE_APP_DATA_DIR: dir },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

const report = (title: string, query: string, column = "profit") => {
  const values = { v1: { query, row: 0, column, format: "number" } };
  return JSON.stringify({ title, summary: [{ text: "Profit {{v1}}", values }], findings: [{ id: "f1", title: "F1", importance: "high", text: "Profit {{v1}}", values }] });
};
const withStore = <T>(fn: (s: Store) => T): T => {
  const s = new Store(join(dataDir, "app.db"));
  try {
    return fn(s);
  } finally {
    s.close();
  }
};

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "ta-cli-test-"));
  mkdirSync(aDir(), { recursive: true });
  const db = new Database(join(aDir(), "data.db"), { create: true });
  db.exec("CREATE TABLE t1 (c1 TEXT, c2 REAL, c3 REAL); INSERT INTO t1 VALUES ('East', 300, 100), ('East', 200, 50), ('West', 400, 300);");
  db.close();
  const column = (internalName: string, originalName: string, sqlType: string) => ({ internalName, originalName, type: "text", sqlType, coercionFailures: 0 });
  await Bun.write(
    join(aDir(), "schema.json"),
    JSON.stringify({ fileName: "s.csv", warnings: [], tables: [{ internalName: "t1", originalName: "Sales", rowCount: 3, columnCount: 3, columns: [column("c1", "Region", "TEXT"), column("c2", "Revenue", "REAL"), column("c3", "Cost", "REAL")] }] }),
  );
  withStore((s) => {
    s.addAnalysis({ id: ID, title: "s.csv", fileName: "s.csv", fileExt: ".csv", fileBytes: 9, question: "Which region earns most?", rowGrain: "", lang: "en", model: null, status: "profiled" });
    s.addMessage({ analysisId: ID, role: "user", text: "Only the East, please", status: "done" });
  });
});
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

describe("scripts/cli.ts", () => {
  test("lists and reads an analysis, its tables and rows, before it has a report", async () => {
    expect((await cli(["list"])).out).toContain(`${ID}  s.csv  [profiled]`);
    expect((await cli(["list", "--search", "nothing"])).out.trim()).toBe("none");
    expect((await cli(["show", ID])).out).toContain("No report yet");
    expect((await cli(["tables", ID])).out).toContain('`c2`: original="Revenue"');
    const rows = await cli(["rows", ID, "--search", "East", "--sort", "c2"]);
    expect(rows.out).toContain('t1 "Sales": 2 rows');
    expect(rows.out.indexOf("| East | 200 | 50 |")).toBeLessThan(rows.out.indexOf("| East | 300 | 100 |"));
  });

  test("calculates without writing, and refuses anything but a SELECT", async () => {
    const r = await cli(["query", ID, "--sql", "SELECT c1 AS region, SUM(c2 - c3) AS profit FROM t1 GROUP BY c1 ORDER BY 2 DESC"]);
    expect(r.out).toContain("| East | 350 |");
    expect(readdirSync(aDir())).not.toContain("queries");
    const bad = await cli(["query", ID, "--sql", "DELETE FROM t1"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("sql_not_select");
    expect((await cli(["query", ID, "--sql", "SELECT 1", "--keep"])).err).toContain("--purpose");
  });

  test("saves a checked report as the next version; a refused one changes nothing", async () => {
    const kept = await cli(["query", ID, "--sql", "SELECT SUM(c2 - c3) AS profit FROM t1", "--keep", "--purpose", "Total profit"]);
    expect(kept.out).toContain("kept as q1");
    const refused = await cli(["save", ID], report("Wrong", "q1", "no_such_column"));
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("no_such_column");
    expect(readdirSync(aDir())).not.toContain("analysis.json");
    expect(withStore((s) => s.analysis(ID)!.currentVersion)).toBe(0);

    expect((await cli(["save", ID], report("First", "q1"))).out).toContain("saved as version 1: First");
    expect((await cli(["save", ID], report("Second", "q1"))).out).toContain("saved as version 2: Second");
    expect(withStore((s) => s.analysis(ID))).toMatchObject({ title: "Second", currentVersion: 2, status: "done" });
    const shown = (await cli(["show", ID])).out;
    expect(shown).toContain("- Profit 450");
    expect(shown).toContain("SELECT SUM(c2 - c3) AS profit FROM t1");
    expect((await cli(["show", ID, "--version", "1"])).out).toContain("# First");
    expect(JSON.parse((await cli(["show", ID, "--version", "1", "--json"])).out).title).toBe("First");
  });

  test("keeps out of a run that is going on", async () => {
    const m = withStore((s) => s.addMessage({ analysisId: ID, role: "agent", text: "", status: "running" }));
    const save = await cli(["save", ID], report("Third", "q1"));
    expect(save.code).toBe(1);
    expect(save.err).toContain("a run of this analysis is going on");
    expect((await cli(["query", ID, "--sql", "SELECT 1", "--keep", "--purpose", "x"])).code).toBe(1);
    expect((await cli(["query", ID, "--sql", "SELECT 1 AS one"])).out).toContain("| 1 |");
    withStore((s) => s.finishMessage(m.id, "stopped"));
  });

  test("shows the app's former chats, and says what it cannot find", async () => {
    expect((await cli(["chats"])).out).toContain(ID);
    expect((await cli(["chats", ID])).out).toContain("Only the East, please");
    expect((await cli(["show", "../../etc"])).err).toContain("no analysis");
    const empty = mkdtempSync(join(dataDir, "empty-"));
    expect((await cli(["list"], "", empty)).code).toBe(1);
    expect(readdirSync(empty)).toEqual([]);
  });
});
