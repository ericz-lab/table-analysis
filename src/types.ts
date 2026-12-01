/** Shared data types for Table Analysis backend, verifier, charts, and exports. */

export type ReportLang = "zh" | "en";
export type ColumnType = "id" | "text" | "integer" | "number" | "currency" | "percent" | "date" | "boolean";
export type DateFormat = "auto" | "YMD" | "MDY" | "DMY" | "chinese";

export type AnalysisStatus = "draft" | "profiling" | "profiled" | "running" | "done" | "failed";

export type AnalysisRecord = {
  id: string;
  title: string;
  fileName: string;
  fileExt: string;
  fileBytes: number;
  question: string;
  rowGrain: string;
  lang: ReportLang;
  model: string | null;
  sessionId: string | null;
  sessionRuntime: string | null;
  status: AnalysisStatus;
  /** Number of the active verified version (0 before first valid analysis.json). */
  currentVersion: number;
  /** Latest error code if status is failed. */
  lastError: string | null;
  lastErrorDetail: string | null;
  createdAt: number;
  updatedAt: number;
};

export type MessageStatus = "done" | "running" | "failed" | "stopped";
export type MessageKind = "text" | "retry" | "repair";
export type Part = { k: "text" | "step"; v: string };

export type MessageRecord = {
  id: number;
  analysisId: string;
  role: "user" | "agent";
  kind: MessageKind;
  text: string;
  parts: Part[];
  status: MessageStatus;
  error: string | null;
  detail: string | null;
  runId: string | null;
  lastSeq: number;
  model: string | null;
  versionNum: number | null;
  createdAt: number;
  finishedAt: number | null;
};

export type InspectWarning = {
  code: string;
  count?: number;
  column?: string;
  samples?: string[];
};

export type InspectColumn = {
  index: number;
  originalName: string;
  inferredType: ColumnType;
  ambiguousDate: boolean;
  detectedDateFormat: DateFormat;
  ambiguousSamples: string[];
  leadingZeroDetected: boolean;
  longNumberDetected: boolean;
  sampleValues: string[];
};

export type InspectSheet = {
  name: string;
  totalRows: number;
  dataRows: number;
  columnCount: number;
  headerRow: number;
  selected: boolean;
  columns: InspectColumn[];
  previewRows: string[][];
  warnings: InspectWarning[];
};

export type InspectResult = {
  fileName: string;
  format: string;
  fileBytes: number;
  encoding: string | null;
  delimiter: string | null;
  limits: {
    maxFileBytes: number;
    maxSheets: number;
    maxRows: number;
    maxCols: number;
    maxCells: number;
  };
  warnings: InspectWarning[];
  sheets: InspectSheet[];
};

export type IngestConfig = {
  encoding?: string | null;
  delimiter?: string | null;
  sheets: Array<{
    name: string;
    selected: boolean;
    headerRow: number;
    columns: Array<{
      index: number;
      originalName: string;
      type: ColumnType;
      dateFormat?: DateFormat;
    }>;
  }>;
};

export type SchemaColumn = {
  index: number;
  internalName: string;
  originalName: string;
  type: ColumnType;
  sqlType: string;
  dateFormat: DateFormat | null;
  coercionFailures: number;
  coercionSamples: Array<{ row: number; value: string }>;
};

export type SchemaTable = {
  internalName: string;
  originalName: string;
  csvFile: string;
  headerRow: number;
  rowCount: number;
  columnCount: number;
  columns: SchemaColumn[];
  warnings: InspectWarning[];
};

export type SchemaInfo = {
  fileName: string;
  tables: SchemaTable[];
  warnings: InspectWarning[];
};

export type ProfileIssue = {
  severity: "high" | "medium" | "low";
  code: string;
  table: string;
  tableOriginal: string;
  column?: string;
  columnOriginal?: string;
  count?: number;
  pct?: number;
};

