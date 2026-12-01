/**
 * Core orchestration service for Table Analysis:
 * - File upload & inspection (CSV/TSV/XLSX)
 * - Confirmed ingestion to standardized CSV + SQLite & Python quality profiling
 * - Agent conversation lifecycle with server-side SQL re-verification, at most 1 auto-repair
 *   attempt on invalid analysis.json, versioned snapshots, runtime switching, and restart recovery
 * - Server-paginated Data tab browsing (sort & filter)
 */
import { mkdir, rm } from "node:fs/promises";
import { extname, join } from "node:path";
import { AppError } from "./errors.ts";
import { followUpPrompt, freshSessionFollowUpPrompt, initialAnalysisPrompt, repairPrompt } from "./prompt.ts";
import { EnvError, type EnvState, type PythonEnv } from "./python.ts";
import { isQuotaError, MODEL_PICK, parseEvent, SpaceError, type ModelChoices, type ModelOption, type RunStream, type Space } from "./space.ts";
import { executeReadOnlyQuery } from "./sql.ts";
import type { Store } from "./store.ts";
import type {
  AnalysisRecord,
  IngestConfig,
  InspectResult,
  MessageRecord,
  Part,
  ProfileResult,
  ReportLang,
  ResolvedAnalysis,
  SchemaInfo,
  VersionMeta,
} from "./types.ts";
import {
  fileFingerprint,
  listVersionMetas,
  nextVersionNumber,
  readRawAnalysis,
  readResolvedVersion,
  restoreArchivedVersion,
  saveVersionSnapshot,
  verifyAndResolveAnalysis,
} from "./verify.ts";

export const ANALYSIS_ID_RE = /^[a-z0-9]{12}$/;
export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_PARTS = 400;

export type LiveEvent =
  | { type: "env"; env: EnvState }
  | { type: "analysis"; analysis: AnalysisRecord }
  | { type: "message"; message: MessageRecord }
  | { type: "gone"; id: string };

export function newId(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, (b) => chars[b % chars.length]).join("");
}

const runtimeOf = (model: string) => {
  const slash = model.indexOf("/");
  return slash > 0 ? model.slice(0, slash) : null;
};

export function parseModelPick(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string" || raw.length > 100 || !MODEL_PICK.test(raw.trim())) {
    throw new AppError("model_invalid", 400);
  }
  return raw.trim();
}

export function checkModelChoice(model: string | null | undefined, options: ModelOption[]): void {
  if (model == null || !options.length) return;
  if (!options.some((o) => o.value === model && !o.unavailable && !o.machine)) {
    throw new AppError("model_invalid", 400, model);
  }
}

type TurnContext = {
  beforeMtime: number;
  beforeHash: string;
  repairUsed: boolean;
};

type TurnSpec = {
  sessionId?: string;
  model: string | null;
  runtime: string | null;
  restate?: () => Promise<string>;
  repairUsed?: boolean;
};

export class AnalysesService {
  private listeners = new Set<(e: LiveEvent) => void>();
  private reading = new Set<number>();
  private turnCtx = new Map<number, TurnContext>();
  readonly pending = new Set<Promise<void>>();
  private modelCache: { at: number; value: ModelChoices } | null = null;
  private modelLoad: Promise<ModelChoices & { stale?: true }> | null = null;
  private readonly toolScript: string;
  private readonly skillsDir: string;
  private readonly retryMs: number;
  private readonly modelTtlMs: number;

  constructor(
    readonly store: Store,
    readonly dataDir: string,
    readonly appDir: string,
    readonly pyEnv: PythonEnv,
    readonly space: Space | null,
    readonly agent = "analyst",
    opts: { retryMs?: number; modelTtlMs?: number } = {},
  ) {
    this.toolScript = join(appDir, "python", "table_tool.py");
    this.skillsDir = join(appDir, "skills");
    this.retryMs = opts.retryMs ?? 1000;
    this.modelTtlMs = opts.modelTtlMs ?? 30_000;
  }

