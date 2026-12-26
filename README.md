# Table Analysis（表格分析）

Drop a CSV, TSV, or Excel (`.xlsx`) spreadsheet, preview sheets and column types, run automated data quality checks, and get SQL-backed charts and findings you can trace back to exact queries. Designed for office professionals with no coding or terminal required.

拖入 CSV、TSV 或 Excel（`.xlsx`）表格，先确认工作表与列类型，自动完成本地数据质量检查，再由数据分析师运行只读 SQL 生成图表与结论。每个结论都能点开查看对应的 SQL 与结果表，面向不写代码、不用终端的办公人员。

An app for [ai-space](https://github.com/ericz-lab/ai-space).

## Key Features

- **Safe local import**: Auto-detects CSV encoding (UTF-8, UTF-8 BOM, GB18030, UTF-16) and delimiter; checks `.xlsx` files for zip bombs, macros, encryption, uncached formulas, merged cells, and ambiguous dates; preserves leading zeros and long IDs; counts and reports type conversion failures instead of silently turning them into nulls.
- **Local data quality profiling (no model required)**: Computes row/column counts, missingness, duplicates, distributions, outliers (flagged for review, not assumed errors), and numeric correlations (excluding ID columns, with explicit correlation-not-causation notes).
- **Traceable numbers**: All sums, ratios, shares, and rankings are computed by read-only SQL against a per-analysis SQLite database. The server re-executes every SQL query before displaying findings, rejecting invalid references and stale results.
- **Interactive charts & versions**: Pure SVG charts (`bar`, `line`, `scatter`, `histogram`) supporting light/dark themes, narrow screens, hover values, negatives, and nulls; version history with one-click restore.
- **Follow-ups in ai-space's conversation**: "New conversation" over the app talks to the data analyst, who is told which analysis is open; "Ask AI" on a finding and the suggested questions put their words in its box. The analyst reads the report, tables and rows by id, runs new SQL, and saves a new version of the report when you ask for one. The app has no chat of its own.
- **Offline exports**: Export Markdown reports, self-contained single-file HTML reports (with embedded SVG charts), and formula-injection-safe CSV files per query.

## Dataset Limits

Oversized files or sheets are rejected explicitly rather than silently truncated or sampled:

| Limit | Maximum |
| --- | --- |
| File size | 50 MB (1 file per analysis; `.csv`, `.tsv`, `.xlsx`) |
| XLSX uncompressed archive | 250 MB / 100× compression ratio / 2,000 zip entries |
| Sheets per workbook | 20 |
| Rows per sheet | 200,000 |
| Columns per sheet | 200 |
| Total cells across selected sheets | 5,000,000 |

## Skill Source

This app builds on open-source data analytics skills by Nimrod Fisher. The skills and their upstream `LICENSE` files are kept with each copy; this repository adds the spreadsheet ingestion pipeline, read-only SQL verifier, web UI, and server around them.

| Skill | Author | License | Commit used | Where it is here | Changes |
| --- | --- | --- | --- | --- | --- |
| [data-analytics-skills / data-quality-audit](https://github.com/nimrodfisher/data-analytics-skills) | Nimrod Fisher | MIT | `9449d36` | `skills/data-quality-audit/` | Guard 0-column DataFrame in `scripts/null_counter.py` |
| [data-analytics-skills / programmatic-eda](https://github.com/nimrodfisher/data-analytics-skills) | Nimrod Fisher | MIT | `9449d36` | `skills/programmatic-eda/` | Guard empty/constant/inf/0-pair edge cases in `null_profiler.py`, `outlier_detector.py`, `correlation_explorer.py` |
| [data-analytics-skills / visualization-builder](https://github.com/nimrodfisher/data-analytics-skills) | Nimrod Fisher | MIT | `9449d36` | `skills/visualization-builder/` | Unchanged copy |
| [data-analytics-skills / insight-synthesis](https://github.com/nimrodfisher/data-analytics-skills) | Nimrod Fisher | MIT | `9449d36` | `skills/insight-synthesis/` | Unchanged copy |
| [data-analytics-skills / executive-summary-generator](https://github.com/nimrodfisher/data-analytics-skills) | Nimrod Fisher | MIT | `9449d36` | `skills/executive-summary-generator/` | Unchanged copy |

Every AI capability goes through ai-space (`/api/agents/table-analysis/analyst/chat`). The app holds no model API keys and never spawns model CLIs directly.

## Requirements

- **ai-space** with Bun 1.3.0+
- **Python 3.11–3.13** on the host (on first use the app creates a virtual environment in `SPACE_APP_DATA_DIR/venv` with `uv` if available, else `python -m venv`, installing pinned `numpy==2.1.3`, `pandas==2.2.3`, `openpyxl==3.1.5`)
- An active **agent runtime** on the Space (e.g. Claude Code or Codex) for AI findings and follow-ups (local import, quality profiling, and data browsing work offline without a model)

## Install & Develop

```sh
space app install table-analysis
```

or from the app catalog in the Space's panel. After a change to the source, `space app build table-analysis` rebuilds it.

Run automated tests in an isolated `HOME`:

```sh
HOME=$(mktemp -d) bun test
```

See `AGENTS.md` for architecture, schema, design direction, and upstream maintenance instructions.

## License

MIT. See `LICENSE`.
