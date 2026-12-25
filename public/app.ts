/**
 * Table Analysis web client — full-bleed bilingual (zh/en), light/dark editorial workspace.
 * Zero external runtime dependencies; reuses the shared pure SVG chart engine from ../src/charts.ts.
 */
import { escapeXml, renderChartSvg } from "../src/charts.ts";
import { renderSafeMarkdown } from "../src/markdown.ts";
import type {
  AnalysisRecord,
  ColumnType,
  DateFormat,
  IngestConfig,
  InspectResult,
  MessageRecord,
  ProfileResult,
  ReportLang,
  ResolvedAnalysis,
  ResolvedSegment,
  SchemaInfo,
  VersionMeta,
} from "../src/types.ts";
import { translate, translateError, type DictKey, type UiLang } from "./i18n.ts";

type EnvState = { state: "unknown" | "preparing" | "ready" | "failed"; stage?: string | null; code?: string; detail?: string };
type ModelOption = { value: string; runtime: string; tier: string; model: string; unavailable?: string };
type ActiveTab = "findings" | "charts" | "quality" | "data";
type ThemeMode = "system" | "light" | "dark";

type DataPage = {
  table: string;
  originalName: string;
  columns: Array<{ internalName: string; originalName: string; type: string }>;
  rows: unknown[][];
  totalRows: number;
  page: number;
  pageSize: number;
};

type EvidenceState = {
  queryId: string;
  highlightRow?: number;
  highlightCol?: string;
  returnFocus: HTMLElement | null;
};

const COL_TYPES: ColumnType[] = ["id", "text", "integer", "number", "currency", "percent", "date", "boolean"];
const DATE_FMTS: DateFormat[] = ["auto", "YMD", "MDY", "DMY", "chinese"];

const esc = escapeXml;

// Inline crisp geometric SVG icons (zero emoji, zero icon CDN)
const ICONS = {
  plus: '<svg class="icon-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M8 3v10M3 8h10"/></svg>',
  list: '<svg class="icon-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M2.5 4h11M2.5 8h11M2.5 12h7"/></svg>',
  chat: '<svg class="icon-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M2.5 3.5h11v7.5h-6l-3 2.5v-2.5h-2z"/></svg>',
  close: '<svg class="icon-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
  trash: '<svg class="icon-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/></svg>',
  download: '<svg class="icon-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.5v7.5M5 7.5l3 3 3-3M2.5 13h11"/></svg>',
  themeSystem: '<svg class="icon-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="8" cy="8" r="5.5"/><path d="M8 2.5a5.5 5.5 0 0 1 0 11z" fill="currentColor"/></svg>',
  themeLight: '<svg class="icon-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="8" r="3"/><path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1"/></svg>',
  themeDark: '<svg class="icon-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M12.8 9.8A5.2 5.2 0 0 1 6.2 3.2a5.5 5.5 0 1 0 6.6 6.6z"/></svg>',
  table: '<svg class="icon-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2" y="2.5" width="12" height="11" rx="1.5"/><path d="M2 6h12M6.5 6v7.5"/></svg>',
  upload: '<svg class="icon-svg" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M8 11V3.5M5 6.5l3-3 3 3M2.5 13h11"/></svg>',
};

function detectInitialLang(): UiLang {
  const q = new URLSearchParams(location.search).get("lang");
  if (q && /^en/i.test(q)) return "en";
  if (q && /^zh/i.test(q)) return "zh";
  try {
    const saved = localStorage.getItem("table-analysis.lang");
    if (saved === "en" || saved === "zh") return saved;
  } catch {
    // ignore
  }
  const nav = (navigator.languages || [navigator.language]).find((x) => /^(zh|en)/i.test(x || ""));
  return nav && /^en/i.test(nav) ? "en" : "zh";
}

function detectInitialTheme(): ThemeMode {
  const q = new URLSearchParams(location.search).get("theme");
  if (q === "light" || q === "dark") return q;
  try {
    const saved = localStorage.getItem("table-analysis.theme");
    if (saved === "light" || saved === "dark" || saved === "system") return saved;
  } catch {
    // ignore
  }
  return "system";
}

// Application State
const state = {
  lang: detectInitialLang() as UiLang,
  theme: detectInitialTheme() as ThemeMode,
  env: { state: "unknown", stage: null } as EnvState,
  models: [] as ModelOption[],
  defaultRuntime: null as string | null,
  analyses: [] as AnalysisRecord[],

  mode: "new" as "new" | "view",
  selectedId: null as string | null,
  activeTab: "findings" as ActiveTab,
  viewingVersion: null as number | null, // null = latest

  // Selected analysis details
  detail: null as AnalysisRecord | null,
  inspect: null as InspectResult | null,
  draftConfig: null as IngestConfig | null,
  schema: null as SchemaInfo | null,
  profile: null as ProfileResult | null,
  resolved: null as ResolvedAnalysis | null,
  versions: [] as VersionMeta[],
  messages: [] as MessageRecord[],

  // Upload form draft state
  uploadFile: null as File | null,
  uploadQuestion: "",
  uploadGrain: "",
  uploadReportLang: (detectInitialLang() === "en" ? "en" : "zh") as ReportLang,
  uploadModel: "",
  uploadBusy: false,
  startBusy: false,
  formError: null as string | null,

  // Data tab state
  dataTable: "",
  dataPage: 1,
  dataSortCol: "",
  dataSortDir: "asc" as "asc" | "desc",
  dataFilterCol: "",
  dataSearch: "",
  dataResult: null as DataPage | null,
  dataLoading: false,

  // Quality tab state
  qualitySheetIdx: 0,
  expandedCol: null as string | null,

  // Chat composer state
  composerText: "",
  composerModel: "", // "" = Space default
  composerBusy: false,
  composerError: null as string | null,

  // Delete confirmation & Drawers
  confirmDeleteId: null as string | null,
  evidence: null as EvidenceState | null,
  mobileListOpen: false,
  mobileChatOpen: false,
  restoringVersion: false,
};

const t = (key: DictKey, vars?: Record<string, string | number>) => translate(state.lang, key, vars);
const tErr = (code: string, detail?: string | null) => translateError(state.lang, code, detail);

function applyTheme(mode: ThemeMode, keep = true) {
  state.theme = mode;
  if (mode === "system") {
    delete document.documentElement.dataset.theme;
  } else {
    document.documentElement.dataset.theme = mode;
  }
  if (keep) try {
    localStorage.setItem("table-analysis.theme", mode);
  } catch {
    // ignore
  }
}

function applyLang(lang: UiLang, keep = true) {
  state.lang = lang;
  document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
  document.title = t("appTitle");
  if (keep) try {
    localStorage.setItem("table-analysis.lang", lang);
  } catch {
    // ignore
  }
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const body = (await res.json().catch(() => ({ ok: false, code: "generic" }))) as Record<string, unknown>;
  if (!res.ok || body.ok === false) {
    const code = typeof body.code === "string" ? body.code : "generic";
    const detail = typeof body.error === "string" ? body.error : null;
    throw { code, detail };
  }
  return body as T;
}

function buildConfigFromInspect(ins: InspectResult): IngestConfig {
  return {
    encoding: ins.encoding,
    delimiter: ins.delimiter,
    sheets: ins.sheets.map((s) => ({
      name: s.name,
      selected: s.selected,
      headerRow: s.headerRow,
      columns: s.columns.map((c) => ({
        index: c.index,
        originalName: c.originalName,
        type: c.inferredType,
        dateFormat: c.detectedDateFormat,
      })),
    })),
  };
}

async function loadInitial() {
  applyLang(state.lang);
  applyTheme(state.theme);
  render();

  const [envRes, modRes, listRes] = await Promise.allSettled([
    apiJson<{ env: EnvState }>("./api/env"),
    apiJson<{ options: ModelOption[]; defaultRuntime: string | null }>("./api/models"),
    apiJson<{ analyses: AnalysisRecord[] }>("./api/analyses"),
  ]);

  if (envRes.status === "fulfilled") {
    state.env = envRes.value.env;
    if (state.env.state === "unknown") {
      // Proactively prepare Python venv on first visit
      void apiJson("./api/env", { method: "POST" }).catch(() => {});
    }
  }
  if (modRes.status === "fulfilled") {
    state.models = modRes.value.options || [];
    state.defaultRuntime = modRes.value.defaultRuntime || null;
  }
  if (listRes.status === "fulfilled") {
    state.analyses = listRes.value.analyses || [];
    const hashId = location.hash.replace(/^#/, "");
    if (hashId && state.analyses.some((a) => a.id === hashId)) {
      await selectAnalysis(hashId);
    } else if (state.analyses.length > 0) {
      await selectAnalysis(state.analyses[0]!.id);
    }
  }

  connectLive();
  render();
}

function connectLive() {
  const es = new EventSource("./api/live");
  es.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data) as
        | { type: "env"; env: EnvState }
        | { type: "analysis"; analysis: AnalysisRecord }
        | { type: "message"; message: MessageRecord }
        | { type: "gone"; id: string };

      if (msg.type === "env") {
        state.env = msg.env;
        render();
        return;
      }
      if (msg.type === "gone") {
        state.analyses = state.analyses.filter((a) => a.id !== msg.id);
        if (state.selectedId === msg.id) {
          state.selectedId = null;
          state.detail = null;
          state.mode = "new";
          location.hash = "";
        }
        render();
        return;
      }
      if (msg.type === "analysis") {
        const idx = state.analyses.findIndex((a) => a.id === msg.analysis.id);
        if (idx >= 0) state.analyses[idx] = msg.analysis;
        else state.analyses.unshift(msg.analysis);

        if (state.selectedId === msg.analysis.id) {
          const prevStatus = state.detail?.status;
          const prevVer = state.detail?.currentVersion;
          state.detail = msg.analysis;
          if (
            msg.analysis.currentVersion !== prevVer ||
            (prevStatus !== msg.analysis.status && (msg.analysis.status === "done" || msg.analysis.status === "profiled" || msg.analysis.status === "failed"))
          ) {
            void refreshSelected(state.viewingVersion ?? undefined);
            return;
          }
        }
        render();
        return;
      }
      if (msg.type === "message" && state.selectedId === msg.message.analysisId) {
        const idx = state.messages.findIndex((m) => m.id === msg.message.id);
        if (idx >= 0) state.messages[idx] = msg.message;
        else state.messages.push(msg.message);
        render();
      }
    } catch {
      // ignore malformed SSE
    }
  };
}

