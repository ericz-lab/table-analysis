#!/usr/bin/env bun
/**
 * The analyses from a command line, for the analyst in a conversation: read a report, its tables and its
 * data by id, calculate on, and, when the person asks for it, save a new version of the report.
 * It works on the app's own data directory, with or without the app running.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ANALYSIS_ID_RE, AnalysesService } from "../src/analyses.ts";
import { AppError } from "../src/errors.ts";
import { renderMarkdownReport } from "../src/export.ts";
import { summarizeProfile, summarizeSchema } from "../src/prompt.ts";
import { PythonEnv } from "../src/python.ts";
import { keepQuery, TRUNCATED_WARNING } from "../src/queries.ts";
import { executeReadOnlyQuery } from "../src/sql.ts";
import { Store } from "../src/store.ts";
import type { AnalysisRecord, RawAnalysis } from "../src/types.ts";
import { versionDir } from "../src/verify.ts";

const USAGE = `bun scripts/cli.ts <command>

  list [--search <words>]                     the analyses, newest first
  show <id> [--version <n>] [--json]          the report in full, with the SQL and rows behind it
                                              (--json: analysis.json of that version, to start a new one from)
  tables <id>                                 its tables: internal and original names, types, row counts
  profile <id> [--table t1]                   the quality check: issues, and with --table every column
  rows <id> [--table t1] [--search <words>] [--column c1] [--sort c3] [--desc] [--page <n>] [--size <n>]
  query <id> --sql "<SELECT ...>" [--limit <n>]                      calculate; nothing is written
  query <id> --sql "<SELECT ...>" --keep --purpose "<what it is>"    the same, kept as q<n> for a report
  save <id> [--file <analysis.json>]          a new version of the report, JSON on stdin or in a file
  chats [<id>]                                the conversations and runs the app itself kept (read only)`;

const fail = (msg: string): never => {
  console.error(msg);
  process.exit(1);
};
const cell = (v: unknown) => {
  const s = v === null || v === undefined ? "" : String(v).replace(/\s+/g, " ").replace(/\|/g, "\\|");
  return s.length > 200 ? `${s.slice(0, 200)}…` : s;
};
const table = (columns: string[], rows: unknown[][]) =>
  [columns, columns.map(() => "---"), ...rows].map((r) => `| ${r.map(cell).join(" | ")} |`).join("\n");
const day = (t: number) => new Date(t).toLocaleString("sv-SE").slice(0, 16);
const line = (a: AnalysisRecord) =>
  `${a.id}  ${a.title}  [${a.status}${a.currentVersion ? `, v${a.currentVersion}` : ""}]  ${a.fileName}  ${day(a.createdAt)}`;

const { values: o, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  allowPositionals: true,
  options: {
    search: { type: "string" }, version: { type: "string" }, json: { type: "boolean" }, table: { type: "string" },
    column: { type: "string" }, sort: { type: "string" }, desc: { type: "boolean" }, page: { type: "string" }, size: { type: "string" },
    sql: { type: "string" }, limit: { type: "string" }, keep: { type: "boolean" }, purpose: { type: "string" }, file: { type: "string" },
  },
});
const [command = "", id = ""] = positionals;
const int = (v: string | undefined, name: string) => {
  if (v === undefined) return undefined;
  return /^[1-9]\d*$/.test(v) ? Number(v) : fail(`--${name} is a whole number from 1`);
};

const COMMANDS = ["list", "show", "tables", "profile", "rows", "query", "save", "chats"];
if (!COMMANDS.includes(command)) {
  console.log(USAGE);
  process.exit(command && command !== "help" ? 1 : 0);
}

const appDir = join(import.meta.dir, "..");
const dataDir = process.env.SPACE_APP_DATA_DIR || join(appDir, "data");
const dbPath = join(dataDir, "app.db");
if (!existsSync(dbPath)) fail(`no analyses in ${dataDir} (SPACE_APP_DATA_DIR names the app's data directory)`);
// Only `save` writes to the database.
const store = new Store(dbPath, Date.now, { read: command !== "save" });
const svc = new AnalysesService(store, dataDir, appDir, new PythonEnv(dataDir, join(appDir, "python", "requirements.txt")), null);

function analysis(): AnalysisRecord {
  const a = ANALYSIS_ID_RE.test(id) ? store.analysis(id) : null;
  return a ?? fail(id ? `no analysis ${id} (see: list)` : `${command} needs the id of an analysis (see: list)`);
}
async function schemaOf(a: AnalysisRecord) {
  return (await svc.readSchema(a.id)) ?? fail(`${a.id} is not imported yet: the person confirms its sheets and column types on the page first`);
}

async function run() {
  switch (command) {
    case "list": {
      const words = (o.search ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const found = store.analyses().filter((a) => words.every((w) => `${a.title} ${a.fileName} ${a.question}`.toLowerCase().includes(w)));
      return console.log(found.length ? found.map(line).join("\n") : "none");
    }
    case "show": {
      const a = analysis();
      const version = int(o.version, "version");
      const versions = await svc.versions(a.id);
      if (version && !versions.some((v) => v.version === version)) fail(`${a.id} has no version ${version}; it has ${versions.map((v) => v.version).join(", ") || "none"}`);
      if (o.json) {
        const raw = Bun.file(join(versionDir(svc.dir(a.id), version ?? a.currentVersion), "analysis.json"));
        return console.log((await raw.exists()) ? await raw.text() : fail(`${a.id} has no report yet`));
      }
      const resolved = await svc.resolved(a.id, version);
      console.log(line(a));
      if (a.rowGrain) console.log(`One row is: ${a.rowGrain}`);
      if (a.lastError) console.log(`Last run failed: ${a.lastError} ${a.lastErrorDetail ?? ""}`);
      if (versions.length > 1) console.log(`Versions: ${versions.map((v) => `v${v.version} ${v.title} (${day(v.createdAt)})`).join("; ")}`);
      if (!resolved) return console.log(`\nNo report yet${a.question ? `. Question: ${a.question}` : ""}. See: tables, profile, rows, query.`);
      return console.log(`\n${renderMarkdownReport(a, resolved, await svc.readProfile(a.id), a.lang)}`);
    }
    case "tables":
      return console.log(summarizeSchema(await schemaOf(analysis())));
    case "profile": {
      const profile = (await svc.readProfile(analysis().id)) ?? fail(`${id} has no quality check yet`);
      if (!o.table) return console.log(summarizeProfile(profile));
      const t = profile.tables.find((x) => x.internalName === o.table) ?? fail(`no table ${o.table}; it has ${profile.tables.map((x) => x.internalName).join(", ")}`);
      const { columns, correlations, ...rest } = t;
      console.log(JSON.stringify({ ...rest, strongCorrelations: correlations.strongPairs }));
      return console.log(columns.map(({ histogram: _, ...c }) => JSON.stringify(c)).join("\n"));
    }
    case "rows": {
      const t = await svc.browseTable(analysis().id, {
        table: o.table, search: o.search, filterCol: o.column, sortCol: o.sort, sortDir: o.desc ? "desc" : "asc",
        page: int(o.page, "page"), pageSize: int(o.size, "size"),
      });
      const names = t.columns.map((c) => c.internalName);
      for (const c of [o.column, o.sort]) if (c && !names.includes(c)) fail(`no column ${c} in ${t.table}; it has ${names.join(", ")}`);
      console.log(`${t.table} "${t.originalName}": ${t.totalRows} rows${o.search ? ` with "${o.search}"` : ""}, page ${t.page} of ${Math.max(1, Math.ceil(t.totalRows / t.pageSize))}`);
      return console.log(table(t.columns.map((c) => `${c.internalName} ${c.originalName}`), t.rows));
    }
    case "query": {
      const a = analysis();
      await schemaOf(a);
      const sql = o.sql?.trim() || fail(`query needs --sql "<SELECT ...>"`);
      let kept = "";
      let res;
      if (o.keep) {
        const purpose = o.purpose?.trim() || fail("--keep needs --purpose: what the query calculates, as the report shows it");
        if (store.running(a.id).length) throw new AppError("busy");
        const q = await keepQuery(svc.dir(a.id), { sql, purpose, maxRows: int(o.limit, "limit") });
        kept = `kept as ${q.id}; `;
        res = q.res;
      } else {
        res = await executeReadOnlyQuery(join(svc.dir(a.id), "data.db"), sql, { maxRows: int(o.limit, "limit") });
      }
      if (!res.ok) return fail(`${res.code}: ${res.error}`);
      console.log(`${kept}${res.rowCount} rows${res.truncated ? `\n${TRUNCATED_WARNING}` : ""}`);
      return console.log(table(res.columns, res.rows));
    }
    case "save": {
      const a = analysis();
      const text = o.file ? await Bun.file(o.file).text() : process.stdin.isTTY ? "" : await Bun.stdin.text();
      let data: RawAnalysis;
      try {
        data = JSON.parse(text) as RawAnalysis;
      } catch (e) {
        return fail(`save takes the report as JSON on stdin or in --file: ${(e as Error).message}`);
      }
      const r = await svc.saveReport(a.id, data);
      if (!r.ok) return fail(`not saved, the check found:\n${r.errors.map((e) => `- ${e}`).join("\n")}`);
      const loose = r.resolved.unverifiedNumbers.flatMap((u) => u.matches);
      return console.log(`saved as version ${r.resolved.version}: ${r.resolved.title.rendered}${loose.length ? `\nNumbers without a query behind them (the page warns about them): ${loose.join(", ")}` : ""}`);
    }
    case "chats": {
      if (!id) {
        const all = store.analyses().map((a) => ({ a, n: store.messages(a.id).length })).filter((x) => x.n);
        return console.log(all.length ? all.map(({ a, n }) => `${a.id}  ${a.title}  ${n} messages`).join("\n") : "none");
      }
      return console.log(
        store.messages(analysis().id)
          .map((m) => `[${day(m.createdAt)}] ${m.role}${m.kind === "text" ? "" : ` (${m.kind})`}${m.versionNum ? ` -> v${m.versionNum}` : ""}${m.error ? ` failed: ${m.error}` : ""}\n${m.text}`.trimEnd())
          .join("\n\n") || "none",
      );
    }
  }
}

try {
  await run();
} catch (e) {
  if (!(e instanceof AppError)) throw e;
  fail(e.code === "busy" ? "a run of this analysis is going on: wait for it, or the person stops it on the page" : e.message);
} finally {
  store.close();
}
