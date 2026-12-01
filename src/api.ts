/**
 * HTTP API surface for Table Analysis (all routes relative to app origin):
 * - Python environment status & setup trigger
 * - Models list from Space
 * - Analyses CRUD, upload/inspect, confirm/start, follow-up messages, retry, stop, versions & restore
 * - Server-paginated table browser
 * - Exports: Markdown report, single-file offline HTML report, and formula-safe CSV per query
 * - SSE live update stream
 */
import { ANALYSIS_ID_RE, parseModelPick, type AnalysesService, type LiveEvent } from "./analyses.ts";
import { AppError, errorResponse } from "./errors.ts";
import { renderHtmlReport, renderMarkdownReport, toSafeCsv } from "./export.ts";
import { QUERY_ID_RE } from "./sql.ts";
import type { IngestConfig, ReportLang } from "./types.ts";

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });

/** Same-origin CSRF guard on mutating requests. */
export function sameOrigin(req: Request): boolean {
  if (req.method === "GET" || req.method === "HEAD") return true;
  const origin = req.headers.get("origin");
  if (origin === "null") return false;
  if (origin) {
    try {
      return new URL(origin).host === (req.headers.get("host") ?? new URL(req.url).host);
    } catch {
      return false;
    }
  }
  const site = req.headers.get("sec-fetch-site");
  return !site || site === "same-origin" || site === "none";
}

type Handler = (req: Request & { params: Record<string, string> }) => Response | Promise<Response>;
const wrap =
  (fn: Handler): Handler =>
  async (req) => {
    try {
      if (!sameOrigin(req)) throw new AppError("cross_origin", 403);
      return await fn(req);
    } catch (e) {
      return errorResponse(e);
    }
  };

function safeAsciiFilename(title: string, ext: string): string {
  const ascii = title
    .normalize("NFKD")
    .replace(/[^\x20-\x7e]/g, "")
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .toLowerCase();
  return `${ascii || "analysis"}.${ext}`;
}

function safeUtf8Filename(title: string, ext: string): string {
  const tidy = title
    .normalize("NFC")
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/^-+|-+$/g, "");
  const cut = Array.from(tidy).slice(0, 60).join("").replace(/^-+|-+$/g, "");
  return `${cut || "analysis"}.${ext}`;
}

const rfc5987 = (s: string) =>
  encodeURIComponent(s).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

function attachmentHeader(title: string, ext: string): string {
  return `attachment; filename="${safeAsciiFilename(title, ext)}"; filename*=UTF-8''${rfc5987(safeUtf8Filename(title, ext))}`;
}

export function liveStream(svc: AnalysesService, signal: AbortSignal, keepaliveMs = 20_000): Response {
  const enc = new TextEncoder();
  let off = () => {};
  let timer: ReturnType<typeof setInterval> | undefined;

  const body = new ReadableStream<Uint8Array>({
    start(ctrl) {
      const send = (s: string) => {
        try {
          ctrl.enqueue(enc.encode(s));
        } catch {
          close();
        }
      };
      const close = () => {
        off();
        if (timer) clearInterval(timer);
        try {
          ctrl.close();
        } catch {
          // already closed
        }
      };
      send(": hello\n\n");
      send(`data: ${JSON.stringify({ type: "env", env: svc.pyEnv.state })}\n\n`);
      off = svc.subscribe((e: LiveEvent) => send(`data: ${JSON.stringify(e)}\n\n`));
      timer = setInterval(() => send(": keepalive\n\n"), keepaliveMs);
      signal.addEventListener("abort", close);
    },
    cancel() {
      off();
      if (timer) clearInterval(timer);
    },
  });

  return new Response(body, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    },
  });
}

function assertId(id: string | undefined): string {
  if (!id || !ANALYSIS_ID_RE.test(id)) throw new AppError("not_found", 404);
  return id;
}