export type ColumnProfile = {
  internalName: string;
  originalName: string;
  type: ColumnType;
  nonNullCount: number;
  nullCount: number;
  nullPct: number;
  nullStatus: "OK" | "WARN" | "FAIL";
  allNull: boolean;
  uniqueCount: number;
  isConstant: boolean;
  coercionFailures: number;
  coercionSamples: Array<{ row: number; value: string }>;
  infCount?: number;
  stats?: {
    min: number;
    max: number;
    mean: number;
    median: number;
    std: number;
    p05: number;
    p25: number;
    p75: number;
    p95: number;
    skew: number | null;
    kurt: number | null;
  } | null;
  histogram?: Array<{ left: number; right: number; count: number }>;
  outliers?: {
    iqrCount: number;
    zscoreCount: number;
    combinedCount: number;
    outlierPct: number;
    lowerFence: number;
    upperFence: number;
    sampleValues: number[];
    note: string;
  } | null;
  dateRange?: { min: string; max: string; spanDays: number | null } | null;
  topValues?: Array<{ value: string; count: number }>;
  minLength?: number;
  maxLength?: number;
};

export type TableProfile = {
  internalName: string;
  originalName: string;
  rowCount: number;
  columnCount: number;
  emptyTable: boolean;
  duplicates: {
    fullRowDuplicates: number;
    fullRowDuplicatePct: number;
    status: string;
    keyResults: Array<{
      key: string;
      key_duplicate_rows: number;
      key_duplicate_pct: number;
      duplicate_entities: number;
      status: string;
    }>;
  };
  columns: ColumnProfile[];
  correlations: {
    columns: Array<{ internalName: string; originalName: string }>;
    matrix: Array<Array<number | null>>;
    strongPairs: Array<{
      colA: string;
      colAOriginal: string;
      colB: string;
      colBOriginal: string;
      correlation: number;
    }>;
    note: string;
  };
  warnings: InspectWarning[];
};

export type ProfileResult = {
  generatedAt: string;
  fileName: string;
  tableCount: number;
  totalRows: number;
  issues: ProfileIssue[];
  tables: TableProfile[];
};

export type ValueFormat = "number" | "integer" | "percent" | "currency" | "text" | "date";

export type ValueRef = {
  query: string;
  row: number;
  column: string;
  format?: ValueFormat;
  unit?: string;
  decimals?: number;
};

export type ChartType = "bar" | "line" | "scatter" | "histogram";

export type ChartSpec = {
  type: ChartType;
  query: string;
  x: string;
  y: string[];
  title: string;
  unit?: string;
  xLabel?: string;
  yLabel?: string;
};

export type RawSummaryItem = {
  text: string;
  values?: Record<string, ValueRef>;
};

export type RawFinding = {
  id: string;
  title: string;
  titleValues?: Record<string, ValueRef>;
  importance: "high" | "medium" | "low";
  text: string;
  values?: Record<string, ValueRef>;
  chart?: ChartSpec;
  caveat?: string;
};

export type RawAnalysis = {
  title: string;
  titleValues?: Record<string, ValueRef>;
  summary: RawSummaryItem[];
  findings: RawFinding[];
  dataIssues?: Array<string | RawSummaryItem>;
  questions?: string[];
};

export type VerifiedQuery = {
  id: string;
  purpose: string;
  sql: string;
  columns: string[];
  rows: unknown[][];
  rowCount: number;
  truncated: boolean;
  durationMs: number;
  verifiedAt: string;
};

export type ResolvedValue = {
  key: string;
  query: string;
  row: number;
  column: string;
  format: ValueFormat;
  unit?: string;
  raw: unknown;
  formatted: string;
};

export type ResolvedSegment =
  | { kind: "text"; text: string }
  | { kind: "value"; value: ResolvedValue };

export type ResolvedText = {
  rawTemplate: string;
  rendered: string;
  segments: ResolvedSegment[];
  values: Record<string, ResolvedValue>;
};

export type ResolvedFinding = {
  id: string;
  title: ResolvedText;
  importance: "high" | "medium" | "low";
  body: ResolvedText;
  chart?: ChartSpec;
  caveat: string;
  queryIds: string[];
};

export type UnverifiedNumberWarning = {
  location: string;
  matches: string[];
};

export type ResolvedAnalysis = {
  version: number;
  verifiedAt: string;
  model: string | null;
  lang: ReportLang;
  title: ResolvedText;
  summary: Array<ResolvedText & { queryIds: string[] }>;
  findings: ResolvedFinding[];
  dataIssues: Array<ResolvedText & { queryIds: string[] }>;
  questions: string[];
  queries: Record<string, VerifiedQuery>;
  unverifiedNumbers: UnverifiedNumberWarning[];
};

export type VersionMeta = {
  version: number;
  title: string;
  createdAt: number;
  model: string | null;
  queryCount: number;
  findingCount: number;
};
