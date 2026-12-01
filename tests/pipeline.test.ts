/**
 * Automated tests for CSV/XLSX import, encoding, type coercion, safety limits,
 * formula/merged-cell warnings, and Python quality profiling exactness.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
setDefaultTimeout(180_000);
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PythonEnv } from "../src/python.ts";
import type { InspectResult, ProfileResult, SchemaInfo } from "../src/types.ts";

const appDir = join(import.meta.dir, "..");
const toolScript = join(appDir, "python", "table_tool.py");
const skillsDir = join(appDir, "skills");

let tmpRoot = "";
let pyEnv: PythonEnv;

async function runPyHelper(code: string, args: string[] = []) {
  await pyEnv.ensure();
  const proc = Bun.spawn([pyEnv.python, "-I", "-c", code, ...args], {
    env: pyEnv.scriptEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) throw new Error(`py helper failed (${exitCode}): ${stderr}`);
  return stdout;
}

beforeAll(async () => {
  tmpRoot = mkdtempSync(join(tmpdir(), "ta-pipe-test-"));
  pyEnv = new PythonEnv(join(tmpRoot, "data"), join(appDir, "python", "requirements.txt"));
  await pyEnv.ensure();
});

afterAll(() => {
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
});

describe("Python import, edge cases & quality profiling", () => {
  test("GB18030 CSV with Chinese headers, dates, currency, percent, leading zeros, and long IDs", async () => {
    const dir = join(tmpRoot, "case-gb18030");
    const csvPath = join(dir, "sales.csv");
    const inspectPath = join(dir, "inspect.json");
    const configPath = join(dir, "config.json");
    const profilePath = join(dir, "profile.json");

    await runPyHelper(
      `
import pathlib, sys
p = pathlib.Path(sys.argv[1])
p.parent.mkdir(parents=True, exist_ok=True)
rows = [
    "订单号,客户身份证,日期,地区,销售额,折扣率",
    "000123,110105199001011234,2026年3月1日,华东,\\\"¥1,250.50\\\",12.5%",
    "000124,110105199001015678,2026年3月15日,华北,\\\"¥2,000.00\\\",10%",
    "000125,110105199001019012,2026年4月2日,华东,无效金额,5%",
    "000126,110105199001013456,2026年4月5日,华南,\\\"¥3,100.00\\\",8%",
    "000127,110105199001017890,2026年4月8日,西南,\\\"¥980.00\\\",15%",
]
p.write_bytes(("\\n".join(rows) + "\\n").encode("gb18030"))
`,
      [csvPath],
    );

    const insRes = await pyEnv.runTool(toolScript, ["inspect", "--input", csvPath, "--output", inspectPath]);
    expect(insRes.code).toBe(0);
    const ins = (await Bun.file(inspectPath).json()) as InspectResult;
    expect(ins.encoding).toBe("gb18030");
    expect(ins.delimiter).toBe(",");
    const cols = ins.sheets[0]!.columns;
    expect(cols[0]!.originalName).toBe("订单号");
    expect(cols[0]!.inferredType).toBe("id");
    expect(cols[0]!.leadingZeroDetected).toBe(true);
    expect(cols[1]!.inferredType).toBe("id");
    expect(cols[1]!.longNumberDetected).toBe(true);
    expect(cols[2]!.inferredType).toBe("date");
    expect(cols[4]!.inferredType).toBe("currency");
    expect(cols[5]!.inferredType).toBe("percent");

    const cfg = {
      encoding: ins.encoding,
      delimiter: ins.delimiter,
      sheets: [
        {
          name: "Sheet1",
          selected: true,
          headerRow: 0,
          columns: cols.map((c) => ({
            index: c.index,
            originalName: c.originalName,
            type: c.inferredType,
            dateFormat: c.detectedDateFormat,
          })),
        },
      ],
    };
    await Bun.write(configPath, JSON.stringify(cfg));

    const ingRes = await pyEnv.runTool(toolScript, ["ingest", "--input", csvPath, "--config", configPath, "--out-dir", dir]);
    expect(ingRes.code).toBe(0);
    const schema = (await Bun.file(join(dir, "schema.json")).json()) as SchemaInfo;
    const t1 = schema.tables[0]!;
    expect(t1.rowCount).toBe(5);
    // Row 3 has "无效金额" in currency column -> must be counted as 1 coercion failure!
    expect(t1.columns[4]!.coercionFailures).toBe(1);
    expect(t1.columns[4]!.coercionSamples[0]!.value).toBe("无效金额");

    // Verify leading zeros & long IDs preserved verbatim in SQLite and CSV
    const csvOut = await Bun.file(join(dir, "sheets", "t1.csv")).text();
    expect(csvOut).toContain("000123,110105199001011234,2026-03-01,华东,1250.5,0.125");

    const profRes = await pyEnv.runTool(toolScript, [
      "profile",
      "--analysis-dir",
      dir,
      "--output",
      profilePath,
      "--skills-dir",
      skillsDir,
    ]);
    expect(profRes.code).toBe(0);
    const profile = (await Bun.file(profilePath).json()) as ProfileResult;
    // ID columns must NOT have outliers or appear in correlations
    expect(profile.tables[0]!.columns[0]!.outliers).toBeUndefined();
    expect(profile.tables[0]!.correlations.columns.some((c) => c.internalName === "c1")).toBe(false);
    expect(profile.issues.some((i) => i.code === "coercion_failures" && i.count === 1)).toBe(true);
  });

  test("Multi-sheet xlsx, uncached formulas, merged cells, and ambiguous dates", async () => {
    const dir = join(tmpRoot, "case-xlsx");
    const xlsxPath = join(dir, "multi.xlsx");
    const inspectPath = join(dir, "inspect.json");

    await runPyHelper(
      `
import openpyxl, pathlib, sys
p = pathlib.Path(sys.argv[1])
p.parent.mkdir(parents=True, exist_ok=True)
wb = openpyxl.Workbook()
ws1 = wb.active
ws1.title = "Orders"
ws1.append(["OrderNo", "OrderDate", "Amount", "Computed"])
ws1.append(["0001", "03/04/2026", 100, "=C2*2"])
ws1.append(["0002", "05/06/2026", 200, "=C3*2"])
ws1.merge_cells("A1:A1")

ws2 = wb.create_sheet("Summary")
ws2.append(["Region", "Target"])
ws2.append(["East", 500])
ws2.append(["West", 400])
wb.save(p)
`,
      [xlsxPath],
    );

    const insRes = await pyEnv.runTool(toolScript, ["inspect", "--input", xlsxPath, "--output", inspectPath]);
    expect(insRes.code).toBe(0);
    const ins = (await Bun.file(inspectPath).json()) as InspectResult;
    expect(ins.sheets.length).toBe(2);
    expect(ins.sheets[0]!.name).toBe("Orders");
    expect(ins.sheets[1]!.name).toBe("Summary");
    // openpyxl writes formulas with no cached result -> must warn uncached_formulas!
    expect(ins.sheets[0]!.warnings.some((w) => w.code === "uncached_formulas" && w.count === 2)).toBe(true);
    // 03/04/2026 and 05/06/2026 are both <= 12 -> must flag ambiguousDate!
    const dateCol = ins.sheets[0]!.columns[1]!;
    expect(dateCol.inferredType).toBe("date");
    expect(dateCol.ambiguousDate).toBe(true);

    // Ingest with DMY -> 03/04/2026 becomes 2026-04-03
    const cfgDmy = {
      sheets: ins.sheets.map((s) => ({
        name: s.name,
        selected: true,
        headerRow: 0,
        columns: s.columns.map((c) => ({
          index: c.index,
          originalName: c.originalName,
          type: c.inferredType,
          dateFormat: c.originalName === "OrderDate" ? "DMY" : "auto",
        })),
      })),
    };
    await Bun.write(join(dir, "cfg.json"), JSON.stringify(cfgDmy));
    const ing = await pyEnv.runTool(toolScript, ["ingest", "--input", xlsxPath, "--config", join(dir, "cfg.json"), "--out-dir", dir]);
    expect(ing.code).toBe(0);
    const t1Csv = await Bun.file(join(dir, "sheets", "t1.csv")).text();
    expect(t1Csv).toContain("0001,2026-04-03,100");
  });

  test("Quality math exactness vs manual calculation, plus all-null, constant, and empty table", async () => {
    const dir = join(tmpRoot, "case-exact");
    const csvPath = join(dir, "exact.csv");
    const cfgPath = join(dir, "cfg.json");
    const profPath = join(dir, "profile.json");

    // 10 rows: values [10, 10, 12, 11, 10, 12, 11, 10, 1000, null], 1 exact duplicate row,
    // constant column = "X", all_null column = ""
    const lines = [
      "x,y,const_col,empty_col",
      "10,20,X,",
      "10,20,X,", // exact full-row duplicate of row 1
      "12,24,X,",
      "11,22,X,",
      "10,20,X,", // exact full-row duplicate #2
      "12,24,X,", // exact full-row duplicate #3
      "11,22,X,", // exact full-row duplicate #4
      "10,20,X,", // exact full-row duplicate #5
      "1000,2000,X,", // clear outlier (both IQR & z-score > 2.5? Let's verify IQR!)
      ",30,X,", // 1 missing in x
    ];
    await Bun.write(csvPath, lines.join("\n") + "\n");
    await Bun.write(
      cfgPath,
      JSON.stringify({
        encoding: "utf-8",
        delimiter: ",",
        sheets: [
          {
            name: "Sheet1",
            selected: true,
            headerRow: 0,
            columns: [
              { index: 0, originalName: "x", type: "number" },
              { index: 1, originalName: "y", type: "number" },
              { index: 2, originalName: "const_col", type: "text" },
              { index: 3, originalName: "empty_col", type: "number" },
            ],
          },
        ],
      }),
    );

    const ing = await pyEnv.runTool(toolScript, ["ingest", "--input", csvPath, "--config", cfgPath, "--out-dir", dir]);
    expect(ing.code).toBe(0);
    const prof = await pyEnv.runTool(toolScript, ["profile", "--analysis-dir", dir, "--output", profPath, "--skills-dir", skillsDir]);
    expect(prof.code).toBe(0);

    const rawText = await Bun.file(profPath).text();
    expect(rawText).not.toContain("NaN");
    expect(rawText).not.toContain("Infinity");

    const p = JSON.parse(rawText) as ProfileResult;
    const t = p.tables[0]!;
    expect(t.rowCount).toBe(10);
    expect(t.duplicates.fullRowDuplicates).toBe(5);
    expect(t.duplicates.fullRowDuplicatePct).toBe(50);

    const cx = t.columns[0]!;
    // Non-null x values: [10, 10, 12, 11, 10, 12, 11, 10, 1000] -> sum = 1086, mean = 120.6667, median = 11, min = 10, max = 1000
    expect(cx.nullCount).toBe(1);
    expect(cx.nullPct).toBe(10);
    expect(cx.stats!.min).toBe(10);
    expect(cx.stats!.max).toBe(1000);
    expect(cx.stats!.median).toBe(11);
    expect(Math.abs(cx.stats!.mean - 1086 / 9)).toBeLessThan(1e-6);
    expect(cx.outliers!.iqrCount).toBe(1);
    expect(cx.outliers!.sampleValues).toEqual([1000]);

    // Constant column and all-null column handled cleanly
    expect(t.columns[2]!.isConstant).toBe(true);
    expect(t.columns[3]!.allNull).toBe(true);
    expect(t.columns[3]!.nullPct).toBe(100);
    expect(t.columns[3]!.stats).toBeNull();

    // Perfect correlation between x and y (y = 2*x on all 9 non-null pairs -> r = 1.0)
    expect(t.correlations.strongPairs.length).toBe(1);
    expect(t.correlations.strongPairs[0]!.correlation).toBe(1);

    // Empty table test (header only, 0 data rows)
    const emptyDir = join(tmpRoot, "case-empty");
    const emptyCsv = join(emptyDir, "empty.csv");
    await Bun.write(emptyCsv, "a,b\n");
    await Bun.write(
      join(emptyDir, "cfg.json"),
      JSON.stringify({
        sheets: [
          {
            name: "Sheet1",
            selected: true,
            headerRow: 0,
            columns: [
              { index: 0, originalName: "a", type: "number" },
              { index: 1, originalName: "b", type: "text" },
            ],
          },
        ],
      }),
    );
    expect((await pyEnv.runTool(toolScript, ["ingest", "--input", emptyCsv, "--config", join(emptyDir, "cfg.json"), "--out-dir", emptyDir])).code).toBe(0);
    expect((await pyEnv.runTool(toolScript, ["profile", "--analysis-dir", emptyDir, "--output", join(emptyDir, "p.json"), "--skills-dir", skillsDir])).code).toBe(0);
    const ep = (await Bun.file(join(emptyDir, "p.json")).json()) as ProfileResult;
    expect(ep.tables[0]!.emptyTable).toBe(true);
    expect(ep.tables[0]!.rowCount).toBe(0);
  });

  test("Rejects corrupted xlsx, encrypted OLE2, .xls, .xlsm, and column limit exceeded", async () => {
    const dir = join(tmpRoot, "case-reject");

    // Corrupted xlsx
    const badXlsx = join(dir, "bad.xlsx");
    await Bun.write(badXlsx, "not a zip file at all");
    const rBad = await pyEnv.runTool(toolScript, ["inspect", "--input", badXlsx, "--output", join(dir, "o1.json")]);
    expect(rBad.code).not.toBe(0);
    expect(rBad.stderr).toContain("file_corrupted");

    // Encrypted Office file (OLE2 header)
    const encXlsx = join(dir, "enc.xlsx");
    await Bun.write(encXlsx, new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]));
    const rEnc = await pyEnv.runTool(toolScript, ["inspect", "--input", encXlsx, "--output", join(dir, "o2.json")]);
    expect(rEnc.code).not.toBe(0);
    expect(rEnc.stderr).toContain("file_encrypted");

    // .xls and .xlsm
    const xlsFile = join(dir, "old.xls");
    await Bun.write(xlsFile, "dummy");
    const rXls = await pyEnv.runTool(toolScript, ["inspect", "--input", xlsFile, "--output", join(dir, "o3.json")]);
    expect(rXls.stderr).toContain("unsupported_xls");

    const xlsmFile = join(dir, "macro.xlsm");
    await Bun.write(xlsmFile, "dummy");
    const rXlsm = await pyEnv.runTool(toolScript, ["inspect", "--input", xlsmFile, "--output", join(dir, "o4.json")]);
    expect(rXlsm.stderr).toContain("unsupported_xlsm");

    // Exceeds column limit (> 200 columns)
    const wideCsv = join(dir, "wide.csv");
    const headers = Array.from({ length: 205 }, (_, i) => `col${i}`).join(",");
    const vals = Array.from({ length: 205 }, (_, i) => String(i)).join(",");
    await Bun.write(wideCsv, `${headers}\n${vals}\n`);
    const rWide = await pyEnv.runTool(toolScript, ["inspect", "--input", wideCsv, "--output", join(dir, "o5.json")]);
    expect(rWide.code).not.toBe(0);
    expect(rWide.stderr).toContain("too_many_columns");

    // Zip bomb ratio protection (> 100x compression ratio above 1 MB)
    const bombXlsx = join(dir, "bomb.xlsx");
    await runPyHelper(
      `
import zipfile, pathlib, sys
p = pathlib.Path(sys.argv[1])
with zipfile.ZipFile(p, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("xl/worksheets/sheet1.xml", b"0" * (2 * 1024 * 1024))
`,
      [bombXlsx],
    );
    const rBomb = await pyEnv.runTool(toolScript, ["inspect", "--input", bombXlsx, "--output", join(dir, "o6.json")]);
    expect(rBomb.code).not.toBe(0);
    expect(rBomb.stderr).toContain("zip_bomb_limit");
  });
});