async function selectAnalysis(id: string, version?: number) {
  state.selectedId = id;
  state.mode = "view";
  state.viewingVersion = version ?? null;
  state.mobileListOpen = false;
  state.evidence = null;
  state.formError = null;
  state.composerError = null;
  location.hash = id;
  await refreshSelected(version);
}

async function refreshSelected(version?: number) {
  if (!state.selectedId) return;
  const q = version ? `?version=${version}` : "";
  try {
    const res = await apiJson<{
      analysis: AnalysisRecord;
      inspect: InspectResult | null;
      schema: SchemaInfo | null;
      profile: ProfileResult | null;
      resolved: ResolvedAnalysis | null;
      versions: VersionMeta[];
      messages: MessageRecord[];
    }>(`./api/analyses/${state.selectedId}${q}`);
    state.detail = res.analysis;
    state.inspect = res.inspect;
    state.schema = res.schema;
    state.profile = res.profile;
    state.resolved = res.resolved;
    state.versions = res.versions || [];
    state.messages = res.messages || [];
    state.composerModel = res.analysis.model ?? "";
    if (res.analysis.status === "draft" && res.inspect) {
      if (!state.draftConfig || state.draftConfig.sheets.length !== res.inspect.sheets.length) {
        state.draftConfig = buildConfigFromInspect(res.inspect);
      }
    } else {
      state.draftConfig = null;
    }
    if (res.schema?.tables.length && !res.schema.tables.some((tb) => tb.internalName === state.dataTable)) {
      state.dataTable = res.schema.tables[0]!.internalName;
      state.dataPage = 1;
      state.dataSortCol = "";
      state.dataSearch = "";
      state.dataFilterCol = "";
      state.dataResult = null;
    }
    if (state.activeTab === "data" && res.schema?.tables.length) {
      void loadDataPage();
    }
    render();
  } catch (e) {
    const err = e as { code?: string; detail?: string };
    state.formError = tErr(err.code || "generic", err.detail);
    render();
  }
}

