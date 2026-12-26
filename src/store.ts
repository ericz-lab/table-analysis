/**
 * App metadata store in <SPACE_APP_DATA_DIR>/app.db:
 * tracks analyses, the messages of their runs (and of the conversations the app had until 0.1.4), run state, and active version number.
 * Per-analysis uploaded files, SQLite tables, profiles, queries, and versioned reports live under
 * <SPACE_APP_DATA_DIR>/analyses/<id>/.
 */
import { constants, Database } from "bun:sqlite";
import { pathToFileURL } from "node:url";
import type { AnalysisRecord, AnalysisStatus, MessageKind, MessageRecord, MessageStatus, Part, ReportLang } from "./types.ts";

type AnalysisRow = {
  id: string;
  title: string;
  file_name: string;
  file_ext: string;
  file_bytes: number;
  question: string;
  row_grain: string;
  lang: string;
  model: string | null;
  session_id: string | null;
  session_runtime: string | null;
  status: string;
  current_version: number;
  last_error: string | null;
  last_error_detail: string | null;
  created_at: number;
  updated_at: number;
};

type MessageRow = {
  id: number;
  analysis_id: string;
  role: string;
  kind: string;
  text: string;
  parts: string;
  status: string;
  error: string | null;
  detail: string | null;
  run_id: string | null;
  last_seq: number;
  model: string | null;
  version_num: number | null;
  created_at: number;
  finished_at: number | null;
};