export function apiRoutes(svc: AnalysesService) {
  return {
    "/api/env": {
      GET: wrap(async () => {
        if (svc.pyEnv.state.state === "unknown" && (await svc.pyEnv.ready())) {
          svc.pyEnv.state = { state: "ready", stage: null };
        }
        return json({ ok: true, env: svc.pyEnv.state });
      }),
      POST: wrap(async () => {
        // Trigger async setup if not ready; returns current state immediately
        void svc.pyEnv.ensure().catch(() => {});
        return json({ ok: true, env: svc.pyEnv.state }, 202);
      }),
    },

    "/api/models": {
      GET: wrap(async () => json({ ok: true, ...(await svc.models()) })),
    },

    "/api/analyses": {
      GET: wrap(() => json({ ok: true, analyses: svc.store.analyses() })),
    },

    "/api/analyses/upload": {
      POST: wrap(async (req) => {
        let fd: FormData;
        try {
          fd = await req.formData();
        } catch {
          throw new AppError("bad_request", 400);
        }
        const file = fd.get("file");
        if (!file || typeof file === "string") throw new AppError("file_missing", 400);
        const question = typeof fd.get("question") === "string" ? (fd.get("question") as string) : "";
        const rowGrain = typeof fd.get("rowGrain") === "string" ? (fd.get("rowGrain") as string) : "";
        const langRaw = typeof fd.get("lang") === "string" ? (fd.get("lang") as string) : "zh";
        const lang: ReportLang = langRaw === "en" ? "en" : "zh";
        const model = parseModelPick(fd.get("model"));

        const { analysis, inspect } = await svc.upload({ file, question, rowGrain, lang, model });
        return json({ ok: true, analysis, inspect }, 201);
      }),
    },

    "/api/analyses/:id": {
      GET: wrap(async (req) => {
        const id = assertId(req.params.id);
        const analysis = svc.must(id);
        const url = new URL(req.url);
        const verParam = url.searchParams.get("version");
        const ver = verParam && /^\d+$/.test(verParam) ? Number(verParam) : undefined;
        const [inspect, schema, profile, resolved, versions] = await Promise.all([
          svc.readInspect(id),
          svc.readSchema(id),
          svc.readProfile(id),
          svc.resolved(id, ver),
          svc.versions(id),
        ]);
        return json({
          ok: true,
          analysis,
          inspect,
          schema,
          profile,
          resolved,
          versions,
          messages: svc.store.messages(id),
        });
      }),
      DELETE: wrap(async (req) => {
        const id = assertId(req.params.id);
        await svc.remove(id);
        return json({ ok: true });
      }),
    },

    "/api/analyses/:id/inspect": {
      POST: wrap(async (req) => {
        const id = assertId(req.params.id);
        const body = (await req.json().catch(() => null)) as {
          encoding?: string | null;
          delimiter?: string | null;
          headerRow?: number | null;
        } | null;
        if (!body || typeof body !== "object") throw new AppError("bad_request", 400);
        const inspect = await svc.reinspect(id, body);
        return json({ ok: true, inspect });
      }),
    },

    "/api/analyses/:id/start": {
      POST: wrap(async (req) => {
        const id = assertId(req.params.id);
        const body = (await req.json().catch(() => null)) as {
          config?: IngestConfig;
          question?: string;
          rowGrain?: string;
          lang?: ReportLang;
          model?: string | null;
          skipAgent?: boolean;
        } | null;
        if (!body || typeof body !== "object" || !body.config || !Array.isArray(body.config.sheets)) {
          throw new AppError("bad_config", 400);
        }
        const model = body.model === undefined ? undefined : parseModelPick(body.model);
        const res = await svc.startAnalysis(id, {
          config: body.config,
          question: body.question,
          rowGrain: body.rowGrain,
          lang: body.lang,
          model,
          skipAgent: Boolean(body.skipAgent),
        });
        return json({ ok: true, ...res }, 202);
      }),
    },

    "/api/analyses/:id/messages": {
      POST: wrap(async (req) => {
        const id = assertId(req.params.id);
        const body = (await req.json().catch(() => null)) as { text?: unknown; model?: unknown } | null;
        if (!body || typeof body !== "object" || typeof body.text !== "string") {
          throw new AppError("message_empty", 400);
        }
        const model = "model" in body ? parseModelPick(body.model) : undefined;
        const res = await svc.sendFollowUp(id, body.text, model);
        return json({ ok: true, ...res }, 202);
      }),
    },

    "/api/analyses/:id/retry": {
      POST: wrap(async (req) => {
        const id = assertId(req.params.id);
        const message = await svc.retry(id);
        return json({ ok: true, message }, 202);
      }),
    },

    "/api/analyses/:id/stop": {
      POST: wrap(async (req) => {
        const id = assertId(req.params.id);
        const stopped = await svc.stop(id);
        return json({ ok: true, stopped });
      }),
    },

    "/api/analyses/:id/versions/:ver/restore": {
      POST: wrap(async (req) => {
        const id = assertId(req.params.id);
        const verStr = req.params.ver ?? "";
        if (!/^\d+$/.test(verStr)) throw new AppError("version_not_found", 404);
        const res = await svc.restore(id, Number(verStr));
        return json({ ok: true, ...res });
      }),
    },

    "/api/analyses/:id/data": {
      GET: wrap(async (req) => {
        const id = assertId(req.params.id);
        const u = new URL(req.url);
        const page = Number(u.searchParams.get("page") || "1");
        const pageSize = Number(u.searchParams.get("pageSize") || "50");
        const sortDir = u.searchParams.get("sortDir") === "desc" ? "desc" : "asc";
        const data = await svc.browseTable(id, {
          table: u.searchParams.get("table") || undefined,
          page: Number.isFinite(page) ? page : 1,
          pageSize: Number.isFinite(pageSize) ? pageSize : 50,
          sortCol: u.searchParams.get("sortCol") || undefined,
          sortDir,
          filterCol: u.searchParams.get("filterCol") || undefined,
          search: u.searchParams.get("search") || undefined,
        });
        return json({ ok: true, ...data });
      }),
    },

    "/api/analyses/:id/export/markdown": {
      GET: wrap(async (req) => {
        const id = assertId(req.params.id);
        const analysis = svc.must(id);
        const u = new URL(req.url);
        const verParam = u.searchParams.get("version");
        const ver = verParam && /^\d+$/.test(verParam) ? Number(verParam) : undefined;
        const resolved = await svc.resolved(id, ver);
        if (!resolved) throw new AppError("no_analysis", 404);
        const profile = await svc.readProfile(id);
        const md = renderMarkdownReport(analysis, resolved, profile, resolved.lang);
        return new Response(md, {
          headers: {
            "content-type": "text/markdown; charset=utf-8",
            "content-disposition": attachmentHeader(resolved.title.rendered, "md"),
            "cache-control": "no-store",
          },
        });
      }),
    },

    "/api/analyses/:id/export/html": {
      GET: wrap(async (req) => {
        const id = assertId(req.params.id);
        const analysis = svc.must(id);
        const u = new URL(req.url);
        const verParam = u.searchParams.get("version");
        const ver = verParam && /^\d+$/.test(verParam) ? Number(verParam) : undefined;
        const resolved = await svc.resolved(id, ver);
        if (!resolved) throw new AppError("no_analysis", 404);
        const profile = await svc.readProfile(id);
        const html = renderHtmlReport(analysis, resolved, profile, resolved.lang);
        return new Response(html, {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-disposition": attachmentHeader(resolved.title.rendered, "html"),
            "cache-control": "no-store",
          },
        });
      }),
    },

    "/api/analyses/:id/queries/:qid/csv": {
      GET: wrap(async (req) => {
        const id = assertId(req.params.id);
        const qid = req.params.qid ?? "";
        if (!QUERY_ID_RE.test(qid)) throw new AppError("not_found", 404);
        const u = new URL(req.url);
        const verParam = u.searchParams.get("version");
        const ver = verParam && /^\d+$/.test(verParam) ? Number(verParam) : undefined;
        const resolved = await svc.resolved(id, ver);
        const q = resolved?.queries[qid];
        if (!q) throw new AppError("query_not_found", 404);
        const csv = toSafeCsv(q.columns, q.rows);
        return new Response(csv, {
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": attachmentHeader(`${qid}-${q.purpose}`, "csv"),
            "cache-control": "no-store",
          },
        });
      }),
    },

    "/api/live": {
      GET: (req: Request) => liveStream(svc, req.signal),
    },
  };
}