async function loadDataPage() {
  if (!state.selectedId || !state.dataTable) return;
  state.dataLoading = true;
  render();
  try {
    const p = new URLSearchParams({
      table: state.dataTable,
      page: String(state.dataPage),
      pageSize: "50",
    });
    if (state.dataSortCol) {
      p.set("sortCol", state.dataSortCol);
      p.set("sortDir", state.dataSortDir);
    }
    if (state.dataFilterCol) p.set("filterCol", state.dataFilterCol);
    if (state.dataSearch.trim()) p.set("search", state.dataSearch.trim());
    const res = await apiJson<DataPage>(`./api/analyses/${state.selectedId}/data?${p.toString()}`);
    state.dataResult = res;
  } catch {
    state.dataResult = null;
  } finally {
    state.dataLoading = false;
    render();
  }
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function statusBadgeHtml(status: AnalysisRecord["status"]): string {
  const key = `status_${status}` as DictKey;
  return `<span class="status-pill status-${esc(status)}"><span class="status-dot" aria-hidden="true"></span>${esc(t(key))}</span>`;
}

function renderSegments(segments: ResolvedSegment[]): string {
  return segments
    .map((seg) => {
      if (seg.kind === "text") return esc(seg.text);
      const v = seg.value;
      return `<button type="button" class="num-chip" data-evidence-q="${esc(v.query)}" data-evidence-row="${v.row}" data-evidence-col="${esc(
        v.column,
      )}" title="${esc(`${v.query}[${v.row}].${v.column}`)}">${esc(v.formatted)}</button>`;
    })
    .join("");
}

function renderModelOptionsHtml(selected: string): string {
  const opts = [`<option value=""${selected === "" ? " selected" : ""}>${esc(t("modelDefault"))}</option>`];
  for (const o of state.models) {
    const label = o.unavailable
      ? `${o.value}${o.model ? ` (${o.model})` : ""} — ${t("modelUnavailable")}: ${o.unavailable}`
      : `${o.value}${o.model ? ` (${o.model})` : ""}`;
    opts.push(
      `<option value="${esc(o.value)}"${selected === o.value ? " selected" : ""}${o.unavailable ? " disabled" : ""}>${esc(
        label,
      )}</option>`,
    );
  }
  return opts.join("");
}

function willSwitchRuntime(chosenModel: string): boolean {
  const a = state.detail;
  if (!a || !a.sessionId) return false;
  const targetRuntime = chosenModel ? chosenModel.split("/")[0] : state.defaultRuntime;
  if (a.sessionRuntime) return Boolean(targetRuntime && targetRuntime !== a.sessionRuntime);
  return Boolean(chosenModel);
}

function renderTopbar(): string {
  const themeIcon =
    state.theme === "light" ? ICONS.themeLight : state.theme === "dark" ? ICONS.themeDark : ICONS.themeSystem;
  const themeLabel =
    state.theme === "light" ? t("themeLight") : state.theme === "dark" ? t("themeDark") : t("themeAuto");
  const showChatToggle = state.mode === "view" && state.detail && state.detail.status !== "draft";

  return `<header class="topbar" data-space-bar>
    <div class="topbar-left">
      <button type="button" class="btn btn-ghost mobile-only" id="btn-mobile-list" data-space-item aria-label="${esc(t("listToggle"))}">
        ${ICONS.list}<span>${esc(t("listToggle"))}</span>
      </button>
      <button type="button" class="brand" id="btn-brand">
        <img src="./icon.svg" alt="">
        <span class="brand-text">${esc(t("appTitle"))}</span>
      </button>
    </div>
    <div class="topbar-right">
      ${
        showChatToggle
          ? `<button type="button" class="btn btn-ghost mobile-only" id="btn-mobile-chat" data-space-item aria-label="${esc(t("chatToggle"))}">${ICONS.chat}<span>${esc(t("chatToggle"))}</span></button>`
          : ""
      }
      <button type="button" class="btn btn-ghost btn-sm" id="btn-lang" aria-label="${esc(t("langSwitchAria"))}">
        ${state.lang === "zh" ? "中 / EN" : "EN / 中"}
      </button>
      <button type="button" class="btn btn-ghost btn-sm" id="btn-theme" aria-label="${esc(t("themeSwitchAria"))}" title="${esc(themeLabel)}">
        ${themeIcon}<span class="hide-sm">${esc(themeLabel)}</span>
      </button>
      <button type="button" class="btn btn-primary btn-sm" id="btn-new-analysis" data-space-item="main" aria-label="${esc(t("newAnalysis"))}">
        ${ICONS.plus}<span class="hide-sm">${esc(t("newAnalysis"))}</span>
      </button>
    </div>
  </header>`;
}

function renderSidebar(): string {
  const items = state.analyses.length
    ? state.analyses
        .map((a) => {
          const active = state.mode === "view" && state.selectedId === a.id;
          const confirming = state.confirmDeleteId === a.id;
          return `<div class="nav-item${active ? " active" : ""}" data-select-id="${esc(a.id)}" role="button" tabindex="0">
            <div class="nav-item-top">
              <span class="nav-item-title" title="${esc(a.title)}">${esc(a.title)}</span>
              <button type="button" class="nav-del-btn" data-ask-del="${esc(a.id)}" aria-label="${esc(t("deleteAria"))}" title="${esc(t("deleteAria"))}">${ICONS.trash}</button>
            </div>
            <div class="nav-item-meta">
              <span class="nav-item-file" title="${esc(a.fileName)}">${esc(a.fileName)}</span>
              ${statusBadgeHtml(a.status)}
            </div>
            ${
              confirming
                ? `<div class="confirm-inline" data-stop-prop="1">
                    <div>${esc(t("deletePrompt"))}</div>
                    <div class="confirm-inline-actions">
                      <button type="button" class="btn btn-sm" data-cancel-del="1">${esc(t("cancel"))}</button>
                      <button type="button" class="btn btn-sm btn-danger-solid" data-confirm-del="${esc(a.id)}">${esc(t("confirmDelete"))}</button>
                    </div>
                  </div>`
                : ""
            }
          </div>`;
        })
        .join("")
    : `<div class="empty-state">${esc(t("noAnalyses"))}</div>`;

  return `<aside class="sidebar${state.mobileListOpen ? " open" : ""}" aria-label="${esc(t("historyHeading"))}">
    <div class="sidebar-head">
      <span class="sidebar-title">${esc(t("historyHeading"))}</span>
      <button type="button" class="btn btn-ghost btn-sm mobile-only" id="btn-close-list" aria-label="${esc(t("close"))}">${ICONS.close}</button>
    </div>
    <div class="sidebar-list">${items}</div>
  </aside>`;
}

function renderEnvBanner(): string {
  if (state.env.state === "preparing") {
    const stageKey = (`envStage_${state.env.stage || "finding_python"}`) as DictKey;
    return `<div class="env-banner" role="status"><span>${esc(t("envPreparing"))}${esc(t(stageKey))}</span></div>`;
  }
  if (state.env.state === "failed") {
    return `<div class="env-banner error" role="alert">
      <span>${esc(t("envFailed"))}${esc(tErr(state.env.code || "env_failed", state.env.detail))}</span>
      <button type="button" class="btn btn-sm" id="btn-retry-env">${esc(t("retryEnv"))}</button>
    </div>`;
  }
  return "";
}

function renderUploadView(): string {
  return `<div class="main-scroll">
    <div class="reading-col form-stack">
      <div>
        <h1 class="page-heading">${esc(t("uploadTitle"))}</h1>
        <p class="page-lead">${esc(t("uploadLead"))}</p>
      </div>

      ${state.formError ? `<div class="notice-box danger" role="alert">${esc(state.formError)}</div>` : ""}

      <div class="dropzone" id="dropzone" role="button" tabindex="0" aria-label="${esc(t("dropPrompt"))}">
        <input type="file" id="file-input" accept=".csv,.tsv,.xlsx" hidden>
        <div class="dropzone-title">${esc(t("dropPrompt"))}</div>
        <div class="dropzone-sub">${esc(t("dropHint"))}</div>
        ${
          state.uploadFile
            ? `<div class="file-chosen">${ICONS.table}<span>${esc(state.uploadFile.name)}</span><span class="num-val">(${esc(
                formatBytes(state.uploadFile.size),
              )})</span></div>`
            : ""
        }
      </div>

      <div class="field">
        <label for="inp-question">${esc(t("questionLabel"))}</label>
        <textarea id="inp-question" class="textarea" placeholder="${esc(t("questionPlaceholder"))}">${esc(state.uploadQuestion)}</textarea>
      </div>

      <div class="field">
        <label for="inp-grain">${esc(t("grainLabel"))}</label>
        <input id="inp-grain" class="input" type="text" value="${esc(state.uploadGrain)}" placeholder="${esc(t("grainPlaceholder"))}">
      </div>

      <div class="field-grid">
        <div class="field">
          <label for="sel-report-lang">${esc(t("reportLangLabel"))}</label>
          <select id="sel-report-lang" class="select">
            <option value="zh"${state.uploadReportLang === "zh" ? " selected" : ""}>${esc(t("langZh"))}</option>
            <option value="en"${state.uploadReportLang === "en" ? " selected" : ""}>${esc(t("langEn"))}</option>
          </select>
        </div>
        <div class="field">
          <label for="sel-upload-model">${esc(t("modelLabel"))}</label>
          <select id="sel-upload-model" class="select">${renderModelOptionsHtml(state.uploadModel)}</select>
        </div>
      </div>

      <div class="notice-box">${esc(t("privacyNote"))}</div>

      <div>
        <button type="button" class="btn btn-primary" id="btn-upload-inspect"${!state.uploadFile || state.uploadBusy ? " disabled" : ""}>
          ${ICONS.upload}<span>${esc(state.uploadBusy ? t("uploading") : t("nextPreview"))}</span>
        </button>
      </div>
    </div>
  </div>`;
}

function renderDraftPreview(): string {
  const a = state.detail!;
  const ins = state.inspect;
  const cfg = state.draftConfig;
  if (!ins || !cfg) {
    return `<div class="main-scroll"><div class="empty-state">${esc(t("uploading"))}</div></div>`;
  }

  const fileWarnings = ins.warnings
    .map((w) =>
      w.code === "external_links_ignored" ? `<div class="notice-box warn">${esc(t("warnExternalLinks"))}</div>` : "",
    )
    .join("");

  const csvControls =
    ins.format === "csv" || ins.format === "tsv"
      ? `<div class="field-grid">
          <div class="field">
            <label for="sel-enc">${esc(t("encodingLabel"))}</label>
            <select id="sel-enc" class="select">
              ${["utf-8", "utf-8-sig", "gb18030", "utf-16"]
                .map((e) => `<option value="${e}"${(ins.encoding || "utf-8") === e ? " selected" : ""}>${e.toUpperCase()}</option>`)
                .join("")}
            </select>
          </div>
          <div class="field">
            <label for="sel-delim">${esc(t("delimiterLabel"))}</label>
            <select id="sel-delim" class="select">
              <option value=","${ins.delimiter === "," ? " selected" : ""}>${esc(t("delimComma"))}</option>
              <option value="\t"${ins.delimiter === "\t" ? " selected" : ""}>${esc(t("delimTab"))}</option>
              <option value=";"${ins.delimiter === ";" ? " selected" : ""}>${esc(t("delimSemicolon"))}</option>
              <option value="|"${ins.delimiter === "|" ? " selected" : ""}>${esc(t("delimPipe"))}</option>
            </select>
          </div>
        </div>`
      : "";

  const sheetsHtml = ins.sheets
    .map((sh, sIdx) => {
      const sc = cfg.sheets[sIdx]!;
      const warns = sh.warnings
        .map((w) => {
          if (w.code === "uncached_formulas") {
            return `<div class="notice-box danger">${esc(
              t("warnUncachedFormulas", { count: w.count ?? 0, samples: (w.samples || []).join(", ") }),
            )}</div>`;
          }
          if (w.code === "merged_cells") {
            return `<div class="notice-box warn">${esc(
              t("warnMergedCells", { count: w.count ?? 0, samples: (w.samples || []).join(", ") }),
            )}</div>`;
          }
          if (w.code === "multi_row_header") {
            return `<div class="notice-box warn">${esc(t("warnMultiRowHeader"))}</div>`;
          }
          if (w.code === "empty_sheet") {
            return `<div class="notice-box warn">${esc(t("warnEmptySheet"))}</div>`;
          }
          return "";
        })
        .join("");

      const colRows = sh.columns
        .map((col, cIdx) => {
          const cc = sc.columns[cIdx]!;
          const notes: string[] = [];
          if (col.leadingZeroDetected) notes.push(t("noteLeadingZero"));
          if (col.longNumberDetected) notes.push(t("noteLongNumber"));
          if (col.ambiguousDate) notes.push(`${t("noteAmbiguousDate")} (${col.ambiguousSamples.slice(0, 2).join(", ")})`);
          const typeOptions = COL_TYPES.map(
            (ct) => `<option value="${ct}"${cc.type === ct ? " selected" : ""}>${esc(t(`type_${ct}` as DictKey))}</option>`,
          ).join("");
          const dateFmtCell =
            cc.type === "date"
              ? `<select class="select" data-col-datefmt="${sIdx}:${cIdx}" aria-label="${esc(t("colDateFmt"))}">
                  ${DATE_FMTS.map(
                    (df) => `<option value="${df}"${(cc.dateFormat || "auto") === df ? " selected" : ""}>${esc(t(`dateFmt_${df}` as DictKey))}</option>`,
                  ).join("")}
                </select>`
              : `<span class="field-hint">—</span>`;
          return `<tr>
            <td><strong>${esc(col.originalName)}</strong></td>
            <td><select class="select" data-col-type="${sIdx}:${cIdx}" aria-label="${esc(t("colType"))}">${typeOptions}</select></td>
            <td>${dateFmtCell}</td>
            <td class="mono">${esc(col.sampleValues.slice(0, 3).join(" | "))}</td>
            <td>${notes.length ? `<span class="status-pill status-draft">${esc(notes.join(" · "))}</span>` : "—"}</td>
          </tr>`;
        })
        .join("");

      const previewHtml = sh.previewRows.length
        ? `<details style="margin-top:12px">
            <summary style="cursor:pointer;font-size:13px;color:var(--ink-secondary)">${esc(t("previewRowsHeading"))}</summary>
            <div class="table-scroll" style="margin-top:8px">
              <table class="data-table">
                <tbody>
                  ${sh.previewRows
                    .slice(0, 8)
                    .map(
                      (row, rIdx) =>
                        `<tr class="${rIdx === sc.headerRow ? "hl-row" : ""}"><td class="num mono">${rIdx + 1}</td>${row
                          .map((cell) => `<td>${esc(cell)}</td>`)
                          .join("")}</tr>`,
                    )
                    .join("")}
                </tbody>
              </table>
            </div>
          </details>`
        : "";

      return `<section class="sheet-block">
        <div class="sheet-head">
          <label class="check-label">
            <input type="checkbox" data-sheet-select="${sIdx}"${sc.selected ? " checked" : ""}>
            <span>${esc(sh.name)}</span>
            <span class="field-hint num-val">(${esc(t("sheetStats", { rows: sh.dataRows.toLocaleString("en-US"), cols: sh.columnCount }))})</span>
          </label>
          <div class="toolbar-group">
            <label for="hdr-${sIdx}" class="field-hint">${esc(t("headerRowLabel"))}</label>
            <input id="hdr-${sIdx}" type="number" min="1" max="${Math.max(1, sh.totalRows)}" value="${sc.headerRow + 1}" class="input" style="width:84px" data-sheet-header="${sIdx}">
          </div>
        </div>
        ${warns ? `<div class="form-stack" style="gap:8px;margin-bottom:12px">${warns}</div>` : ""}
        <div class="table-scroll">
          <table class="data-table">
            <thead>
              <tr>
                <th>${esc(t("colName"))}</th>
                <th>${esc(t("colType"))}</th>
                <th>${esc(t("colDateFmt"))}</th>
                <th>${esc(t("colSample"))}</th>
                <th>${esc(t("colNote"))}</th>
              </tr>
            </thead>
            <tbody>${colRows}</tbody>
          </table>
        </div>
        ${previewHtml}
      </section>`;
    })
    .join("");

  return `<div class="main-scroll">
    <div class="wide-col form-stack">
      <div class="analysis-head-top">
        <div>
          <h1 class="page-heading">${esc(t("previewTitle"))}</h1>
          <p class="page-lead">${esc(a.fileName)} · ${esc(formatBytes(a.fileBytes))} — ${esc(t("previewLead"))}</p>
        </div>
        <div class="analysis-actions">
          <button type="button" class="btn" id="btn-back-new">${esc(t("backUpload"))}</button>
          <button type="button" class="btn btn-primary" id="btn-start-analysis"${state.startBusy ? " disabled" : ""}>
            ${esc(state.startBusy ? t("starting") : t("startBtn"))}
          </button>
        </div>
      </div>

      ${state.formError ? `<div class="notice-box danger" role="alert">${esc(state.formError)}</div>` : ""}
      ${fileWarnings}
      ${csvControls}
      ${sheetsHtml}
    </div>
  </div>`;
}

function renderFindingsTab(): string {
  const a = state.detail!;
  const res = state.resolved;
  const running = a.status === "running" || a.status === "profiling";

  const banners: string[] = [];
  if (running) {
    banners.push(`<div class="notice-box info" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
      <span>${esc(t("runningBanner"))}</span>
      ${a.status === "running" ? `<button type="button" class="btn btn-sm btn-danger" id="btn-stop-run">${esc(t("stopRun"))}</button>` : ""}
    </div>`);
  } else if (a.status === "failed" || (a.lastError && !res)) {
    banners.push(`<div class="notice-box danger" style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
      <span>${esc(tErr(a.lastError || "generic", a.lastErrorDetail))}</span>
      <button type="button" class="btn btn-sm" id="btn-retry-run">${esc(t("retryRun"))}</button>
    </div>`);
  }

  if (!res) {
    return `<div class="main-scroll"><div class="reading-col form-stack">
      ${banners.join("")}
      ${
        !running && a.status !== "failed"
          ? `<div class="empty-state">
              <p>${esc(t("noFindingsYet"))}</p>
              <button type="button" class="btn btn-primary" id="btn-retry-run">${esc(t("retryRun"))}</button>
            </div>`
          : ""
      }
    </div></div>`;
  }

  if (res.unverifiedNumbers.length) {
    const nums = res.unverifiedNumbers.flatMap((u) => u.matches).slice(0, 8).join(", ");
    banners.push(`<div class="notice-box warn">${esc(t("unverifiedWarning", { nums }))}</div>`);
  }

  const summaryHtml = `<section class="section-block">
    <h2 class="section-label">${esc(t("summaryHeading"))}</h2>
    <ul class="summary-list">
      ${res.summary
        .map(
          (s) => `<li class="summary-item">
            <div class="summary-text">${renderSegments(s.segments)}</div>
            ${
              s.queryIds.length
                ? `<button type="button" class="btn btn-ghost btn-sm" data-evidence-q="${esc(s.queryIds[0]!)}">${esc(t("viewEvidence"))}</button>`
                : ""
            }
          </li>`,
        )
        .join("")}
    </ul>
  </section>`;

  const findingsHtml = `<section class="section-block">
    <h2 class="section-label">${esc(t("findingsHeading"))}</h2>
    ${res.findings
      .map((f) => {
        let chartHtml = "";
        if (f.chart && res.queries[f.chart.query]) {
          const rendered = renderChartSvg(f.chart, res.queries[f.chart.query]!, { width: 720 });
          const metaBits = [t("chartCatNote", { count: rendered.categoryCount })];
          if (rendered.nullCount > 0) metaBits.push(t("chartNullNote", { count: rendered.nullCount }));
          chartHtml = `<figure class="chart-frame">
            <div class="chart-frame-head">
              <span class="chart-frame-title">${esc(f.chart.title)}</span>
              <span class="chart-frame-meta">${esc(metaBits.join(" · "))}</span>
            </div>
            ${rendered.svg}
          </figure>`;
        }
        return `<article class="finding-row">
          <div class="finding-head">
            <h3 class="finding-title">${renderSegments(f.title.segments)}</h3>
            <span class="imp-badge imp-${esc(f.importance)}">${esc(t(`imp_${f.importance}` as DictKey))}</span>
          </div>
          <p class="finding-body">${renderSegments(f.body.segments)}</p>
          ${chartHtml}
          ${f.caveat ? `<p class="finding-caveat"><strong>${esc(t("caveatPrefix"))}</strong>${esc(f.caveat)}</p>` : ""}
          <div class="finding-foot">
            <div class="toolbar-group">
              ${f.queryIds
                .map(
                  (qid) =>
                    `<button type="button" class="btn btn-sm" data-evidence-q="${esc(qid)}">${esc(t("viewEvidence"))} (${esc(qid)})</button>`,
                )
                .join("")}
            </div>
          </div>
        </article>`;
      })
      .join("")}
  </section>`;

  const dataIssuesHtml = res.dataIssues.length
    ? `<section class="section-block">
        <h2 class="section-label">${esc(t("dataIssuesHeading"))}</h2>
        <ul class="summary-list">
          ${res.dataIssues.map((d) => `<li class="summary-item"><div class="summary-text">${renderSegments(d.segments)}</div></li>`).join("")}
        </ul>
      </section>`
    : "";

  const questionsHtml = res.questions.length
    ? `<section class="section-block">
        <h2 class="section-label">${esc(t("followUpSuggestions"))}</h2>
        <div class="questions-list">
          ${res.questions.map((q) => `<button type="button" class="question-chip" data-suggest-q="${esc(q)}">${esc(q)}</button>`).join("")}
        </div>
      </section>`
    : "";

  return `<div class="main-scroll">
    <div class="reading-col">
      ${banners.length ? `<div class="form-stack" style="gap:10px;margin-bottom:20px">${banners.join("")}</div>` : ""}
      ${summaryHtml}
      ${findingsHtml}
      ${dataIssuesHtml}
      ${questionsHtml}
    </div>
  </div>`;
}

function renderChartsTab(): string {
  const res = state.resolved;
  const a = state.detail!;
  const chartFindings = res ? res.findings.filter((f) => f.chart && res.queries[f.chart.query]) : [];
  if (!res || !chartFindings.length) {
    return `<div class="main-scroll"><div class="empty-state">${esc(t("noCharts"))}</div></div>`;
  }
  const verQuery = state.viewingVersion ? `?version=${state.viewingVersion}` : "";

  const items = chartFindings
    .map((f) => {
      const chart = f.chart!;
      const q = res.queries[chart.query]!;
      const rendered = renderChartSvg(chart, q, { width: 680 });
      const metaBits = [t("chartCatNote", { count: rendered.categoryCount })];
      if (rendered.nullCount > 0) metaBits.push(t("chartNullNote", { count: rendered.nullCount }));

      const tableRows = q.rows
        .slice(0, 100)
        .map(
          (row) =>
            `<tr>${row
              .map((cell) => `<td class="${typeof cell === "number" ? "num" : ""}">${esc(cell === null || cell === undefined ? "—" : String(cell))}</td>`)
              .join("")}</tr>`,
        )
        .join("");

      return `<section class="chart-gallery-item">
        <div class="chart-frame-head" style="margin-bottom:12px">
          <div>
            <h3 class="finding-title">${esc(chart.title)}</h3>
            <span class="chart-frame-meta">${esc(q.id)} — ${esc(q.purpose)} · ${esc(metaBits.join(" · "))}</span>
          </div>
          <div class="toolbar-group">
            <button type="button" class="btn btn-sm" data-evidence-q="${esc(q.id)}">${esc(t("viewEvidence"))}</button>
            <a class="btn btn-sm" href="./api/analyses/${esc(a.id)}/queries/${esc(q.id)}/csv${verQuery}" download style="text-decoration:none">${ICONS.download}<span>${esc(
        t("downloadCsv"),
      )}</span></a>
          </div>
        </div>
        <div class="chart-split">
          <div class="chart-frame" style="margin:0">${rendered.svg}</div>
          <div>
            <div class="section-label" style="margin-bottom:8px">${esc(t("chartDataHeading"))}</div>
            <div class="table-scroll" style="max-height:340px">
              <table class="data-table">
                <thead><tr>${q.columns.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead>
                <tbody>${tableRows}</tbody>
              </table>
            </div>
          </div>
        </div>
      </section>`;
    })
    .join("");

  return `<div class="main-scroll"><div class="wide-col">${items}</div></div>`;
}

function formatIssueText(iss: ProfileResult["issues"][number]): string {
  const key = `issue_${iss.code}` as DictKey;
  return t(key, {
    table: iss.tableOriginal || iss.table,
    col: iss.columnOriginal || iss.column || "",
    count: iss.count ?? 0,
    pct: iss.pct ?? 0,
  });
}

function renderQualityTab(): string {
  const prof = state.profile;
  if (!prof) {
    return `<div class="main-scroll"><div class="empty-state">${esc(t("starting"))}</div></div>`;
  }
  const totalCols = prof.tables.reduce((s, tb) => s + tb.columnCount, 0);
  const totalDupes = prof.tables.reduce((s, tb) => s + tb.duplicates.fullRowDuplicates, 0);
  const sheetIdx = Math.min(state.qualitySheetIdx, Math.max(0, prof.tables.length - 1));
  const tbl = prof.tables[sheetIdx];

  const kpis = `<div class="kpi-strip">
    <div class="kpi-cell"><div class="kpi-label">${esc(t("kpiTables"))}</div><div class="kpi-value">${prof.tableCount}</div></div>
    <div class="kpi-cell"><div class="kpi-label">${esc(t("kpiRows"))}</div><div class="kpi-value">${prof.totalRows.toLocaleString("en-US")}</div></div>
    <div class="kpi-cell"><div class="kpi-label">${esc(t("kpiCols"))}</div><div class="kpi-value">${totalCols}</div></div>
    <div class="kpi-cell"><div class="kpi-label">${esc(t("kpiDuplicates"))}</div><div class="kpi-value">${totalDupes.toLocaleString("en-US")}</div></div>
    <div class="kpi-cell"><div class="kpi-label">${esc(t("kpiIssues"))}</div><div class="kpi-value">${prof.issues.length}</div></div>
  </div>`;

  const issuesHtml = `<section class="section-block">
    <h2 class="section-label">${esc(t("priorityIssues"))}</h2>
    ${
      prof.issues.length
        ? `<ul class="summary-list">
            ${prof.issues
              .map(
                (iss) => `<li class="summary-item">
                  <div class="summary-text">${esc(formatIssueText(iss))}</div>
                  <span class="imp-badge imp-${esc(iss.severity)}">${esc(t(`imp_${iss.severity}` as DictKey))}</span>
                </li>`,
              )
              .join("")}
          </ul>`
        : `<div class="notice-box">${esc(t("noQualityIssues"))}</div>`
    }
  </section>`;

  const sheetPicker =
    prof.tables.length > 1
      ? `<div class="toolbar" style="margin-bottom:12px">
          <div class="toolbar-group">
            <label for="sel-q-sheet" class="field-hint">${esc(t("sheetLabel"))}</label>
            <select id="sel-q-sheet" class="select" style="width:auto">
              ${prof.tables.map((tb, i) => `<option value="${i}"${i === sheetIdx ? " selected" : ""}>${esc(tb.originalName)} (${esc(tb.internalName)})</option>`).join("")}
            </select>
          </div>
        </div>`
      : "";

  const colsHtml = tbl
    ? `<section class="section-block">
        <div class="toolbar">
          <h2 class="section-label" style="margin:0">${esc(t("columnsProfile"))} — ${esc(tbl.originalName)}</h2>
        </div>
        ${sheetPicker}
        <div class="notice-box" style="margin-bottom:12px">${esc(t("outlierNote"))}</div>
        <div class="table-scroll">
          <table class="data-table">
            <thead>
              <tr>
                <th>${esc(t("colName"))}</th>
                <th>${esc(t("colInternal"))}</th>
                <th>${esc(t("colType"))}</th>
                <th class="num">${esc(t("colMissing"))}</th>
                <th class="num">${esc(t("colUnique"))}</th>
                <th class="num">${esc(t("colCoercion"))}</th>
                <th>${esc(t("colSummary"))}</th>
              </tr>
            </thead>
            <tbody>
              ${tbl.columns
                .map((c) => {
                  const summaryParts: string[] = [];
                  if (c.allNull) summaryParts.push(state.lang === "zh" ? "全空列" : "All null");
                  else if (c.isConstant) summaryParts.push(state.lang === "zh" ? "常量列" : "Constant");
                  if (c.stats) {
                    const fmt = (n: number) => Number(n.toFixed(2)).toLocaleString("en-US");
                    summaryParts.push(t("statsDetail", { min: fmt(c.stats.min), med: fmt(c.stats.median), mean: fmt(c.stats.mean), max: fmt(c.stats.max) }));
                  } else if (c.dateRange) {
                    summaryParts.push(`${c.dateRange.min} → ${c.dateRange.max}`);
                  } else if (c.topValues?.length) {
                    summaryParts.push(`${t("topValuesLabel")} ${c.topValues.slice(0, 3).map((v) => `${v.value} (${v.count})`).join(", ")}`);
                  }
                  if (c.outliers && c.outliers.combinedCount > 0) {
                    summaryParts.push(t("outlierBadge", { count: c.outliers.combinedCount }));
                  }
                  const nullCls = c.nullStatus === "FAIL" ? "status-failed" : c.nullStatus === "WARN" ? "status-draft" : "status-done";
                  return `<tr>
                    <td><strong>${esc(c.originalName)}</strong></td>
                    <td class="mono">${esc(c.internalName)}</td>
                    <td>${esc(t(`type_${c.type}` as DictKey))}</td>
                    <td class="num"><span class="status-pill ${nullCls}"><span class="status-dot"></span>${c.nullCount.toLocaleString("en-US")} (${c.nullPct}%)</span></td>
                    <td class="num">${c.uniqueCount.toLocaleString("en-US")}</td>
                    <td class="num">${c.coercionFailures > 0 ? `<span class="status-pill status-failed"><span class="status-dot"></span>${c.coercionFailures}</span>` : "0"}</td>
                    <td style="white-space:normal;max-width:380px">${esc(summaryParts.join(" · ") || "—")}</td>
                  </tr>`;
                })
                .join("")}
            </tbody>
          </table>
        </div>
      </section>`
    : "";

  const corrHtml =
    tbl && tbl.correlations.columns.length >= 2
      ? `<section class="section-block">
          <h2 class="section-label">${esc(t("correlationHeading"))}</h2>
          <div class="notice-box" style="margin-bottom:12px">${esc(t("correlationNote"))}</div>
          <div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  <th></th>
                  ${tbl.correlations.columns.map((c) => `<th class="num">${esc(c.originalName)}</th>`).join("")}
                </tr>
              </thead>
              <tbody>
                ${tbl.correlations.columns
                  .map(
                    (rowC, i) =>
                      `<tr><td><strong>${esc(rowC.originalName)}</strong></td>${tbl.correlations.matrix[i]!
                        .map((v) => `<td class="num">${v === null ? "—" : v.toFixed(3)}</td>`)
                        .join("")}</tr>`,
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
        </section>`
      : `<section class="section-block">
          <h2 class="section-label">${esc(t("correlationHeading"))}</h2>
          <div class="notice-box">${esc(t("noCorrelations"))}</div>
        </section>`;

  return `<div class="main-scroll"><div class="wide-col">${kpis}${issuesHtml}${colsHtml}${corrHtml}</div></div>`;
}

function renderDataTab(): string {
  const schema = state.schema;
  if (!schema || !schema.tables.length) {
    return `<div class="main-scroll"><div class="empty-state">${esc(t("noDataRows"))}</div></div>`;
  }
  const activeTbl = schema.tables.find((tb) => tb.internalName === state.dataTable) || schema.tables[0]!;
  const d = state.dataResult;
  const totalPages = d ? Math.max(1, Math.ceil(d.totalRows / d.pageSize)) : 1;

  const toolbar = `<div class="toolbar">
    <div class="toolbar-group">
      ${
        schema.tables.length > 1
          ? `<select id="sel-data-table" class="select" style="width:auto" aria-label="${esc(t("sheetLabel"))}">
              ${schema.tables
                .map(
                  (tb) =>
                    `<option value="${esc(tb.internalName)}"${tb.internalName === activeTbl.internalName ? " selected" : ""}>${esc(
                      tb.originalName,
                    )} (${tb.rowCount.toLocaleString("en-US")})</option>`,
                )
                .join("")}
            </select>`
          : `<strong>${esc(activeTbl.originalName)}</strong>`
      }
      <select id="sel-data-filter-col" class="select" style="width:auto" aria-label="${esc(t("colName"))}">
        <option value="">${esc(t("allColumns"))}</option>
        ${activeTbl.columns
          .map(
            (c) =>
              `<option value="${esc(c.internalName)}"${state.dataFilterCol === c.internalName ? " selected" : ""}>${esc(
                c.originalName,
              )}</option>`,
          )
          .join("")}
      </select>
      <input id="inp-data-search" type="search" class="input" style="width:200px" value="${esc(state.dataSearch)}" placeholder="${esc(t("searchPlaceholder"))}">
      <button type="button" class="btn btn-sm" id="btn-data-search">${esc(t("searchBtn"))}</button>
      ${state.dataSearch || state.dataSortCol ? `<button type="button" class="btn btn-ghost btn-sm" id="btn-data-clear">${esc(t("clearBtn"))}</button>` : ""}
    </div>
  </div>`;

  let tableHtml = `<div class="empty-state">${esc(state.dataLoading ? t("loadingData") : t("noDataRows"))}</div>`;
  if (d && d.columns.length) {
    const headerCells = d.columns
      .map((c) => {
        const isSort = state.dataSortCol === c.internalName;
        const arrow = isSort ? (state.dataSortDir === "asc" ? " ▲" : " ▼") : "";
        const isNum = ["integer", "number", "currency", "percent"].includes(c.type);
        return `<th class="${isNum ? "num" : ""}"><button type="button" class="sort-btn" data-sort-col="${esc(c.internalName)}">${esc(
          c.originalName,
        )}${arrow}</button></th>`;
      })
      .join("");
    const bodyRows = d.rows.length
      ? d.rows
          .map(
            (r) =>
              `<tr>${r
                .map((cell, ci) => {
                  const colType = d.columns[ci]?.type || "text";
                  const isNum = ["integer", "number", "currency", "percent"].includes(colType) || typeof cell === "number";
                  return `<td class="${isNum ? "num" : ""}">${esc(cell === null || cell === undefined ? "—" : String(cell))}</td>`;
                })
                .join("")}</tr>`,
          )
          .join("")
      : `<tr><td colspan="${d.columns.length}" style="text-align:center;color:var(--ink-muted)">${esc(t("noDataRows"))}</td></tr>`;

    tableHtml = `<div class="table-scroll">
      <table class="data-table">
        <thead><tr>${headerCells}</tr></thead>
        <tbody>${bodyRows}</tbody>
      </table>
    </div>
    <div class="pagination">
      <span class="num-val">${esc(t("pageSummary", { page: d.page, pages: totalPages, total: d.totalRows.toLocaleString("en-US") }))}</span>
      <div class="toolbar-group">
        <button type="button" class="btn btn-sm" id="btn-page-prev"${d.page <= 1 ? " disabled" : ""}>${esc(t("prevPage"))}</button>
        <button type="button" class="btn btn-sm" id="btn-page-next"${d.page >= totalPages ? " disabled" : ""}>${esc(t("nextPage"))}</button>
      </div>
    </div>`;
  }

  return `<div class="main-scroll"><div class="wide-col">${toolbar}${tableHtml}</div></div>`;
}

function renderChatRail(): string {
  const a = state.detail;
  if (!a || a.status === "draft") return "";
  const isRunning = a.status === "running" || a.status === "profiling";
  const switchWarn = willSwitchRuntime(state.composerModel);

  const msgsHtml = state.messages.length
    ? state.messages
        .map((m) => {
          const roleLabel = m.role === "user" ? t("userRole") : t("agentRole");
          const badges: string[] = [];
          if (m.model) badges.push(t("modelUsed", { model: m.model }));
          if (m.versionNum) badges.push(`v${m.versionNum}`);

          let bodyHtml = "";
          if (m.role === "user") {
            const txt = m.kind === "retry" ? t("retryKind") : m.kind === "repair" ? t("repairKind") : m.text;
            bodyHtml = `<div>${esc(txt)}</div>`;
          } else {
            const steps = m.parts.filter((p) => p.k === "step");
            const stepsHtml = steps.length
              ? `<ul class="msg-steps">${steps.slice(-10).map((s) => `<li>${esc(s.v)}</li>`).join("")}</ul>`
              : "";
            const textHtml = m.text ? renderSafeMarkdown(m.text) : "";
            const errHtml =
              m.status === "failed"
                ? `<div class="notice-box danger" style="margin-top:6px;padding:6px 8px;font-size:12px">${esc(
                    tErr(m.error || "generic", m.detail),
                  )}</div>`
                : "";
            const statusHtml = m.status === "running" ? `<div class="field-hint">${esc(t("runningBanner"))}</div>` : "";
            bodyHtml = `${textHtml}${stepsHtml}${statusHtml}${errHtml}`;
          }

          return `<div class="msg msg-${esc(m.role)}">
            <div class="msg-meta">
              <strong>${esc(roleLabel)}</strong>
              <span>${esc(badges.join(" · "))}</span>
            </div>
            <div class="msg-bubble">${bodyHtml}</div>
          </div>`;
        })
        .join("")
    : `<div class="empty-state" style="padding:24px 8px">${esc(t("chatEmpty"))}</div>`;

  return `<aside class="chat-rail${state.mobileChatOpen ? " open" : ""}" aria-label="${esc(t("chatTitle"))}">
    <div class="chat-head">
      <span class="chat-head-title">${esc(t("chatTitle"))}</span>
      <div class="toolbar-group">
        ${isRunning && a.status === "running" ? `<button type="button" class="btn btn-sm btn-danger" id="btn-stop-chat">${esc(t("stopRun"))}</button>` : ""}
        <button type="button" class="btn btn-ghost btn-sm mobile-only" id="btn-close-chat" aria-label="${esc(t("close"))}">${ICONS.close}</button>
      </div>
    </div>
    <div class="chat-messages" id="chat-messages">${msgsHtml}</div>
    <div class="chat-composer">
      ${state.composerError ? `<div class="notice-box danger" style="padding:6px 8px;font-size:12px">${esc(state.composerError)}</div>` : ""}
      ${switchWarn ? `<div class="notice-box warn" style="padding:6px 8px;font-size:12px">${esc(t("runtimeSwitchNotice"))}</div>` : ""}
      <textarea id="chat-input" class="textarea" rows="3" placeholder="${esc(t("composerPlaceholder"))}" aria-label="${esc(t("chatTitle"))}"${
    isRunning ? " disabled" : ""
  }>${esc(state.composerText)}</textarea>
      <div class="composer-controls">
        <select id="sel-chat-model" class="select" style="flex:1;min-width:0;min-height:32px;padding:4px 8px;font-size:12px" aria-label="${esc(t("modelLabel"))}">
          ${renderModelOptionsHtml(state.composerModel)}
        </select>
        <button type="button" class="btn btn-primary btn-sm" id="btn-send-chat"${isRunning || state.composerBusy ? " disabled" : ""}>${esc(
    t("sendBtn"),
  )}</button>
      </div>
      <div class="composer-hint">${esc(t("composerHint"))}</div>
    </div>
  </aside>`;
}

function renderEvidenceDrawer(): string {
  const ev = state.evidence;
  const res = state.resolved;
  const a = state.detail;
  if (!ev || !res || !a) return "";
  const q = res.queries[ev.queryId];
  if (!q) return "";
  const verQuery = state.viewingVersion ? `?version=${state.viewingVersion}` : "";
  const hlColIdx = ev.highlightCol ? q.columns.indexOf(ev.highlightCol) : -1;

  const rowsHtml = q.rows
    .map((row, rIdx) => {
      const isRow = ev.highlightRow === rIdx;
      return `<tr class="${isRow ? "hl-row" : ""}">${row
        .map((cell, cIdx) => {
          const isCell = isRow && hlColIdx === cIdx;
          const isNum = typeof cell === "number";
          return `<td class="${isNum ? "num" : ""}${isCell ? " hl-cell" : ""}">${esc(
            cell === null || cell === undefined ? "—" : String(cell),
          )}</td>`;
        })
        .join("")}</tr>`;
    })
    .join("");

  return `<div class="drawer-backdrop" id="evidence-backdrop" role="dialog" aria-modal="true" aria-labelledby="evidence-heading">
    <div class="drawer-panel">
      <div class="drawer-head">
        <div>
          <h2 id="evidence-heading" class="finding-title" style="margin:0">${esc(t("evidenceTitle"))} · ${esc(q.id)}</h2>
          <div class="field-hint num-val">${esc(t("evidenceMeta", { rows: q.rowCount, ms: q.durationMs }))}</div>
        </div>
        <div class="toolbar-group">
          <a class="btn btn-sm" href="./api/analyses/${esc(a.id)}/queries/${esc(q.id)}/csv${verQuery}" download style="text-decoration:none">${ICONS.download}<span>${esc(
    t("downloadCsv"),
  )}</span></a>
          <button type="button" class="btn btn-ghost btn-sm" id="btn-close-evidence" aria-label="${esc(t("close"))}">${ICONS.close}</button>
        </div>
      </div>
      <div class="drawer-body">
        <div>
          <div class="section-label">${esc(t("evidencePurpose"))}</div>
          <div>${esc(q.purpose)}</div>
        </div>
        ${q.truncated ? `<div class="notice-box warn">${esc(t("evidenceTruncated"))}</div>` : ""}
        <div>
          <div class="section-label">${esc(t("evidenceSql"))}</div>
          <pre class="sql-pre"><code>${esc(q.sql)}</code></pre>
        </div>
        <div class="table-scroll">
          <table class="data-table">
            <thead><tr>${q.columns.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
      </div>
    </div>
  </div>`;
}

function renderViewPane(): string {
  const a = state.detail;
  if (!a) return renderUploadView();
  if (a.status === "draft") return renderDraftPreview();

  const res = state.resolved;
  const verQuery = state.viewingVersion ? `?version=${state.viewingVersion}` : "";
  const isViewingOld = Boolean(state.viewingVersion && a.currentVersion > 0 && state.viewingVersion !== a.currentVersion);
  const chartCount = res ? res.findings.filter((f) => f.chart && res.queries[f.chart.query]).length : 0;
  const issueCount = state.profile?.issues.length ?? 0;

  const versionSelect =
    state.versions.length > 0
      ? `<select id="sel-version" class="select" style="width:auto;min-height:32px;padding:2px 8px;font-size:12px" aria-label="${esc(t("versionLabel"))}">
          ${state.versions
            .map((v) => {
              const selected = (state.viewingVersion ?? a.currentVersion) === v.version;
              return `<option value="${v.version}"${selected ? " selected" : ""}>v${v.version}${v.version === a.currentVersion ? " ★" : ""}</option>`;
            })
            .join("")}
        </select>`
      : "";

  const header = `<div class="analysis-header">
    <div class="analysis-head-top">
      <div class="analysis-title-block">
        <h1 class="analysis-title">${esc(res ? res.title.rendered : a.title)}</h1>
        <div class="analysis-meta">
          ${statusBadgeHtml(a.status)}
          <span>${esc(a.fileName)}</span>
          ${res?.model ? `<span>${esc(t("modelUsed", { model: res.model }))}</span>` : ""}
        </div>
      </div>
      <div class="analysis-actions">
        ${versionSelect}
        ${
          res
            ? `<a class="btn btn-sm" href="./api/analyses/${esc(a.id)}/export/markdown${verQuery}" download style="text-decoration:none">${ICONS.download}<span>${esc(
                t("exportMd"),
              )}</span></a>
               <a class="btn btn-sm" href="./api/analyses/${esc(a.id)}/export/html${verQuery}" download style="text-decoration:none">${ICONS.download}<span>${esc(
                t("exportHtml"),
              )}</span></a>`
            : ""
        }
      </div>
    </div>
    <nav class="tabs" role="tablist">
      <button type="button" class="tab-btn" role="tab" data-tab="findings" aria-selected="${state.activeTab === "findings"}">${esc(t("tabFindings"))}</button>
      <button type="button" class="tab-btn" role="tab" data-tab="charts" aria-selected="${state.activeTab === "charts"}">${esc(t("tabCharts"))}${
    chartCount ? `<span class="tab-count">${chartCount}</span>` : ""
  }</button>
      <button type="button" class="tab-btn" role="tab" data-tab="quality" aria-selected="${state.activeTab === "quality"}">${esc(t("tabQuality"))}${
    issueCount ? `<span class="tab-count">${issueCount}</span>` : ""
  }</button>
      <button type="button" class="tab-btn" role="tab" data-tab="data" aria-selected="${state.activeTab === "data"}">${esc(t("tabData"))}</button>
    </nav>
  </div>`;

  const oldBar = isViewingOld
    ? `<div class="version-bar">
        <span>${esc(t("viewingOldVersion", { v: state.viewingVersion!, cur: a.currentVersion }))}</span>
        <button type="button" class="btn btn-sm btn-primary" id="btn-restore-version"${state.restoringVersion ? " disabled" : ""}>${esc(
        state.restoringVersion ? t("restoring") : t("restoreVersion"),
      )}</button>
      </div>`
    : "";

  const tabBody =
    state.activeTab === "findings"
      ? renderFindingsTab()
      : state.activeTab === "charts"
        ? renderChartsTab()
        : state.activeTab === "quality"
          ? renderQualityTab()
          : renderDataTab();

  return `${header}${oldBar}${tabBody}`;
}

function render() {
  const root = document.getElementById("app");
  if (!root) return;

  // Preserve chat textarea focus & scroll position if user is typing
  const activeEl = document.activeElement as HTMLElement | null;
  const activeId = activeEl?.id || "";
  const selStart = activeEl && "selectionStart" in activeEl ? (activeEl as HTMLTextAreaElement).selectionStart : null;

  const mobileScrim = state.mobileListOpen || state.mobileChatOpen ? '<div class="mobile-scrim" id="mobile-scrim"></div>' : "";

  root.innerHTML = `
    ${renderTopbar()}
    <div class="workspace">
      ${mobileScrim}
      ${renderSidebar()}
      <main class="main-pane">
        ${renderEnvBanner()}
        ${state.mode === "new" ? renderUploadView() : renderViewPane()}
      </main>
      ${state.mode === "view" ? renderChatRail() : ""}
    </div>
    ${renderEvidenceDrawer()}
  `;

  bindEvents();

  if (activeId && (activeId === "chat-input" || activeId === "inp-data-search" || activeId === "inp-question" || activeId === "inp-grain")) {
    const el = document.getElementById(activeId) as HTMLTextAreaElement | HTMLInputElement | null;
    if (el) {
      el.focus();
      if (selStart !== null && "setSelectionRange" in el) {
        try {
          el.setSelectionRange(selStart, selStart);
        } catch {
          // ignore
        }
      }
    }
  }
  if (state.evidence) {
    document.getElementById("btn-close-evidence")?.focus();
  }
}

function closeEvidence() {
  const ret = state.evidence?.returnFocus;
  state.evidence = null;
  render();
  ret?.focus();
}

function bindEvents() {
  // Topbar controls
  document.getElementById("btn-brand")?.addEventListener("click", () => {
    state.mode = "new";
    state.selectedId = null;
    state.formError = null;
    location.hash = "";
    render();
  });
  document.getElementById("btn-new-analysis")?.addEventListener("click", () => {
    state.mode = "new";
    state.selectedId = null;
    state.formError = null;
    state.mobileListOpen = false;
    state.mobileChatOpen = false;
    location.hash = "";
    render();
  });
  document.getElementById("btn-lang")?.addEventListener("click", () => {
    applyLang(state.lang === "zh" ? "en" : "zh");
    render();
  });
  document.getElementById("btn-theme")?.addEventListener("click", () => {
    const next: ThemeMode = state.theme === "system" ? "light" : state.theme === "light" ? "dark" : "system";
    applyTheme(next);
    render();
  });
  document.getElementById("btn-mobile-list")?.addEventListener("click", () => {
    state.mobileListOpen = !state.mobileListOpen;
    state.mobileChatOpen = false;
    render();
  });
  document.getElementById("btn-close-list")?.addEventListener("click", () => {
    state.mobileListOpen = false;
    render();
  });
  document.getElementById("btn-mobile-chat")?.addEventListener("click", () => {
    state.mobileChatOpen = !state.mobileChatOpen;
    state.mobileListOpen = false;
    render();
  });
  document.getElementById("btn-close-chat")?.addEventListener("click", () => {
    state.mobileChatOpen = false;
    render();
  });
  document.getElementById("mobile-scrim")?.addEventListener("click", () => {
    state.mobileListOpen = false;
    state.mobileChatOpen = false;
    render();
  });
  document.getElementById("btn-retry-env")?.addEventListener("click", async () => {
    await apiJson("./api/env", { method: "POST" }).catch(() => {});
  });

  // Sidebar items & in-page delete confirmation
  document.querySelectorAll<HTMLElement>("[data-select-id]").forEach((el) => {
    const id = el.dataset.selectId!;
    const open = (ev: Event) => {
      if ((ev.target as HTMLElement).closest("[data-ask-del],[data-stop-prop]")) return;
      void selectAnalysis(id);
    };
    el.addEventListener("click", open);
    el.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        open(ev);
      }
    });
  });

  document.querySelectorAll<HTMLElement>("[data-ask-del]").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      state.confirmDeleteId = btn.dataset.askDel!;
      render();
    });
  });
  document.querySelectorAll<HTMLElement>("[data-cancel-del]").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      state.confirmDeleteId = null;
      render();
    });
  });
  document.querySelectorAll<HTMLElement>("[data-confirm-del]").forEach((btn) => {
    btn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      const id = btn.dataset.confirmDel!;
      state.confirmDeleteId = null;
      await apiJson(`./api/analyses/${id}`, { method: "DELETE" }).catch(() => {});
      state.analyses = state.analyses.filter((a) => a.id !== id);
      if (state.selectedId === id) {
        state.selectedId = null;
        state.detail = null;
        state.mode = "new";
        location.hash = "";
      }
      render();
    });
  });

  // Upload step
  const dz = document.getElementById("dropzone");
  const fileInp = document.getElementById("file-input") as HTMLInputElement | null;
  if (dz && fileInp) {
    dz.addEventListener("click", () => fileInp.click());
    dz.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        fileInp.click();
      }
    });
    dz.addEventListener("dragover", (e) => {
      e.preventDefault();
      dz.classList.add("dragover");
    });
    dz.addEventListener("dragleave", () => dz.classList.remove("dragover"));
    dz.addEventListener("drop", (e) => {
      e.preventDefault();
      dz.classList.remove("dragover");
      const f = e.dataTransfer?.files?.[0];
      if (f) {
        state.uploadFile = f;
        state.formError = null;
        render();
      }
    });
    fileInp.addEventListener("change", () => {
      const f = fileInp.files?.[0];
      if (f) {
        state.uploadFile = f;
        state.formError = null;
        render();
      }
    });
  }

  document.getElementById("inp-question")?.addEventListener("input", (e) => {
    state.uploadQuestion = (e.target as HTMLTextAreaElement).value;
  });
  document.getElementById("inp-grain")?.addEventListener("input", (e) => {
    state.uploadGrain = (e.target as HTMLInputElement).value;
  });
  document.getElementById("sel-report-lang")?.addEventListener("change", (e) => {
    state.uploadReportLang = (e.target as HTMLSelectElement).value as ReportLang;
  });
  document.getElementById("sel-upload-model")?.addEventListener("change", (e) => {
    state.uploadModel = (e.target as HTMLSelectElement).value;
  });

  document.getElementById("btn-upload-inspect")?.addEventListener("click", async () => {
    if (!state.uploadFile || state.uploadBusy) return;
    state.uploadBusy = true;
    state.formError = null;
    render();
    try {
      const fd = new FormData();
      fd.append("file", state.uploadFile);
      fd.append("question", state.uploadQuestion);
      fd.append("rowGrain", state.uploadGrain);
      fd.append("lang", state.uploadReportLang);
      if (state.uploadModel) fd.append("model", state.uploadModel);
      const res = await apiJson<{ analysis: AnalysisRecord; inspect: InspectResult }>("./api/analyses/upload", {
        method: "POST",
        body: fd,
      });
      state.uploadFile = null;
      state.analyses.unshift(res.analysis);
      state.selectedId = res.analysis.id;
      state.detail = res.analysis;
      state.inspect = res.inspect;
      state.draftConfig = buildConfigFromInspect(res.inspect);
      state.mode = "view";
      location.hash = res.analysis.id;
    } catch (e) {
      const err = e as { code?: string; detail?: string };
      state.formError = tErr(err.code || "generic", err.detail);
    } finally {
      state.uploadBusy = false;
      render();
    }
  });

  // Preview confirmation step
  document.getElementById("btn-back-new")?.addEventListener("click", () => {
    state.mode = "new";
    state.selectedId = null;
    state.detail = null;
    state.formError = null;
    render();
  });

  const reinspectWith = async (opts: { encoding?: string | null; delimiter?: string | null; headerRow?: number | null }) => {
    if (!state.selectedId) return;
    try {
      const res = await apiJson<{ inspect: InspectResult }>(`./api/analyses/${state.selectedId}/inspect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(opts),
      });
      state.inspect = res.inspect;
      state.draftConfig = buildConfigFromInspect(res.inspect);
      state.formError = null;
    } catch (e) {
      const err = e as { code?: string; detail?: string };
      state.formError = tErr(err.code || "generic", err.detail);
    }
    render();
  };

  document.getElementById("sel-enc")?.addEventListener("change", (e) => {
    void reinspectWith({ encoding: (e.target as HTMLSelectElement).value, delimiter: state.inspect?.delimiter });
  });
  document.getElementById("sel-delim")?.addEventListener("change", (e) => {
    void reinspectWith({ encoding: state.inspect?.encoding, delimiter: (e.target as HTMLSelectElement).value });
  });

  document.querySelectorAll<HTMLInputElement>("[data-sheet-select]").forEach((cb) => {
    cb.addEventListener("change", () => {
      const i = Number(cb.dataset.sheetSelect);
      if (state.draftConfig?.sheets[i]) state.draftConfig.sheets[i]!.selected = cb.checked;
    });
  });

  document.querySelectorAll<HTMLInputElement>("[data-sheet-header]").forEach((inp) => {
    inp.addEventListener("change", () => {
      const i = Number(inp.dataset.sheetHeader);
      const hr = Math.max(0, Number(inp.value) - 1);
      if (state.draftConfig?.sheets[i]) {
        state.draftConfig.sheets[i]!.headerRow = hr;
        if (state.inspect?.sheets.length === 1) {
          void reinspectWith({ encoding: state.inspect.encoding, delimiter: state.inspect.delimiter, headerRow: hr });
        }
      }
    });
  });

  document.querySelectorAll<HTMLSelectElement>("[data-col-type]").forEach((sel) => {
    sel.addEventListener("change", () => {
      const [si, ci] = sel.dataset.colType!.split(":").map(Number);
      const col = state.draftConfig?.sheets[si!]?.columns[ci!];
      if (col) {
        col.type = sel.value as ColumnType;
        render();
      }
    });
  });

  document.querySelectorAll<HTMLSelectElement>("[data-col-datefmt]").forEach((sel) => {
    sel.addEventListener("change", () => {
      const [si, ci] = sel.dataset.colDatefmt!.split(":").map(Number);
      const col = state.draftConfig?.sheets[si!]?.columns[ci!];
      if (col) col.dateFormat = sel.value as DateFormat;
    });
  });

  document.getElementById("btn-start-analysis")?.addEventListener("click", async () => {
    if (!state.selectedId || !state.draftConfig || state.startBusy) return;
    state.startBusy = true;
    state.formError = null;
    render();
    try {
      await apiJson(`./api/analyses/${state.selectedId}/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ config: state.draftConfig }),
      });
      state.activeTab = "findings";
      await refreshSelected();
    } catch (e) {
      const err = e as { code?: string; detail?: string };
      state.formError = tErr(err.code || "generic", err.detail);
    } finally {
      state.startBusy = false;
      render();
    }
  });

  // Tabs
  document.querySelectorAll<HTMLButtonElement>("[data-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.activeTab = btn.dataset.tab as ActiveTab;
      if (state.activeTab === "data" && !state.dataResult && state.dataTable) {
        void loadDataPage();
      }
      render();
    });
  });

  // Version switcher & restore
  document.getElementById("sel-version")?.addEventListener("change", (e) => {
    const v = Number((e.target as HTMLSelectElement).value);
    if (state.selectedId && Number.isFinite(v)) {
      const target = v === state.detail?.currentVersion ? undefined : v;
      void selectAnalysis(state.selectedId, target);
    }
  });
  document.getElementById("btn-restore-version")?.addEventListener("click", async () => {
    if (!state.selectedId || !state.viewingVersion || state.restoringVersion) return;
    state.restoringVersion = true;
    render();
    try {
      await apiJson(`./api/analyses/${state.selectedId}/versions/${state.viewingVersion}/restore`, { method: "POST" });
      state.viewingVersion = null;
      await refreshSelected();
    } finally {
      state.restoringVersion = false;
      render();
    }
  });

  // Stop & Retry
  const stopHandler = async () => {
    if (!state.selectedId) return;
    await apiJson(`./api/analyses/${state.selectedId}/stop`, { method: "POST" }).catch(() => {});
    await refreshSelected();
  };
  document.getElementById("btn-stop-run")?.addEventListener("click", stopHandler);
  document.getElementById("btn-stop-chat")?.addEventListener("click", stopHandler);
  document.getElementById("btn-retry-run")?.addEventListener("click", async () => {
    if (!state.selectedId) return;
    await apiJson(`./api/analyses/${state.selectedId}/retry`, { method: "POST" }).catch((e) => {
      state.composerError = tErr((e as { code?: string }).code || "generic", (e as { detail?: string }).detail);
    });
    await refreshSelected();
  });

  // Evidence drawer triggers
  document.querySelectorAll<HTMLElement>("[data-evidence-q]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.evidence = {
        queryId: btn.dataset.evidenceQ!,
        highlightRow: btn.dataset.evidenceRow !== undefined ? Number(btn.dataset.evidenceRow) : undefined,
        highlightCol: btn.dataset.evidenceCol || undefined,
        returnFocus: btn,
      };
      render();
    });
  });
  document.getElementById("btn-close-evidence")?.addEventListener("click", closeEvidence);
  document.getElementById("evidence-backdrop")?.addEventListener("click", (e) => {
    if (e.target === e.currentTarget) closeEvidence();
  });

  // Suggested follow-up questions
  document.querySelectorAll<HTMLElement>("[data-suggest-q]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.composerText = btn.dataset.suggestQ || "";
      state.mobileChatOpen = true;
      render();
      document.getElementById("chat-input")?.focus();
    });
  });

  // Quality tab sheet selector
  document.getElementById("sel-q-sheet")?.addEventListener("change", (e) => {
    state.qualitySheetIdx = Number((e.target as HTMLSelectElement).value);
    render();
  });

  // Data tab controls
  document.getElementById("sel-data-table")?.addEventListener("change", (e) => {
    state.dataTable = (e.target as HTMLSelectElement).value;
    state.dataPage = 1;
    state.dataSortCol = "";
    state.dataFilterCol = "";
    state.dataSearch = "";
    void loadDataPage();
  });
  document.getElementById("sel-data-filter-col")?.addEventListener("change", (e) => {
    state.dataFilterCol = (e.target as HTMLSelectElement).value;
  });
  document.getElementById("inp-data-search")?.addEventListener("input", (e) => {
    state.dataSearch = (e.target as HTMLInputElement).value;
  });
  document.getElementById("inp-data-search")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      state.dataPage = 1;
      void loadDataPage();
    }
  });
  document.getElementById("btn-data-search")?.addEventListener("click", () => {
    state.dataPage = 1;
    void loadDataPage();
  });
  document.getElementById("btn-data-clear")?.addEventListener("click", () => {
    state.dataSearch = "";
    state.dataFilterCol = "";
    state.dataSortCol = "";
    state.dataPage = 1;
    void loadDataPage();
  });
  document.querySelectorAll<HTMLElement>("[data-sort-col]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const col = btn.dataset.sortCol!;
      if (state.dataSortCol === col) {
        state.dataSortDir = state.dataSortDir === "asc" ? "desc" : "asc";
      } else {
        state.dataSortCol = col;
        state.dataSortDir = "asc";
      }
      state.dataPage = 1;
      void loadDataPage();
    });
  });
  document.getElementById("btn-page-prev")?.addEventListener("click", () => {
    if (state.dataPage > 1) {
      state.dataPage--;
      void loadDataPage();
    }
  });
  document.getElementById("btn-page-next")?.addEventListener("click", () => {
    state.dataPage++;
    void loadDataPage();
  });

  // Follow-up composer (Enter sends, Shift+Enter newline, ignore IME isComposing!)
  const sendChat = async () => {
    if (!state.selectedId || state.composerBusy) return;
    const text = state.composerText.trim();
    if (!text) return;
    state.composerBusy = true;
    state.composerError = null;
    render();
    try {
      await apiJson(`./api/analyses/${state.selectedId}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text, model: state.composerModel || null }),
      });
      state.composerText = "";
      state.viewingVersion = null;
      await refreshSelected();
    } catch (e) {
      const err = e as { code?: string; detail?: string };
      state.composerError = tErr(err.code || "generic", err.detail);
    } finally {
      state.composerBusy = false;
      render();
    }
  };

  const chatInput = document.getElementById("chat-input") as HTMLTextAreaElement | null;
  chatInput?.addEventListener("input", () => {
    state.composerText = chatInput.value;
  });
  chatInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      void sendChat();
    }
  });
  document.getElementById("sel-chat-model")?.addEventListener("change", (e) => {
    state.composerModel = (e.target as HTMLSelectElement).value;
    render();
  });
  document.getElementById("btn-send-chat")?.addEventListener("click", () => void sendChat());
}

// Global Esc handler for drawers and interactive SVG chart hover/focus tooltips
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (state.evidence) {
      closeEvidence();
    } else if (state.mobileListOpen || state.mobileChatOpen) {
      state.mobileListOpen = false;
      state.mobileChatOpen = false;
      render();
    }
  }
});

const tooltipEl = document.getElementById("chart-tooltip");
function showTooltip(target: HTMLElement, x: number, y: number) {
  if (!tooltipEl) return;
  const lbl = target.dataset.tipLabel || "";
  const ser = target.dataset.tipSeries || "";
  const val = target.dataset.tipValue || "";
  tooltipEl.textContent = ser ? `${lbl} · ${ser}: ${val}` : `${lbl}: ${val}`;
  tooltipEl.hidden = false;
  const pad = 12;
  const left = Math.min(window.innerWidth - tooltipEl.offsetWidth - pad, x + pad);
  const top = Math.max(pad, y - tooltipEl.offsetHeight - pad);
  tooltipEl.style.left = `${Math.max(pad, left)}px`;
  tooltipEl.style.top = `${top}px`;
}

document.addEventListener("pointermove", (e) => {
  const target = (e.target as HTMLElement | null)?.closest?.(".chart-datum") as HTMLElement | null;
  if (target) showTooltip(target, e.clientX, e.clientY);
  else if (tooltipEl) tooltipEl.hidden = true;
});

document.addEventListener("focusin", (e) => {
  const target = (e.target as HTMLElement | null)?.closest?.(".chart-datum") as HTMLElement | null;
  if (target) {
    const rect = target.getBoundingClientRect();
    showTooltip(target, rect.left + rect.width / 2, rect.top);
  }
});
document.addEventListener("focusout", () => {
  if (tooltipEl) tooltipEl.hidden = true;
});

window.addEventListener("hashchange", () => {
  const id = location.hash.replace(/^#/, "");
  if (id && id !== state.selectedId && state.analyses.some((a) => a.id === id)) {
    void selectAnalysis(id);
  }
});
// In the system bar the panel's language and theme hold, and change while the page is open; they are not saved.
addEventListener("space-bar", (e) => {
  const panel = (e as CustomEvent<{ lang: UiLang; theme: "light" | "dark" }>).detail;
  const turned = state.lang !== panel.lang;
  applyLang(panel.lang, false);
  applyTheme(panel.theme, false);
  if (turned) render();
});

void loadInitial();