const analysisOf = (r: AnalysisRow): AnalysisRecord => ({
  id: r.id,
  title: r.title,
  fileName: r.file_name,
  fileExt: r.file_ext,
  fileBytes: r.file_bytes,
  question: r.question,
  rowGrain: r.row_grain,
  lang: (r.lang === "zh" ? "zh" : "en") as ReportLang,
  model: r.model ?? null,
  sessionId: r.session_id ?? null,
  sessionRuntime: r.session_runtime ?? null,
  status: r.status as AnalysisStatus,
  currentVersion: r.current_version,
  lastError: r.last_error ?? null,
  lastErrorDetail: r.last_error_detail ?? null,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const messageOf = (r: MessageRow): MessageRecord => ({
  id: r.id,
  analysisId: r.analysis_id,
  role: r.role as MessageRecord["role"],
  kind: (r.kind || "text") as MessageKind,
  text: r.text,
  parts: JSON.parse(r.parts || "[]") as Part[],
  status: r.status as MessageStatus,
  error: r.error ?? null,
  detail: r.detail ?? null,
  runId: r.run_id ?? null,
  lastSeq: r.last_seq,
  model: r.model ?? null,
  versionNum: r.version_num ?? null,
  createdAt: r.created_at,
  finishedAt: r.finished_at ?? null,
});

export type NewAnalysis = {
  id: string;
  title: string;
  fileName: string;
  fileExt: string;
  fileBytes: number;
  question: string;
  rowGrain: string;
  lang: ReportLang;
  model: string | null;
  status?: AnalysisStatus;
};

/**
 * The database as it is, only to read: also where nothing may be written (an agent's read-only sandbox).
 * Without its -wal/-shm files SQLite would have to create them, so such a file is read as immutable.
 */
function openToRead(path: string): Database {
  try {
    const db = new Database(path, { readonly: true });
    db.query("SELECT 1 FROM analyses LIMIT 1").get();
    return db;
  } catch {
    return new Database(`${pathToFileURL(path).href}?immutable=1`, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
  }
}

export class Store {
  readonly db: Database;

  constructor(path: string, private now: () => number = Date.now, opts: { read?: boolean } = {}) {
    if (opts.read) {
      this.db = openToRead(path);
      return;
    }
    this.db = new Database(path, { create: true });
    // The CLI (scripts/cli.ts) works on the same file while the service runs.
    this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS analyses (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        file_name TEXT NOT NULL,
        file_ext TEXT NOT NULL,
        file_bytes INTEGER NOT NULL,
        question TEXT NOT NULL DEFAULT '',
        row_grain TEXT NOT NULL DEFAULT '',
        lang TEXT NOT NULL DEFAULT 'zh',
        model TEXT,
        session_id TEXT,
        session_runtime TEXT,
        status TEXT NOT NULL DEFAULT 'draft',
        current_version INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        last_error_detail TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        analysis_id TEXT NOT NULL REFERENCES analyses(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'text',
        text TEXT NOT NULL,
        parts TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL,
        error TEXT,
        detail TEXT,
        run_id TEXT,
        last_seq INTEGER NOT NULL DEFAULT 0,
        model TEXT,
        version_num INTEGER,
        created_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS messages_analysis ON messages(analysis_id, id);
    `);
  }

  close() {
    this.db.close();
  }

  addAnalysis(a: NewAnalysis): AnalysisRecord {
    const t = this.now();
    this.db
      .query(
        `INSERT INTO analyses
         (id, title, file_name, file_ext, file_bytes, question, row_grain, lang, model, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        a.id,
        a.title,
        a.fileName,
        a.fileExt,
        a.fileBytes,
        a.question,
        a.rowGrain,
        a.lang,
        a.model,
        a.status ?? "draft",
        t,
        t,
      );
    return this.analysis(a.id)!;
  }

  analysis(id: string): AnalysisRecord | null {
    const r = this.db.query("SELECT * FROM analyses WHERE id = ?").get(id) as AnalysisRow | null;
    return r ? analysisOf(r) : null;
  }

  analyses(): AnalysisRecord[] {
    return (this.db.query("SELECT * FROM analyses ORDER BY created_at DESC, rowid DESC").all() as AnalysisRow[]).map(analysisOf);
  }

  patchAnalysis(
    id: string,
    p: Partial<
      Pick<
        AnalysisRecord,
        | "title"
        | "question"
        | "rowGrain"
        | "lang"
        | "model"
        | "sessionId"
        | "sessionRuntime"
        | "status"
        | "currentVersion"
        | "lastError"
        | "lastErrorDetail"
      >
    >,
  ): AnalysisRecord {
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    if (p.title !== undefined) {
      sets.push("title = ?");
      vals.push(p.title);
    }
    if (p.question !== undefined) {
      sets.push("question = ?");
      vals.push(p.question);
    }
    if (p.rowGrain !== undefined) {
      sets.push("row_grain = ?");
      vals.push(p.rowGrain);
    }
    if (p.lang !== undefined) {
      sets.push("lang = ?");
      vals.push(p.lang);
    }
    if (p.model !== undefined) {
      sets.push("model = ?");
      vals.push(p.model);
    }
    if (p.sessionId !== undefined) {
      sets.push("session_id = ?");
      vals.push(p.sessionId);
    }
    if (p.sessionRuntime !== undefined) {
      sets.push("session_runtime = ?");
      vals.push(p.sessionRuntime);
    }
    if (p.status !== undefined) {
      sets.push("status = ?");
      vals.push(p.status);
    }
    if (p.currentVersion !== undefined) {
      sets.push("current_version = ?");
      vals.push(p.currentVersion);
    }
    if (p.lastError !== undefined) {
      sets.push("last_error = ?");
      vals.push(p.lastError);
    }
    if (p.lastErrorDetail !== undefined) {
      sets.push("last_error_detail = ?");
      vals.push(p.lastErrorDetail ? p.lastErrorDetail.slice(0, 1500) : null);
    }
    sets.push("updated_at = ?");
    vals.push(this.now());
    this.db.query(`UPDATE analyses SET ${sets.join(", ")} WHERE id = ?`).run(...vals, id);
    const updated = this.analysis(id);
    if (!updated) throw new Error(`analysis not found: ${id}`);
    return updated;
  }

  removeAnalysis(id: string) {
    this.db.query("DELETE FROM analyses WHERE id = ?").run(id);
  }

  addMessage(m: {
    analysisId: string;
    role: MessageRecord["role"];
    text: string;
    status: MessageStatus;
    kind?: MessageKind;
    model?: string | null;
  }): MessageRecord {
    const t = this.now();
    const r = this.db
      .query(
        `INSERT INTO messages (analysis_id, role, kind, text, status, model, created_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(m.analysisId, m.role, m.kind ?? "text", m.text, m.status, m.model ?? null, t, m.status === "running" ? null : t) as {
      id: number;
    };
    return this.message(r.id)!;
  }

  message(id: number): MessageRecord | null {
    const r = this.db.query("SELECT * FROM messages WHERE id = ?").get(id) as MessageRow | null;
    return r ? messageOf(r) : null;
  }

  messages(analysisId: string): MessageRecord[] {
    return (this.db.query("SELECT * FROM messages WHERE analysis_id = ? ORDER BY id").all(analysisId) as MessageRow[]).map(messageOf);
  }

  running(analysisId?: string): MessageRecord[] {
    const rows = analysisId
      ? this.db.query("SELECT * FROM messages WHERE status = 'running' AND analysis_id = ? ORDER BY id").all(analysisId)
      : this.db.query("SELECT * FROM messages WHERE status = 'running' ORDER BY id").all();
    return (rows as MessageRow[]).map(messageOf);
  }

  patchMessage(id: number, p: Partial<Pick<MessageRecord, "text" | "parts" | "runId" | "lastSeq" | "versionNum">>): MessageRecord {
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    if (p.text !== undefined) {
      sets.push("text = ?");
      vals.push(p.text);
    }
    if (p.parts !== undefined) {
      sets.push("parts = ?");
      vals.push(JSON.stringify(p.parts));
    }
    if (p.runId !== undefined) {
      sets.push("run_id = ?");
      vals.push(p.runId);
    }
    if (p.lastSeq !== undefined) {
      sets.push("last_seq = ?");
      vals.push(p.lastSeq);
    }
    if (p.versionNum !== undefined) {
      sets.push("version_num = ?");
      vals.push(p.versionNum);
    }
    if (sets.length) this.db.query(`UPDATE messages SET ${sets.join(", ")} WHERE id = ?`).run(...vals, id);
    return this.message(id)!;
  }

  finishMessage(
    id: number,
    status: Exclude<MessageStatus, "running">,
    error?: string | null,
    detail?: string | null,
    versionNum?: number | null,
  ): MessageRecord {
    this.db
      .query(
        `UPDATE messages SET status = ?, error = ?, detail = ?, version_num = COALESCE(?, version_num), finished_at = ? WHERE id = ?`,
      )
      .run(status, error ?? null, detail ? detail.slice(0, 1500) : null, versionNum ?? null, this.now(), id);
    return this.message(id)!;
  }
}
