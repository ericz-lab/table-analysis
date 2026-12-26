/** One read-only query over an analysis, kept as queries/<id>.json so a report can point at it. */
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { executeReadOnlyQuery, QUERY_ID_RE, type QueryExecResult } from "./sql.ts";

export const TRUNCATED_WARNING =
  "RESULT TRUNCATED AT ROW LIMIT. Do NOT use this query to compute totals or build full charts; aggregate in SQL with GROUP BY / SUM / COUNT instead.";

async function nextQueryId(queriesDir: string): Promise<string> {
  let max = 0;
  for (const name of await readdir(queriesDir)) {
    const m = /^q(\d+)\.json$/.exec(name);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `q${max + 1}`;
}

export async function keepQuery(
  analysisDir: string,
  q: { id?: string; purpose: string; sql: string; maxRows?: number; timeoutMs?: number },
): Promise<{ id: string; res: QueryExecResult }> {
  const queriesDir = join(analysisDir, "queries");
  await mkdir(queriesDir, { recursive: true });
  const id = q.id ?? (await nextQueryId(queriesDir));
  if (!QUERY_ID_RE.test(id)) throw new Error(`Query id "${id}" must match ${QUERY_ID_RE}`);
  const res = await executeReadOnlyQuery(join(analysisDir, "data.db"), q.sql, { maxRows: q.maxRows, timeoutMs: q.timeoutMs });
  if (res.ok) {
    const { columns, rows, rowCount, truncated, durationMs } = res;
    const record = { id, purpose: q.purpose, sql: q.sql.trim(), columns, rows, rowCount, truncated, durationMs, executedAt: new Date().toISOString() };
    await Bun.write(join(queriesDir, `${id}.json`), JSON.stringify(record, null, 2));
  }
  return { id, res };
}