  subscribe(fn: (e: LiveEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(e: LiveEvent) {
    for (const fn of this.listeners) {
      try {
        fn(e);
      } catch {
        // closed stream
      }
    }
  }

  private emitAnalysis(analysis: AnalysisRecord) {
    this.emit({ type: "analysis", analysis });
  }

  private emitMessage(message: MessageRecord) {
    this.emit({ type: "message", message });
  }

  dir(id: string): string {
    if (!ANALYSIS_ID_RE.test(id)) throw new AppError("not_found", 404);
    return join(this.dataDir, "analyses", id);
  }

  must(id: string): AnalysisRecord {
    const a = ANALYSIS_ID_RE.test(id) ? this.store.analysis(id) : null;
    if (!a) throw new AppError("not_found", 404);
    return a;
  }

  async models(): Promise<ModelChoices & { stale?: true }> {
    if (!this.space) return { options: [], defaultRuntime: null };
    const c = this.modelCache;
    if (c && Date.now() - c.at < this.modelTtlMs) return c.value;
    if (this.modelLoad) return this.modelLoad;
    const space = this.space;
    this.modelLoad = (async () => {
      try {
        const value = await space.models(this.agent);
        this.modelCache = { at: Date.now(), value };
        return value;
      } catch {
        return { options: [], defaultRuntime: null, stale: true as const };
      } finally {
        this.modelLoad = null;
      }
    })();
    return this.modelLoad;
  }

  private parsePythonError(stderr: string, fallbackCode: string): AppError {
    const lines = stderr.trim().split("\n").reverse();
    for (const ln of lines) {
      try {
        const obj = JSON.parse(ln) as { code?: string; error?: string; detail?: Record<string, unknown> };
        if (obj && typeof obj.code === "string") {
          const status = obj.code === "python_error" ? 500 : 400;
          return new AppError(obj.code, status, obj.error ?? obj.code, obj.detail);
        }
      } catch {
        // continue
      }
    }
    return new AppError(fallbackCode, 500, stderr.trim().slice(0, 500) || fallbackCode);
  }

  /** Step 1: Upload spreadsheet, validate extension/size, run Python inspect, return draft + preview. */
  async upload(input: {
    file: File;
    question: string;
    rowGrain: string;
    lang: ReportLang;
    model: string | null;
  }): Promise<{ analysis: AnalysisRecord; inspect: InspectResult }> {
    if (!input.file || input.file.size === 0) throw new AppError("file_empty", 400);
    if (input.file.size > MAX_UPLOAD_BYTES) {
      throw new AppError("file_too_large", 400, "File exceeds 50 MB limit", { maxBytes: MAX_UPLOAD_BYTES });
    }
    const rawName = input.file.name || "table.csv";
    const safeOrigName = rawName.split(/[\\/]/).pop() || "table.csv";
    const ext = extname(safeOrigName).toLowerCase();
    if (ext === ".xls") throw new AppError("unsupported_xls", 400);
    if (ext === ".xlsm") throw new AppError("unsupported_xlsm", 400);
    if (ext !== ".csv" && ext !== ".tsv" && ext !== ".xlsx") {
      throw new AppError("unsupported_format", 400, ext || "unknown");
    }

    const choices = await this.models();
    checkModelChoice(input.model, choices.options);

    // Ensure Python environment before inspecting
    try {
      await this.pyEnv.ensure();
    } catch (e) {
      if (e instanceof EnvError) throw new AppError(e.code, 503, e.detail);
      throw new AppError("env_failed", 503, String((e as Error).message ?? e));
    }

    const id = newId();
    const dir = join(this.dataDir, "analyses", id);
    await mkdir(dir, { recursive: true });
    const sourcePath = join(dir, `source${ext}`);
    await Bun.write(sourcePath, input.file);

    const inspectPath = join(dir, "inspect.json");
    const res = await this.pyEnv.runTool(this.toolScript, ["inspect", "--input", sourcePath, "--output", inspectPath]);
    if (res.code !== 0) {
      await rm(dir, { recursive: true, force: true });
      throw this.parsePythonError(res.stderr, "inspect_failed");
    }

    const inspect = (await Bun.file(inspectPath).json()) as InspectResult;
    const baseTitle = safeOrigName.replace(/\.[^.]+$/, "") || safeOrigName;
    const analysis = this.store.addAnalysis({
      id,
      title: baseTitle.slice(0, 80),
      fileName: safeOrigName,
      fileExt: ext,
      fileBytes: input.file.size,
      question: input.question.trim().slice(0, 4000),
      rowGrain: input.rowGrain.trim().slice(0, 500),
      lang: input.lang,
      model: input.model,
      status: "draft",
    });
    this.emitAnalysis(analysis);
    return { analysis, inspect };
  }

  /** Re-inspect a draft analysis when the user changes encoding, delimiter, or headerRow in preview. */
  async reinspect(
    id: string,
    opts: { encoding?: string | null; delimiter?: string | null; headerRow?: number | null },
  ): Promise<InspectResult> {
    const a = this.must(id);
    const dir = this.dir(id);
    const sourcePath = join(dir, `source${a.fileExt}`);
    const inspectPath = join(dir, "inspect.json");
    const args = ["inspect", "--input", sourcePath, "--output", inspectPath];
    if (opts.encoding) args.push("--encoding", opts.encoding);
    if (opts.delimiter) args.push("--delimiter", opts.delimiter);
    if (typeof opts.headerRow === "number" && Number.isInteger(opts.headerRow) && opts.headerRow >= 0) {
      args.push("--header-row", String(opts.headerRow));
    }
    const res = await this.pyEnv.runTool(this.toolScript, args);
    if (res.code !== 0) throw this.parsePythonError(res.stderr, "inspect_failed");
    return (await Bun.file(inspectPath).json()) as InspectResult;
  }

  async readInspect(id: string): Promise<InspectResult | null> {
    const f = Bun.file(join(this.dir(id), "inspect.json"));
    return (await f.exists()) ? ((await f.json()) as InspectResult) : null;
  }

  async readSchema(id: string): Promise<SchemaInfo | null> {
    const f = Bun.file(join(this.dir(id), "schema.json"));
    return (await f.exists()) ? ((await f.json()) as SchemaInfo) : null;
  }

  async readProfile(id: string): Promise<ProfileResult | null> {
    const f = Bun.file(join(this.dir(id), "profile.json"));
    return (await f.exists()) ? ((await f.json()) as ProfileResult) : null;
  }

  /**
   * Step 2: Confirm sheets/headers/column types -> run Python ingest + profile (no model needed),
   * then kick off the Data Analyst agent if Space is available (or stay in `profiled` if skipAgent).
   */
  async startAnalysis(
    id: string,
    body: {
      config: IngestConfig;
      question?: string;
      rowGrain?: string;
      lang?: ReportLang;
      model?: string | null;
      skipAgent?: boolean;
    },
  ): Promise<{ analysis: AnalysisRecord; schema: SchemaInfo; profile: ProfileResult; message: MessageRecord | null }> {
    let a = this.must(id);
    if (this.store.running(id).length) throw new AppError("busy", 409);

    const choices = await this.models();
    if (body.model !== undefined) checkModelChoice(body.model, choices.options);

    const patch: Parameters<Store["patchAnalysis"]>[1] = { status: "profiling", lastError: null, lastErrorDetail: null };
    if (body.question !== undefined) patch.question = body.question.trim().slice(0, 4000);
    if (body.rowGrain !== undefined) patch.rowGrain = body.rowGrain.trim().slice(0, 500);
    if (body.lang === "zh" || body.lang === "en") patch.lang = body.lang;
    if (body.model !== undefined) patch.model = body.model;
    a = this.store.patchAnalysis(id, patch);
    this.emitAnalysis(a);

    const dir = this.dir(id);
    const sourcePath = join(dir, `source${a.fileExt}`);
    const configPath = join(dir, "config.json");
    await Bun.write(configPath, JSON.stringify(body.config, null, 2));

    const ingestRes = await this.pyEnv.runTool(this.toolScript, [
      "ingest",
      "--input",
      sourcePath,
      "--config",
      configPath,
      "--out-dir",
      dir,
    ]);
    if (ingestRes.code !== 0) {
      const err = this.parsePythonError(ingestRes.stderr, "ingest_failed");
      a = this.store.patchAnalysis(id, { status: "draft", lastError: err.code, lastErrorDetail: err.detail ?? err.code });
      this.emitAnalysis(a);
      throw err;
    }

    const profilePath = join(dir, "profile.json");
    const profileRes = await this.pyEnv.runTool(this.toolScript, [
      "profile",
      "--analysis-dir",
      dir,
      "--output",
      profilePath,
      "--skills-dir",
      this.skillsDir,
    ]);
    if (profileRes.code !== 0) {
      const err = this.parsePythonError(profileRes.stderr, "profile_failed");
      a = this.store.patchAnalysis(id, { status: "failed", lastError: err.code, lastErrorDetail: err.detail ?? err.code });
      this.emitAnalysis(a);
      throw err;
    }

    const schema = (await Bun.file(join(dir, "schema.json")).json()) as SchemaInfo;
    const profile = (await Bun.file(profilePath).json()) as ProfileResult;
    a = this.store.patchAnalysis(id, { status: "profiled" });
    this.emitAnalysis(a);

    if (body.skipAgent || !this.space) {
      return { analysis: a, schema, profile, message: null };
    }

    const userText =
      a.question.trim() ||
      (a.lang === "zh" ? "全面分析这份表格的数据质量、关键趋势与主要结论。" : "Run a comprehensive analysis of this spreadsheet.");
    const userMsg = this.store.addMessage({ analysisId: id, role: "user", text: userText, status: "done" });
    this.emitMessage(userMsg);
    const reply = this.store.addMessage({ analysisId: id, role: "agent", text: "", status: "running", model: a.model });
    a = this.store.patchAnalysis(id, { status: "running" });
    this.emitAnalysis(a);

    const prompt = initialAnalysisPrompt(a, dir, schema, profile);
    const runtime = a.model ? runtimeOf(a.model) : choices.defaultRuntime;
    const msg = await this.startTurn(a, reply, prompt, {
      model: a.model,
      runtime,
      restate: async () => prompt,
    });
    return { analysis: this.must(id), schema, profile, message: msg };
  }

  /** Follow-up question on an existing analysis (reuses session unless runtime changed). */
  async sendFollowUp(
    id: string,
    text: string,
    model?: string | null,
  ): Promise<{ message: MessageRecord; runtimeSwitched: boolean }> {
    if (!this.space) throw new AppError("space_unavailable", 503);
    let a = this.must(id);
    if (a.status === "draft" || a.status === "profiling") throw new AppError("not_ingested", 409);
    if (this.store.running(id).length) throw new AppError("busy", 409);

    const trimmed = text.trim();
    if (!trimmed) throw new AppError("message_empty", 400);
    if (trimmed.length > 8_000) throw new AppError("message_too_long", 400);

    const choices = await this.models();
    if (model !== undefined) checkModelChoice(model, choices.options);
    if (model !== undefined && model !== a.model) {
      a = this.store.patchAnalysis(id, { model });
    }

    const dir = this.dir(id);
    const schema = await this.readSchema(id);
    const profile = await this.readProfile(id);
    if (!schema || !profile) throw new AppError("not_ingested", 409);

    const userMsg = this.store.addMessage({ analysisId: id, role: "user", text: trimmed, status: "done" });
    this.emitMessage(userMsg);
    const reply = this.store.addMessage({ analysisId: id, role: "agent", text: "", status: "running", model: a.model });
    a = this.store.patchAnalysis(id, { status: "running", lastError: null, lastErrorDetail: null });
    this.emitAnalysis(a);

    const runtime = a.model ? runtimeOf(a.model) : choices.defaultRuntime;
    const runtimeSwitched = Boolean(
      a.sessionId && (a.sessionRuntime ? Boolean(runtime) && runtime !== a.sessionRuntime : Boolean(a.model)),
    );
    const sessionId = runtimeSwitched ? undefined : a.sessionId ?? undefined;

    const restate = async () => {
      const cur = await readResolvedVersion(dir);
      return freshSessionFollowUpPrompt(a, dir, schema, profile, cur, trimmed);
    };
    const prompt = sessionId ? followUpPrompt(a, dir, trimmed) : await restate();

    const msg = await this.startTurn(a, reply, prompt, { sessionId, model: a.model, runtime, restate });
    return { message: msg, runtimeSwitched };
  }

  /** Retry the last failed or stopped turn. */
  async retry(id: string): Promise<MessageRecord> {
    if (!this.space) throw new AppError("space_unavailable", 503);
    let a = this.must(id);
    if (this.store.running(id).length) throw new AppError("busy", 409);

    const schema = await this.readSchema(id);
    const profile = await this.readProfile(id);
    if (!schema || !profile) throw new AppError("not_ingested", 409);

    const msgs = this.store.messages(id);
    const lastUser = [...msgs].reverse().find((m) => m.role === "user" && m.kind === "text");
    const choices = await this.models();
    const dir = this.dir(id);

    const userMsg = this.store.addMessage({ analysisId: id, role: "user", kind: "retry", text: "", status: "done" });
    this.emitMessage(userMsg);
    const reply = this.store.addMessage({ analysisId: id, role: "agent", text: "", status: "running", model: a.model });
    a = this.store.patchAnalysis(id, { status: "running", lastError: null, lastErrorDetail: null });
    this.emitAnalysis(a);

    const runtime = a.model ? runtimeOf(a.model) : choices.defaultRuntime;
    const runtimeSwitched = Boolean(
      a.sessionId && (a.sessionRuntime ? Boolean(runtime) && runtime !== a.sessionRuntime : Boolean(a.model)),
    );
    const sessionId = runtimeSwitched ? undefined : a.sessionId ?? undefined;

    const restate = async () => {
      const cur = await readResolvedVersion(dir);
      if (lastUser && a.currentVersion > 0) {
        return freshSessionFollowUpPrompt(a, dir, schema, profile, cur, lastUser.text);
      }
      return initialAnalysisPrompt(a, dir, schema, profile);
    };
    const prompt = sessionId && lastUser && a.currentVersion > 0 ? followUpPrompt(a, dir, lastUser.text) : await restate();
    return this.startTurn(a, reply, prompt, { sessionId, model: a.model, runtime, restate });
  }

  private async startTurn(
    analysis: AnalysisRecord,
    reply: MessageRecord,
    message: string,
    turn: TurnSpec,
  ): Promise<MessageRecord> {
    this.emitMessage(reply);
    const dir = this.dir(analysis.id);
    const fp = await fileFingerprint(join(dir, "analysis.json"));
    this.turnCtx.set(reply.id, {
      beforeMtime: fp.mtime,
      beforeHash: fp.hash,
      repairUsed: Boolean(turn.repairUsed),
    });

    const buildBody = (msg: string, sessionId?: string) => ({
      message: msg,
      ...(sessionId ? { sessionId } : {}),
      ...(turn.model ? { model: turn.model } : {}),
      permissionMode: "bypassPermissions",
    });

    let run: RunStream;
    let fresh = !turn.sessionId;
    try {
      try {
        run = await this.space!.chat(this.agent, buildBody(message, turn.sessionId));
      } catch (e) {
        if (!(turn.sessionId && turn.restate && e instanceof SpaceError && e.status === 400 && /switch runtimes/i.test(e.message))) {
          throw e;
        }
        fresh = true;
        run = await this.space!.chat(this.agent, buildBody(await turn.restate()));
      }
    } catch (e) {
      this.turnCtx.delete(reply.id);
      const errMsg = (e as Error).message || "chat_failed";
      const code = e instanceof SpaceError && e.status === 409 ? "busy" : isQuotaError(errMsg) ? "quota_exceeded" : "chat_failed";
      const done = this.store.finishMessage(reply.id, "failed", code, errMsg);
      this.emitMessage(done);
      const cur = this.store.analysis(analysis.id);
      if (cur) {
        this.emitAnalysis(
          this.store.patchAnalysis(cur.id, {
            status: cur.currentVersion > 0 ? "done" : "failed",
            lastError: code,
            lastErrorDetail: errMsg,
          }),
        );
      }
      return done;
    }

    const cur = this.store.analysis(analysis.id);
    if (cur) {
      const p: Parameters<Store["patchAnalysis"]>[1] = {};
      if (fresh) {
        if (cur.sessionId) p.sessionId = null;
        if (cur.sessionRuntime !== turn.runtime) p.sessionRuntime = turn.runtime;
      } else if (!cur.sessionRuntime && turn.runtime) {
        p.sessionRuntime = turn.runtime;
      }
      if (Object.keys(p).length) this.emitAnalysis(this.store.patchAnalysis(cur.id, p));
    }

    const m = this.store.patchMessage(reply.id, { runId: run.runId });
    this.emitMessage(m);
    this.read(m.id, run);
    return m;
  }

  private read(msgId: number, first: RunStream | null) {
    if (this.reading.has(msgId)) return;
    this.reading.add(msgId);
    const p = this.consume(msgId, first).finally(() => {
      this.reading.delete(msgId);
      this.pending.delete(p);
    });
    this.pending.add(p);
  }

  private async consume(msgId: number, first: RunStream | null): Promise<void> {
    const start = this.store.message(msgId);
    if (!start) return;
    const analysisId = start.analysisId;
    const seen = new Set<string>();
    let run = first;
    let error = "";
    let status = "";
    let ended = false;

    for (let attempt = 0; attempt < 5 && !ended; attempt++) {
      const m = this.store.message(msgId);
      if (!m || m.status !== "running" || !m.runId) return;
      if (!run) {
        if (attempt > 0) await Bun.sleep(this.retryMs * attempt);
        try {
          run = await this.space!.attach(this.agent, m.runId, m.lastSeq);
        } catch (e) {
          if (e instanceof SpaceError && e.status === 404) {
            if (!error) error = "interrupted";
            break;
          }
          continue;
        }
      }
      try {
        for await (const ev of run.events) {
          const cur = this.store.message(msgId);
          if (!cur) return;
          const p = parseEvent(ev.data);
          const patch: Parameters<Store["patchMessage"]>[1] = {};
          if (ev.seq !== null) patch.lastSeq = ev.seq;
          if (p.session) {
            const a = this.store.analysis(analysisId);
            if (a && a.sessionId !== p.session) this.store.patchAnalysis(analysisId, { sessionId: p.session });
          }
          let parts: Part[] | null = null;
          if (p.text) {
            parts = [...cur.parts, { k: "text", v: p.text }];
            patch.text = cur.text ? `${cur.text}\n\n${p.text}` : p.text;
          }
          if (p.step && !(p.stepId && seen.has(p.stepId))) {
            if (p.stepId) seen.add(p.stepId);
            parts = [...(parts ?? cur.parts), { k: "step", v: p.step }];
          }
          if (p.result && !cur.text && !patch.text) {
            parts = [...(parts ?? cur.parts), { k: "text", v: p.result }];
            patch.text = p.result;
          }
          if (parts) patch.parts = parts.slice(-MAX_PARTS);
          if (p.error) {
            error = p.error;
            status = p.status ?? status;
          }
          if (p.done) ended = true;
          const keys = Object.keys(patch);
          if (keys.length === 1 && keys[0] === "lastSeq") this.store.patchMessage(msgId, patch);
          else if (keys.length) this.emitMessage(this.store.patchMessage(msgId, patch));
        }
      } catch {
        // stream dropped; re-attach on next attempt
      }
      run = null;
    }

    await this.finishTurn(msgId, { ended, error, status });
  }

  /**
   * Decide turn outcome strictly by whether a NEW analysis.json was written in THIS turn and passes
   * full server-side SQL re-execution verification (handling Codex's "stream ended without turn.completed"
   * quirk while rejecting stale prior-turn files).
   */
  private async finishTurn(msgId: number, r: { ended: boolean; error: string; status: string }) {
    const m = this.store.message(msgId);
    if (!m || m.status !== "running") return;
    const analysisId = m.analysisId;
    const a = this.store.analysis(analysisId);
    if (!a) return;
    const dir = this.dir(analysisId);

    const ctx = this.turnCtx.get(msgId);
    this.turnCtx.delete(msgId);

    if (r.status === "stopped") {
      const done = this.store.finishMessage(msgId, "stopped");
      this.emitMessage(done);
      this.emitAnalysis(this.store.patchAnalysis(analysisId, { status: a.currentVersion > 0 ? "done" : "profiled" }));
      return;
    }

    // Quota exhaustion: stop immediately and show raw error text to user; never auto-retry!
    if (r.error && isQuotaError(r.error)) {
      const done = this.store.finishMessage(msgId, "failed", "quota_exceeded", r.error);
      this.emitMessage(done);
      this.emitAnalysis(
        this.store.patchAnalysis(analysisId, {
          status: a.currentVersion > 0 ? "done" : "failed",
          lastError: "quota_exceeded",
          lastErrorDetail: r.error,
        }),
      );
      return;
    }

    const raw = await readRawAnalysis(dir);
    // Determine if analysis.json was newly written in THIS turn (never accept an unchanged old file!)
    const changed = Boolean(
      raw &&
        (ctx ? raw.hash !== ctx.beforeHash || raw.mtime !== ctx.beforeMtime : raw.mtime >= m.createdAt),
    );

    if (changed && raw) {
      if (!raw.ok) {
        await this.handleValidationFailure(a, msgId, [raw.error], Boolean(ctx?.repairUsed));
        return;
      }

      const nextVer = await nextVersionNumber(dir);
      const verified = await verifyAndResolveAnalysis(dir, raw.data, {
        version: nextVer,
        lang: a.lang,
        model: m.model ?? a.model ?? a.sessionRuntime,
      });

      if (verified.ok) {
        await saveVersionSnapshot(dir, verified.resolved);
        const done = this.store.finishMessage(msgId, "done", null, null, nextVer);
        this.emitMessage(done);
        const updated = this.store.patchAnalysis(analysisId, {
          title: verified.resolved.title.rendered.slice(0, 120) || a.title,
          currentVersion: nextVer,
          status: "done",
          lastError: null,
          lastErrorDetail: null,
        });
        this.emitAnalysis(updated);
        return;
      }

      await this.handleValidationFailure(a, msgId, verified.errors, Boolean(ctx?.repairUsed));
      return;
    }

    // No new analysis.json was produced in this turn
    let errCode = "no_analysis";
    let errDetail = r.error || "The analyst did not write an updated analysis.json in this turn.";
    if (r.error === "interrupted") {
      errCode = "interrupted";
      errDetail = "The run was interrupted before finishing.";
    } else if (r.error) {
      errCode = "chat_failed";
      errDetail = r.error;
    }

    const done = this.store.finishMessage(msgId, "failed", errCode, errDetail);
    this.emitMessage(done);
    this.emitAnalysis(
      this.store.patchAnalysis(analysisId, {
        status: a.currentVersion > 0 ? "done" : "failed",
        lastError: errCode,
        lastErrorDetail: errDetail,
      }),
    );
  }

  private async handleValidationFailure(
    a: AnalysisRecord,
    msgId: number,
    errors: string[],
    repairAlreadyUsed: boolean,
  ): Promise<void> {
    const errSummary = errors.slice(0, 8).join("; ");
    const failed = this.store.finishMessage(msgId, "failed", "analysis_invalid", errSummary);
    this.emitMessage(failed);

    // At most ONE automatic repair attempt per turn
    if (!repairAlreadyUsed && this.space && a.sessionId) {
      const dir = this.dir(a.id);
      const repairUser = this.store.addMessage({
        analysisId: a.id,
        role: "user",
        kind: "repair",
        text: errSummary,
        status: "done",
      });
      this.emitMessage(repairUser);
      const reply = this.store.addMessage({
        analysisId: a.id,
        role: "agent",
        text: "",
        status: "running",
        model: a.model,
      });
      const prompt = repairPrompt(dir, a.lang, errors);
      await this.startTurn(a, reply, prompt, {
        sessionId: a.sessionId,
        model: a.model,
        runtime: a.sessionRuntime,
        repairUsed: true,
      });
      return;
    }

    this.emitAnalysis(
      this.store.patchAnalysis(a.id, {
        status: a.currentVersion > 0 ? "done" : "failed",
        lastError: "analysis_invalid",
        lastErrorDetail: errSummary,
      }),
    );
  }

  /** Re-attach to any in-flight Space agent runs after server restart. */
  resume(): number {
    let count = 0;
    for (const m of this.store.running()) {
      if (!this.space || !m.runId) {
        const done = this.store.finishMessage(m.id, "failed", this.space ? "interrupted" : "space_unavailable");
        this.emitMessage(done);
        const a = this.store.analysis(m.analysisId);
        if (a) {
          this.emitAnalysis(
            this.store.patchAnalysis(a.id, {
              status: a.currentVersion > 0 ? "done" : "failed",
              lastError: "interrupted",
            }),
          );
        }
        continue;
      }
      this.read(m.id, null);
      count++;
    }
    return count;
  }

  async stop(id: string): Promise<boolean> {
    this.must(id);
    const m = this.store.running(id)[0];
    if (!m) return false;
    if (this.space && m.runId) {
      try {
        await this.space.stop(this.agent, m.runId);
        return true;
      } catch {
        // run already ended on Space
      }
    }
    await this.finishTurn(m.id, { ended: false, error: "", status: "stopped" });
    return true;
  }

  versions(id: string): Promise<VersionMeta[]> {
    return listVersionMetas(this.dir(id));
  }

  async resolved(id: string, version?: number): Promise<ResolvedAnalysis | null> {
    this.must(id);
    return readResolvedVersion(this.dir(id), version);
  }

  async restore(id: string, targetVersion: number): Promise<{ analysis: AnalysisRecord; resolved: ResolvedAnalysis }> {
    const a = this.must(id);
    if (this.store.running(id).length) throw new AppError("busy", 409);
    const restored = await restoreArchivedVersion(this.dir(id), targetVersion, a.lang);
    if (!restored) throw new AppError("version_not_found", 404);
    const updated = this.store.patchAnalysis(id, {
      title: restored.title.rendered.slice(0, 120) || a.title,
      currentVersion: restored.version,
      status: "done",
      lastError: null,
      lastErrorDetail: null,
    });
    this.emitAnalysis(updated);
    return { analysis: updated, resolved: restored };
  }

  /** Delete an analysis together with its uploaded source file, SQLite database, profile, queries, and versions. */
  async remove(id: string): Promise<void> {
    this.must(id);
    await this.stop(id).catch(() => false);
    this.store.removeAnalysis(id);
    await rm(this.dir(id), { recursive: true, force: true });
    this.emit({ type: "gone", id });
  }

  /** Server-side paginated Data tab browsing with sorting and filtering (never sends whole table to page). */
  async browseTable(
    id: string,
    opts: {
      table?: string;
      page?: number;
      pageSize?: number;
      sortCol?: string;
      sortDir?: "asc" | "desc";
      filterCol?: string;
      search?: string;
    },
  ): Promise<{
    table: string;
    originalName: string;
    columns: Array<{ internalName: string; originalName: string; type: string }>;
    rows: unknown[][];
    totalRows: number;
    page: number;
    pageSize: number;
  }> {
    this.must(id);
    const schema = await this.readSchema(id);
    if (!schema || !schema.tables.length) throw new AppError("not_ingested", 404);

    const tbl = (opts.table ? schema.tables.find((t) => t.internalName === opts.table) : schema.tables[0]) ?? null;
    if (!tbl) throw new AppError("table_not_found", 404);

    const pageSize = Math.max(10, Math.min(opts.pageSize ?? 50, 200));
    const page = Math.max(1, Math.floor(opts.page ?? 1));
    const offset = (page - 1) * pageSize;

    const validCols = new Set(tbl.columns.map((c) => c.internalName));
    const dbPath = join(this.dir(id), "data.db");

    if (!tbl.columns.length || tbl.rowCount === 0) {
      return {
        table: tbl.internalName,
        originalName: tbl.originalName,
        columns: tbl.columns.map((c) => ({ internalName: c.internalName, originalName: c.originalName, type: c.type })),
        rows: [],
        totalRows: 0,
        page,
        pageSize,
      };
    }

    const whereParts: string[] = [];
    const params: unknown[] = [];
    const search = (opts.search ?? "").trim();
    if (search) {
      const likeVal = `%${search}%`;
      if (opts.filterCol && validCols.has(opts.filterCol)) {
        whereParts.push(`CAST("${opts.filterCol}" AS TEXT) LIKE ?`);
        params.push(likeVal);
      } else {
        const ors = tbl.columns.map((c) => `CAST("${c.internalName}" AS TEXT) LIKE ?`);
        whereParts.push(`(${ors.join(" OR ")})`);
        for (let i = 0; i < tbl.columns.length; i++) params.push(likeVal);
      }
    }
    const whereSql = whereParts.length ? `WHERE ${whereParts.join(" AND ")}` : "";

    let orderSql = "";
    if (opts.sortCol && validCols.has(opts.sortCol)) {
      const dir = opts.sortDir === "desc" ? "DESC" : "ASC";
      orderSql = `ORDER BY "${opts.sortCol}" ${dir}`;
    }

    const countRes = await executeReadOnlyQuery(dbPath, `SELECT COUNT(*) AS cnt FROM "${tbl.internalName}" ${whereSql}`, {
      params,
      maxRows: 1,
    });
    if (!countRes.ok) throw new AppError("query_failed", 500, countRes.error);
    const totalRows = Number(countRes.rows[0]?.[0] ?? 0);

    const selectCols = tbl.columns.map((c) => `"${c.internalName}"`).join(", ");
    const dataRes = await executeReadOnlyQuery(
      dbPath,
      `SELECT ${selectCols} FROM "${tbl.internalName}" ${whereSql} ${orderSql} LIMIT ? OFFSET ?`,
      { params: [...params, pageSize, offset], maxRows: pageSize },
    );
    if (!dataRes.ok) throw new AppError("query_failed", 500, dataRes.error);

    return {
      table: tbl.internalName,
      originalName: tbl.originalName,
      columns: tbl.columns.map((c) => ({ internalName: c.internalName, originalName: c.originalName, type: c.type })),
      rows: dataRes.rows,
      totalRows,
      page,
      pageSize,
    };
  }
}
