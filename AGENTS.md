# Table Analysis (`table-analysis`)

An ai-space spec-2 package app for spreadsheet quality inspection, read-only SQL analysis, and traceable reports.
This directory is the app source; build and install with `space app build table-analysis`.

## Core Invariant

**Numbers are computed by code, never estimated by a model.**
Every calculated figure shown in Findings or Summary must be written as a `{{placeholder}}` in `analysis.json` referencing a saved query ID, row index, and column name. The server never trusts query rows written by the agent: it re-executes every referenced SQL statement read-only against `data.db` in an isolated subprocess before accepting a report.

## Directory Map

- `space.yaml` — spec-2 manifest (on-demand Bun process, `analyst` agent, backup excludes `venv/` and `py-home/`).
- `server.ts` — loopback HTTP server (`127.0.0.1`, `idleTimeout: 255`, `development: false`), resumes in-flight Space agent runs at boot.
- `agents/analyst.md` — system prompt for `table-analysis/analyst`.
- `python/requirements.txt` — pinned Python 3.11–3.13 packages (`numpy==2.1.3`, `pandas==2.2.3`, `openpyxl==3.1.5`).
- `python/table_tool.py` — `inspect`, `ingest`, and `profile` subcommands; converts selected sheets to UTF-8 CSV + SQLite (`data.db`) and calls upstream skill functions to emit strict JSON (`profile.json`, no `NaN`/`Infinity`).
- `scripts/query.ts` — the agent's query tool in a run of an analysis (`bun scripts/query.ts --dir ... --purpose ... --sql ...`).
- `scripts/cli.ts` — the agent's command line in a conversation: `list`, `show`, `tables`, `profile`, `rows`, `query`, `save`, `chats`, by analysis id. Run it with `SPACE_APP_DATA_DIR` set. It reads without writing, also in a read-only sandbox; only `query --keep` and `save` write. `chats` is the way to the messages of the app's former chat: the `messages` table stays.
- `scripts/sql-worker.ts` — isolated read-only SQLite subprocess killed with `SIGKILL` on timeout.
- `src/` — server modules:
  - `types.ts`, `errors.ts` — shared TypeScript types and error codes.
  - `python.ts` — manages `<SPACE_APP_DATA_DIR>/venv` (preferring `uv`, falling back to `python -m venv`) with an isolated `HOME` (`py-home/`) and strict env allowlist (no `SPACE_APP_TOKEN` or host secrets).
  - `sql.ts` — SQL lexer/validator (single `SELECT` or `WITH ... SELECT` only; refuses writes, `ATTACH`, `PRAGMA`, `load_extension`, multi-statement) + subprocess runner.
  - `queries.ts` — runs a query and keeps it as `queries/<id>.json` (both scripts).
  - `space.ts` — Space agent API client (`/api/agents/table-analysis/analyst/chat`, `attach`, `stop`, `GET /api/agents`).
  - `store.ts` — metadata SQLite (`<SPACE_APP_DATA_DIR>/app.db`).
  - `verify.ts` — validates `analysis.json`, re-executes SQL, resolves `{{placeholders}}`, flags unreferenced prose numbers, archives/restores versions (`versions/v<n>/`).
  - `charts.ts` — pure SVG chart renderer (`bar`, `line`, `scatter`, `histogram`) shared by the UI and offline HTML export.
  - `export.ts` — Markdown report, offline single-file HTML report (embedded SVG + HTML escaping), and formula-injection-safe CSV (preserves true negative numbers).
  - `prompt.ts`, `analyses.ts`, `api.ts` — prompts, orchestration (including max 1 automatic repair turn, Codex stream-end resilience, quota stop), and HTTP/SSE routes.
