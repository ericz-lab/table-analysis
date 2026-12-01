/** Structured application errors mapped to stable codes that the UI translates to zh/en. */
export class AppError extends Error {
  constructor(
    readonly code: string,
    readonly status = 400,
    readonly detail?: string,
    readonly meta?: Record<string, unknown>,
  ) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

export function errorResponse(e: unknown): Response {
  if (e instanceof AppError) {
    return Response.json(
      { ok: false, code: e.code, error: e.detail ?? e.code, ...(e.meta ? { meta: e.meta } : {}) },
      { status: e.status, headers: { "cache-control": "no-store" } },
    );
  }
  const msg = e instanceof Error ? e.message : String(e);
  return Response.json(
    { ok: false, code: "internal_error", error: msg.slice(0, 400) },
    { status: 500, headers: { "cache-control": "no-store" } },
  );
}