- `public/` — bundled web UI (`index.html`, `style.css`, `i18n.ts`, `app.ts`, `talk.ts`: what is open, for ai-space's conversation).
- `skills/` — 5 copied skills from `nimrodfisher/data-analytics-skills` (MIT), each keeping upstream `LICENSE`.
- `tests/` — automated test suite (`HOME=$(mktemp -d) bun test`).

## Hard Import & Safety Limits

Enforced explicitly in `python/table_tool.py` and `src/analyses.ts` (never silently truncated or sampled):
- Max upload file size: **50 MB** (1 file per analysis; `.csv`, `.tsv`, `.xlsx`; `.xls`, `.xlsm`, encrypted, and corrupted files rejected).
- XLSX zip bomb guard: max **250 MB** actual decompressed bytes, max **100×** compression ratio (above 1 MB), max **2,000** zip entries; macros and external links refused/ignored.
- Dataset bounds: max **20** sheets, **200,000** rows per sheet, **200** columns per sheet, **5,000,000** total cells.
- SQLite query bounds: default **5,000 ms** timeout (subprocess killed on expiry) and **200** row cap (truncation flagged; truncated queries refused for charts).

## `analysis.json` Schema

Written by `analyst` to `<analysisDir>/analysis.json`, verified and hydrated into `resolved.json`:

```json
{
  "title": "Descriptive title (optional {{t1}} placeholders)",
  "titleValues": { "t1": { "query": "q1", "row": 0, "column": "col", "format": "number" } },
  "summary": [
    {
      "text": "Summary point with {{v1}}",
      "values": {
        "v1": { "query": "q1", "row": 0, "column": "total", "format": "number|integer|percent|currency|text|date", "unit": "元", "decimals": 2 }
      }
    }
  ],
  "findings": [
    {
      "id": "f1",
      "title": "Finding headline (optional {{t1}})",
      "titleValues": {},
      "importance": "high|medium|low",
      "text": "Finding prose with {{v1}}",
      "values": {},
      "chart": {
        "type": "bar|line|scatter|histogram",
        "query": "q2",
        "x": "region",
        "y": ["total"],
        "title": "Finding-first chart title",
        "unit": "元",
        "xLabel": "Optional X label",
        "yLabel": "Optional Y label"
      },
      "caveat": "Limitations, data issues, or correlation-vs-causation note"
    }
  ],
  "dataIssues": ["Plain string or { text, values }"],
  "questions": ["Suggested follow-up question"]
}
```

Added fields beyond the base contract: optional `titleValues` (on top-level and each finding so titles can bind verified numbers), optional `unit`/`decimals` on value refs, optional `xLabel`/`yLabel` on charts, and optional `{ text, values }` objects in `dataIssues`. `percent` values are strictly 0–1 decimals.

## UI Design Direction

- **Direction**: "Editorial Analytical Ledger" — warm drafting-paper light theme (`#F8F7F4` / `#FFFFFF` / `#181A1F` / petrol blue `#1B5E7A`) and deep slate dark theme (`#111317` / `#171A20` / `#EFF1F5` / `#5AB4D8`), all managed via CSS custom properties with >= 4.5:1 text contrast.
- **Data-first details**: tabular numerals (`font-variant-numeric: tabular-nums`) on all tables, KPIs, axes, and clickable verified-number pills; right-aligned numeric columns; non-disruptive Evidence slide-over drawer (`Esc` and backdrop close, focus restored); colorblind-safe Okabe-Ito-inspired chart palette; status badges always combine dot + text; zero decorative illustrations or emoji.
- **Platform rules kept**: full-bleed edge-to-edge layout (`100dvh`), Chinese/English switch (`中 / EN`), 3-state theme toggle (system/light/dark applied before first paint), runtime-loaded `/_space/usage.js` and `/_space/feedback.js`, relative URLs, `375px` mobile layout with zero horizontal page scroll and wide tables scrolling strictly inside `.table-scroll`.
- **One way in to the AI**: the page has no chat. ai-space's "New conversation" over the app talks to `analyst`; `public/talk.ts` tells it what is open (`spaceTalk.context`, ids and titles only), opens one about a finding or a suggested question (`compose`) and reads the data again after an answer. `/_space/talk.js` is missing on the app's own port and in an older ai-space: everything about it is optional, and `.talk-only` hides its buttons there. A run of the analysis itself (progress, stop, retry) shows in the Findings tab. What the page can show, the agent must be able to read by id with `scripts/cli.ts`; what `agents/analyst.md` leaves to the person (uploading, starting, restoring, deleting) has no command.
- **System bar**: inside ai-space the topbar folds away and the panel's one bar stands over the page. Every topbar control the person needs carries `data-space-item` (`="main"` for the main action), or it cannot be reached there; the logo, the name, the language switch and the theme button do not. Keep the `bar.js` line in `<head>`, the `space-bar` listener in `app.ts` and `--topbar-h: 0px` under `[data-bar="space"]` (docs/app-spec.md#the-system-bar in ai-space).

## Upstream Skills & Modifications

Source: [nimrodfisher/data-analytics-skills](https://github.com/nimrodfisher/data-analytics-skills), author Nimrod Fisher, MIT License, commit `9449d363e1ae43cf1706c73bebc16774e339c427`.

Copied into `skills/`:
- `skills/data-quality-audit/` (from `01-data-quality-validation/data-quality-audit`)
- `skills/programmatic-eda/` (from `01-data-quality-validation/programmatic-eda`)
- `skills/visualization-builder/` (from `04-data-storytelling-visualization/visualization-builder`)
- `skills/insight-synthesis/` (from `04-data-storytelling-visualization/insight-synthesis`)
- `skills/executive-summary-generator/` (from `04-data-storytelling-visualization/executive-summary-generator`)

Recorded modifications to upstream Python functions (to prevent crashes on edge-case datasets when imported by `python/table_tool.py`):
1. `skills/programmatic-eda/scripts/null_profiler.py` (`profile_nulls`): return `0.0` for `null_pct` when `len(df) == 0` instead of `NaN`.
2. `skills/data-quality-audit/scripts/null_counter.py` (`count_nulls`): return an empty DataFrame with expected columns when `df` has 0 columns instead of raising `KeyError`.
3. `skills/programmatic-eda/scripts/outlier_detector.py` (`detect_zscore`, `detect_outliers`): guard `len(series) < 2` and `std == 0` (constant columns) in `detect_zscore`; strip `inf`/`-inf` and handle all-null or 0-numeric-column DataFrames in `detect_outliers` without raising `KeyError` or emitting `NaN`.
4. `skills/programmatic-eda/scripts/correlation_explorer.py` (`find_strong_pairs`): check `pd.notna(val)` and return an empty DataFrame with expected columns when no pair meets `threshold` instead of raising `KeyError`.

### Updating Upstream

1. Clone `https://github.com/nimrodfisher/data-analytics-skills` at the target commit.
2. Replace the 5 directories under `skills/` along with the upstream `LICENSE` in each directory.
3. Re-apply (or verify upstream has fixed) the 4 edge-case guards listed above.
4. Update the commit hash in `README.md` and `AGENTS.md`, then run `HOME=$(mktemp -d) bun test`.

## Commands & Checks

- Run tests: `HOME=$(mktemp -d) bun test`
- Build & install package: `space app build table-analysis`
- Verify active app & agent: `space api GET /api/apps/table-analysis`
