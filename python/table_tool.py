#!/usr/bin/env python3
"""
Spreadsheet inspection, standardized CSV + SQLite ingestion, and data quality profiling
for the ai-space Table Analysis app.

Subcommands:
  inspect  --input <file> --output <inspect.json> [--encoding ...] [--delimiter ...]
  ingest   --input <file> --config <config.json> --out-dir <analysis_dir>
  profile  --analysis-dir <analysis_dir> --output <profile.json> --skills-dir <skills_dir>
"""

from __future__ import annotations

import argparse
import csv
import datetime as dt
import importlib.util
import json
import math
import os
import re
import sqlite3
import sys
import xml.etree.ElementTree as ET
import zipfile
from collections import Counter
from pathlib import Path
from typing import Any

import numpy as np
import openpyxl
import pandas as pd

# Hard safety & dataset limits (enforced explicitly; never silently truncate or sample)
MAX_FILE_BYTES = 50 * 1024 * 1024
MAX_ZIP_ENTRIES = 2000
MAX_ZIP_UNCOMPRESSED_BYTES = 250 * 1024 * 1024
MAX_ZIP_RATIO = 100.0
MAX_SHEETS = 20
MAX_ROWS = 200_000
MAX_COLS = 200
MAX_CELLS = 5_000_000
PREVIEW_ROWS = 25
INFER_SAMPLE_ROWS = 2000

VALID_COL_TYPES = ("id", "text", "integer", "number", "currency", "percent", "date", "boolean")
NUMERIC_TYPES = ("integer", "number", "currency", "percent")
VALID_DATE_FORMATS = ("auto", "YMD", "MDY", "DMY", "chinese")

ID_NAME_RE = re.compile(
    r"(^|[_\-\s])(id|uid|uuid|sku|code|no|num|order|orderid|order_id|phone|mobile|tel|"
    r"zip|zipcode|postal|postcode|ssn|card|account|acct|invoice|tracking|ref)($|[_\-\s])|"
    r"(订单号?|单号|编号|手机|电话|邮编|邮政编码|身份证|账号|工号|卡号|学号|流水号|运单号|编码|代码|序号)",
    re.IGNORECASE,
)
LEADING_ZERO_RE = re.compile(r"^0\d+$")
LONG_INT_RE = re.compile(r"^\d{15,}$")
CURRENCY_STRIP_RE = re.compile(r"(?:^(?:RMB|CNY|USD|EUR|GBP|HKD|JPY|[¥￥$€£])+\s*|\s*(?:元|RMB|CNY|USD)$)", re.IGNORECASE)
ISO_DATE_RE = re.compile(r"^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?)?$")
CN_DATE_RE = re.compile(r"^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$")
SLASH_DATE_RE = re.compile(r"^(\d{1,2})[-/](\d{1,2})[-/](\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$")
ZERO_PAD_FMT_RE = re.compile(r"^0+$")

BOOL_TRUE = {"true", "yes", "y", "1", "是", "真", "对"}
BOOL_FALSE = {"false", "no", "n", "0", "否", "假", "错"}
MISSING_STRINGS = {"", "na", "n/a", "null", "none", "nan", "-", "--", "无", "空"}


class ToolError(Exception):
    def __init__(self, code: str, message: str, detail: dict[str, Any] | None = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.detail = detail or {}


def sanitize_json(obj: Any) -> Any:
    """Recursively convert NaN/Infinity and numpy/pandas scalars into strict JSON values."""
    if obj is None:
        return None
    if isinstance(obj, bool):
        return obj
    if isinstance(obj, (np.bool_,)):
        return bool(obj)
    if isinstance(obj, (int, np.integer)):
        return int(obj)
    if isinstance(obj, (float, np.floating)):
        v = float(obj)
        if math.isnan(v) or math.isinf(v):
            return None
        return v
    if isinstance(obj, (dt.datetime, dt.date)):
        return obj.isoformat()
    if isinstance(obj, dict):
        return {str(k): sanitize_json(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [sanitize_json(x) for x in obj]
    return str(obj)


def write_json(path: str | Path, data: Any) -> None:
    clean = sanitize_json(data)
    text = json.dumps(clean, ensure_ascii=False, allow_nan=False, indent=2)
    Path(path).write_text(text, encoding="utf-8")


def check_file_basics(path: Path) -> str:
    if not path.exists() or not path.is_file():
        raise ToolError("file_not_found", "Uploaded file does not exist")
    size = path.stat().st_size
    if size == 0:
        raise ToolError("file_empty", "File is empty")
    if size > MAX_FILE_BYTES:
        raise ToolError("file_too_large", f"File exceeds {MAX_FILE_BYTES // (1024 * 1024)} MB limit", {"bytes": size, "maxBytes": MAX_FILE_BYTES})
    ext = path.suffix.lower()
    if ext == ".xls":
        raise ToolError("unsupported_xls", "Legacy .xls files are not supported. Save the workbook as .xlsx or .csv in Excel and upload again.")
    if ext == ".xlsm":
        raise ToolError("unsupported_xlsm", "Macro-enabled .xlsm files are not supported for security. Save as .xlsx (without macros) or .csv.")
    if ext not in (".csv", ".tsv", ".xlsx"):
        raise ToolError("unsupported_format", f"Unsupported file type: {ext}. Please upload .csv, .tsv, or .xlsx.")
    return ext


def check_xlsx_security(path: Path) -> dict[str, Any]:
    """Check for encrypted Office files, corrupt zips, zip bombs, and external links."""
    with open(path, "rb") as f:
        head = f.read(8)
    # OLE2 compound document header indicates encrypted xlsx or misnamed .xls
    if head.startswith(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"):
        raise ToolError("file_encrypted", "This Excel file appears to be password-protected or encrypted. Remove the password in Excel and upload again.")
    if not head.startswith(b"PK"):
        raise ToolError("file_corrupted", "Invalid .xlsx file: not a valid ZIP archive.")

    compressed_size = max(1, path.stat().st_size)
    has_external_links = False
    merged_by_sheet_file: dict[str, list[str]] = {}

    try:
        with zipfile.ZipFile(path, "r") as zf:
            infos = zf.infolist()
            if len(infos) > MAX_ZIP_ENTRIES:
                raise ToolError("zip_bomb_limit", f"Archive contains too many entries ({len(infos)} > {MAX_ZIP_ENTRIES}).")

            declared_total = sum(i.file_size for i in infos)
            if declared_total > MAX_ZIP_UNCOMPRESSED_BYTES:
                raise ToolError(
                    "zip_bomb_limit",
                    f"Uncompressed workbook size exceeds limit ({declared_total // (1024 * 1024)} MB > {MAX_ZIP_UNCOMPRESSED_BYTES // (1024 * 1024)} MB).",
                )

            # Stream-read actual bytes so spoofed headers cannot bypass the zip bomb guard
            actual_total = 0
            for info in infos:
                name_lower = info.filename.lower()
                if "externallinks/" in name_lower:
                    has_external_links = True
                if "vbaproject.bin" in name_lower:
                    raise ToolError("unsupported_xlsm", "Workbook contains VBA macros, which are not allowed.")
                is_sheet_xml = name_lower.startswith("xl/worksheets/sheet") and name_lower.endswith(".xml")
                chunks: list[bytes] = []
                with zf.open(info, "r") as entry:
                    while True:
                        buf = entry.read(65536)
                        if not buf:
                            break
                        actual_total += len(buf)
                        if actual_total > MAX_ZIP_UNCOMPRESSED_BYTES:
                            raise ToolError("zip_bomb_limit", "Uncompressed workbook size exceeds safety limit.")
                        if actual_total > 1024 * 1024 and (actual_total / compressed_size) > MAX_ZIP_RATIO:
                            raise ToolError("zip_bomb_limit", "Workbook compression ratio exceeds safety limit (possible zip bomb).")
                        if is_sheet_xml and len(chunks) < 512:
                            chunks.append(buf)
                if is_sheet_xml and chunks:
                    # Quick regex scan for mergeCell refs (avoid full DOM parse for huge sheets)
                    raw_xml = b"".join(chunks).decode("utf-8", errors="ignore")
                    merged = re.findall(r'<mergeCell\s+ref="([^"]+)"', raw_xml)
                    if merged:
                        merged_by_sheet_file[info.filename] = merged
    except ToolError:
        raise
    except zipfile.BadZipFile:
        raise ToolError("file_corrupted", "Corrupted .xlsx file: ZIP archive could not be read.")
    except Exception as exc:
        raise ToolError("file_corrupted", f"Failed to read .xlsx archive: {exc}")

    return {"hasExternalLinks": has_external_links, "mergedBySheetFile": merged_by_sheet_file}


def detect_csv_encoding(raw: bytes) -> str:
    if raw.startswith(b"\xef\xbb\xbf"):
        return "utf-8-sig"
    if raw.startswith(b"\xff\xfe") or raw.startswith(b"\xfe\xff"):
        return "utf-16"
    try:
        raw.decode("utf-8")
        return "utf-8"
    except UnicodeDecodeError:
        pass
    try:
        raw.decode("gb18030")
        return "gb18030"
    except UnicodeDecodeError:
        pass
    raise ToolError("encoding_failed", "Could not decode CSV file as UTF-8 or GB18030.")


def detect_csv_delimiter(sample_text: str, ext: str) -> str:
    lines = [ln for ln in sample_text.splitlines() if ln.strip()][:50]
    if not lines:
        return "\t" if ext == ".tsv" else ","
    candidates = ["\t", ",", ";", "|"] if ext == ".tsv" else [",", "\t", ";", "|"]
    best_delim = candidates[0]
    best_score = -1.0
    for d in candidates:
        counts: list[int] = []
        try:
            reader = csv.reader(lines, delimiter=d)
            for row in reader:
                counts.append(len(row))
        except Exception:
            continue
        if not counts:
            continue
        max_c = max(counts)
        if max_c <= 1:
            continue
        mode_c = Counter(counts).most_common(1)[0][0]
        consistency = sum(1 for c in counts if c == mode_c) / len(counts)
        bonus = 0.25 if (ext == ".tsv" and d == "\t") or (ext == ".csv" and d == ",") else 0.0
        score = consistency * 10.0 + min(mode_c, 30) * 0.1 + bonus
        if score > best_score:
            best_score = score
            best_delim = d
    return best_delim


def read_csv_rows(path: Path, encoding: str | None = None, delimiter: str | None = None) -> tuple[list[list[str]], str, str]:
    raw = path.read_bytes()
    enc = encoding or detect_csv_encoding(raw)
    try:
        text = raw.decode(enc)
    except Exception as exc:
        raise ToolError("encoding_failed", f"Failed to decode file with encoding {enc}: {exc}")
    delim = delimiter or detect_csv_delimiter(text[:131072], path.suffix.lower())
    rows: list[list[str]] = []
    max_cols = 0
    reader = csv.reader(text.splitlines(), delimiter=delim)
    for row in reader:
        # Skip completely empty trailing/blank lines only if all cells empty? Keep internal rows, strip trailing empty rows later
        if len(row) > MAX_COLS:
            raise ToolError("too_many_columns", f"Table has {len(row)} columns, exceeding the limit of {MAX_COLS}.", {"columns": len(row), "maxColumns": MAX_COLS})
        rows.append(row)
        if len(row) > max_cols:
            max_cols = len(row)
        if len(rows) > MAX_ROWS + 50:
            raise ToolError("too_many_rows", f"Table exceeds the limit of {MAX_ROWS:,} rows.", {"rows": len(rows), "maxRows": MAX_ROWS})
    # Trim trailing completely empty rows
    while rows and all(c.strip() == "" for c in rows[-1]):
        rows.pop()
    # Pad rows to uniform width
    for r in rows:
        if len(r) < max_cols:
            r.extend([""] * (max_cols - len(r)))
    return rows, enc, delim


def format_excel_cell(value: Any, number_format: str | None) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, dt.datetime):
        if value.hour == 0 and value.minute == 0 and value.second == 0:
            return value.strftime("%Y-%m-%d")
        return value.strftime("%Y-%m-%d %H:%M:%S")
    if isinstance(value, dt.date):
        return value.strftime("%Y-%m-%d")
    if isinstance(value, int):
        fmt = (number_format or "").strip()
        if fmt and ZERO_PAD_FMT_RE.match(fmt):
            return str(value).zfill(len(fmt))
        return str(value)
    if isinstance(value, float):
        if math.isnan(value) or math.isinf(value):
            return ""
        fmt = (number_format or "").strip()
        if value.is_integer() and abs(value) < 1e15:
            iv = int(value)
            if fmt and ZERO_PAD_FMT_RE.match(fmt):
                return str(iv).zfill(len(fmt))
            return str(iv)
        if fmt and "%" in fmt:
            # Excel stores percentage as decimal (e.g. 0.125 with format 0.0%); keep explicit % so inference spots percent!
            pct = value * 100.0
            return f"{pct:.10g}%"
        return repr(value)
    return str(value)


def get_sheet_xml_map(path: Path) -> dict[str, str]:
    """Map Excel sheet display names to their internal zip XML paths (xl/worksheets/sheetN.xml)."""
    result: dict[str, str] = {}
    try:
        with zipfile.ZipFile(path, "r") as zf:
            wb_xml = ET.fromstring(zf.read("xl/workbook.xml"))
            rels_xml = ET.fromstring(zf.read("xl/_rels/workbook.xml.rels"))
            rid_to_target: dict[str, str] = {}
            for rel in rels_xml:
                rid = rel.attrib.get("Id")
                target = rel.attrib.get("Target", "")
                if rid and target:
                    if not target.startswith("xl/"):
                        target = "xl/" + target.lstrip("/")
                    rid_to_target[rid] = target
            ns_r = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
            for elem in wb_xml.iter():
                if elem.tag.endswith("}sheet") or elem.tag == "sheet":
                    name = elem.attrib.get("name")
                    rid = elem.attrib.get(ns_r)
                    if name and rid and rid in rid_to_target:
                        result[name] = rid_to_target[rid]
    except Exception:
        pass
    return result


def read_xlsx_sheets(path: Path) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    sec = check_xlsx_security(path)
    sheet_xml_map = get_sheet_xml_map(path)

    try:
        wb_val = openpyxl.load_workbook(path, data_only=True, read_only=True)
        wb_fml = openpyxl.load_workbook(path, data_only=False, read_only=True)
    except Exception as exc:
        msg = str(exc)
        if "encrypt" in msg.lower() or "password" in msg.lower():
            raise ToolError("file_encrypted", "This Excel file is password-protected.")
        raise ToolError("file_corrupted", f"Failed to open .xlsx workbook: {msg}")

    try:
        names = wb_val.sheetnames
        if len(names) > MAX_SHEETS:
            raise ToolError("too_many_sheets", f"Workbook has {len(names)} sheets, exceeding the limit of {MAX_SHEETS}.", {"sheets": len(names), "maxSheets": MAX_SHEETS})

        sheets_out: list[dict[str, Any]] = []
        total_cells = 0
        for sname in names:
            ws_v = wb_val[sname]
            ws_f = wb_fml[sname]
            rows: list[list[str]] = []
            max_cols = 0
            uncached_formulas = 0
            uncached_samples: list[str] = []

            v_iter = ws_v.iter_rows()
            f_iter = ws_f.iter_rows()
            r_idx = 0
            while True:
                v_row = next(v_iter, None)
                f_row = next(f_iter, None)
                if v_row is None and f_row is None:
                    break
                r_idx += 1
                if r_idx > MAX_ROWS + 50:
                    raise ToolError("too_many_rows", f"Sheet '{sname}' exceeds the limit of {MAX_ROWS:,} rows.", {"sheet": sname, "maxRows": MAX_ROWS})
                v_cells = list(v_row) if v_row is not None else []
                f_cells = list(f_row) if f_row is not None else []
                width = max(len(v_cells), len(f_cells))
                if width > MAX_COLS:
                    raise ToolError("too_many_columns", f"Sheet '{sname}' has {width} columns, exceeding the limit of {MAX_COLS}.", {"sheet": sname, "columns": width, "maxColumns": MAX_COLS})
                out_row: list[str] = []
                for c_idx in range(width):
                    vc = v_cells[c_idx] if c_idx < len(v_cells) else None
                    fc = f_cells[c_idx] if c_idx < len(f_cells) else None
                    v_val = vc.value if vc is not None else None
                    f_val = fc.value if fc is not None else None
                    if isinstance(f_val, str) and f_val.startswith("=") and v_val is None:
                        uncached_formulas += 1
                        if len(uncached_samples) < 5:
                            col_letter = openpyxl.utils.get_column_letter(c_idx + 1)
                            uncached_samples.append(f"{col_letter}{r_idx}")
                    num_fmt = getattr(vc, "number_format", None) if vc is not None else None
                    out_row.append(format_excel_cell(v_val, num_fmt))
                # Trim trailing empty cells in row to compute real width
                while out_row and out_row[-1] == "":
                    out_row.pop()
                if len(out_row) > max_cols:
                    max_cols = len(out_row)
                rows.append(out_row)

            # Trim trailing completely empty rows
            while rows and not rows[-1]:
                rows.pop()
            for r in rows:
                if len(r) < max_cols:
                    r.extend([""] * (max_cols - len(r)))

            total_cells += len(rows) * max_cols
            if total_cells > MAX_CELLS:
                raise ToolError("too_many_cells", f"Workbook exceeds the limit of {MAX_CELLS:,} cells.", {"cells": total_cells, "maxCells": MAX_CELLS})

            xml_path = sheet_xml_map.get(sname, "")
            merged_refs = sec["mergedBySheetFile"].get(xml_path, [])
            sheets_out.append({
                "name": sname,
                "rows": rows,
                "uncachedFormulas": uncached_formulas,
                "uncachedFormulaSamples": uncached_samples,
                "mergedCells": merged_refs,
            })
        return sheets_out, sec
    finally:
        wb_val.close()
        wb_fml.close()


def guess_header_row(rows: list[list[str]]) -> tuple[int, bool]:
    """Guess the 0-based header row and detect suspected multi-row headers."""
    if not rows:
        return 0, False
    scan = rows[: min(10, len(rows))]
    # Best row is the first row with mostly non-empty string-like values and >= 50% of max filled columns
    filled = [sum(1 for c in r if c.strip() != "") for r in scan]
    max_filled = max(filled) if filled else 0
    header_idx = 0
    for idx, cnt in enumerate(filled):
        if max_filled > 0 and cnt >= max(1, int(max_filled * 0.6)):
            header_idx = idx
            break
    # Check multi-row header heuristic: header row has blanks while next row has text labels in those blank positions
    multi_row = False
    if header_idx + 1 < len(scan):
        r0 = scan[header_idx]
        r1 = scan[header_idx + 1]
        r0_blanks = sum(1 for c in r0 if c.strip() == "")
        r1_text = sum(1 for i, c in enumerate(r1) if c.strip() != "" and not is_plain_number(c.strip()) and (i >= len(r0) or r0[i].strip() == ""))
        if r0_blanks > 0 and r1_text >= 2:
            multi_row = True
    return header_idx, multi_row


def is_plain_number(s: str) -> bool:
    try:
        v = float(s.replace(",", ""))
        return not (math.isnan(v) or math.isinf(v))
    except ValueError:
        return False


def parse_number_str(raw: str, allow_currency: bool = True) -> tuple[bool, float | None, bool]:
    """Parse number/currency string. Returns (ok, value, had_currency)."""
    s = raw.strip()
    if not s:
        return True, None, False
    had_currency = False
    neg = False
    if s.startswith("(") and s.endswith(")"):
        neg = True
        s = s[1:-1].strip()
    if allow_currency:
        stripped = CURRENCY_STRIP_RE.sub("", s).strip()
        if stripped != s:
            had_currency = True
            s = stripped
    s = s.replace(",", "").replace(" ", "").replace("\u00a0", "")
    if not s:
        return False, None, had_currency
    try:
        v = float(s)
    except ValueError:
        return False, None, had_currency
    if math.isnan(v) or math.isinf(v):
        return False, None, had_currency
    if neg:
        v = -abs(v)
    return True, v, had_currency


def parse_percent_str(raw: str) -> tuple[bool, float | None]:
    s = raw.strip()
    if not s:
        return True, None
    has_pct = s.endswith("%")
    if has_pct:
        s = s[:-1].strip()
    ok, v, _ = parse_number_str(s, allow_currency=False)
    if not ok or v is None:
        return False, None
    return True, (v / 100.0 if has_pct else v)


def parse_date_str(raw: str, fmt: str = "auto") -> tuple[bool, str | None]:
    s = raw.strip()
    if not s:
        return True, None

    def make_iso(y: int, m: int, d: int, hh: str | None, mm: str | None, ss: str | None) -> tuple[bool, str | None]:
        try:
            if hh is not None:
                val = dt.datetime(y, m, d, int(hh), int(mm or "0"), int(ss or "0"))
                return True, val.strftime("%Y-%m-%d %H:%M:%S")
            val_d = dt.date(y, m, d)
            return True, val_d.strftime("%Y-%m-%d")
        except ValueError:
            return False, None

    m_cn = CN_DATE_RE.match(s)
    if m_cn and fmt in ("auto", "chinese"):
        return make_iso(int(m_cn.group(1)), int(m_cn.group(2)), int(m_cn.group(3)), m_cn.group(4), m_cn.group(5), m_cn.group(6))

    m_iso = ISO_DATE_RE.match(s)
    if m_iso and fmt in ("auto", "YMD"):
        return make_iso(int(m_iso.group(1)), int(m_iso.group(2)), int(m_iso.group(3)), m_iso.group(4), m_iso.group(5), m_iso.group(6))

    m_sl = SLASH_DATE_RE.match(s)
    if m_sl:
        a, b, y = int(m_sl.group(1)), int(m_sl.group(2)), int(m_sl.group(3))
        if fmt == "MDY":
            return make_iso(y, a, b, m_sl.group(4), m_sl.group(5), m_sl.group(6))
        if fmt == "DMY":
            return make_iso(y, b, a, m_sl.group(4), m_sl.group(5), m_sl.group(6))
        if fmt == "auto":
            if a > 12 and b <= 12:
                return make_iso(y, b, a, m_sl.group(4), m_sl.group(5), m_sl.group(6))
            if b > 12 and a <= 12:
                return make_iso(y, a, b, m_sl.group(4), m_sl.group(5), m_sl.group(6))
            # Ambiguous in auto mode: default to MDY only if caller did not resolve, though inspect flags ambiguity
            return make_iso(y, a, b, m_sl.group(4), m_sl.group(5), m_sl.group(6))

    return False, None


def infer_column(name: str, values: list[str]) -> dict[str, Any]:
    """Infer column type, ambiguity flags, and sample coercion count."""
    non_empty = [v.strip() for v in values if v.strip() != "" and v.strip().lower() not in MISSING_STRINGS]
    sample = non_empty[:INFER_SAMPLE_ROWS]
    if not sample:
        return {
            "inferredType": "text",
            "ambiguousDate": False,
            "detectedDateFormat": "auto",
            "ambiguousSamples": [],
            "leadingZeroDetected": False,
            "longNumberDetected": False,
            "sampleValues": [],
        }

    leading_zero = any(LEADING_ZERO_RE.match(v) for v in sample)
    long_number = any(LONG_INT_RE.match(v) for v in sample)
    name_is_id = bool(ID_NAME_RE.search(name))

    if leading_zero or long_number:
        return {
            "inferredType": "id",
            "ambiguousDate": False,
            "detectedDateFormat": "auto",
            "ambiguousSamples": [],
            "leadingZeroDetected": leading_zero,
            "longNumberDetected": long_number,
            "sampleValues": sample[:5],
        }

    # Boolean check
    bool_hits = sum(1 for v in sample if v.lower() in BOOL_TRUE or v.lower() in BOOL_FALSE)
    if bool_hits / len(sample) >= 0.95 and any(v.lower() not in ("0", "1") for v in sample):
        return {
            "inferredType": "boolean",
            "ambiguousDate": False,
            "detectedDateFormat": "auto",
            "ambiguousSamples": [],
            "leadingZeroDetected": False,
            "longNumberDetected": False,
            "sampleValues": sample[:5],
        }

    # Date check
    iso_hits = 0
    cn_hits = 0
    slash_pairs: list[tuple[int, int, str]] = []
    for v in sample:
        if CN_DATE_RE.match(v):
            ok, _ = parse_date_str(v, "chinese")
            if ok:
                cn_hits += 1
                continue
        if ISO_DATE_RE.match(v):
            ok, _ = parse_date_str(v, "YMD")
            if ok:
                iso_hits += 1
                continue
        m_sl = SLASH_DATE_RE.match(v)
        if m_sl:
            slash_pairs.append((int(m_sl.group(1)), int(m_sl.group(2)), v))

    date_total = iso_hits + cn_hits + len(slash_pairs)
    if date_total / len(sample) >= 0.85:
        ambiguous = False
        detected_fmt = "auto"
        amb_samples: list[str] = []
        if cn_hits >= iso_hits and cn_hits >= len(slash_pairs):
            detected_fmt = "chinese"
        elif iso_hits >= len(slash_pairs):
            detected_fmt = "YMD"
        elif slash_pairs:
            has_a_gt12 = any(a > 12 for a, _, _ in slash_pairs)
            has_b_gt12 = any(b > 12 for _, b, _ in slash_pairs)
            if has_a_gt12 and not has_b_gt12:
                detected_fmt = "DMY"
            elif has_b_gt12 and not has_a_gt12:
                detected_fmt = "MDY"
            else:
                ambiguous = True
                detected_fmt = "MDY"
                amb_samples = [raw for a, b, raw in slash_pairs if a <= 12 and b <= 12 and a != b][:5]
                if not amb_samples:
                    amb_samples = [raw for _, _, raw in slash_pairs[:5]]
        return {
            "inferredType": "date",
            "ambiguousDate": ambiguous,
            "detectedDateFormat": detected_fmt,
            "ambiguousSamples": amb_samples,
            "leadingZeroDetected": False,
            "longNumberDetected": False,
            "sampleValues": sample[:5],
        }

    # Percent check
    pct_with_sign = sum(1 for v in sample if v.endswith("%") and parse_percent_str(v)[0])
    if pct_with_sign / len(sample) >= 0.8:
        return {
            "inferredType": "percent",
            "ambiguousDate": False,
            "detectedDateFormat": "auto",
            "ambiguousSamples": [],
            "leadingZeroDetected": False,
            "longNumberDetected": False,
            "sampleValues": sample[:5],
        }

    # Numeric / currency / integer check
    num_ok = 0
    currency_hits = 0
    int_ok = 0
    for v in sample:
        ok, num, had_cur = parse_number_str(v, allow_currency=True)
        if ok and num is not None:
            num_ok += 1
            if had_cur:
                currency_hits += 1
            if not had_cur and float(num).is_integer() and "." not in v:
                int_ok += 1

    if num_ok / len(sample) >= 0.80:
        if name_is_id and currency_hits == 0 and int_ok == num_ok:
            inferred = "id"
        elif currency_hits > 0:
            inferred = "currency"
        elif int_ok == num_ok:
            inferred = "integer"
        else:
            inferred = "number"
        return {
            "inferredType": inferred,
            "ambiguousDate": False,
            "detectedDateFormat": "auto",
            "ambiguousSamples": [],
            "leadingZeroDetected": False,
            "longNumberDetected": False,
            "sampleValues": sample[:5],
        }

    if name_is_id:
        return {
            "inferredType": "id",
            "ambiguousDate": False,
            "detectedDateFormat": "auto",
            "ambiguousSamples": [],
            "leadingZeroDetected": False,
            "longNumberDetected": False,
            "sampleValues": sample[:5],
        }

    return {
        "inferredType": "text",
        "ambiguousDate": False,
        "detectedDateFormat": "auto",
        "ambiguousSamples": [],
        "leadingZeroDetected": False,
        "longNumberDetected": False,
        "sampleValues": sample[:5],
    }


def build_sheet_inspection(name: str, rows: list[list[str]], uncached_formulas: int, uncached_samples: list[str], merged_cells: list[str], header_override: int | None = None) -> dict[str, Any]:
    total_rows = len(rows)
    col_count = len(rows[0]) if rows else 0
    guessed_header, multi_row = guess_header_row(rows)
    header_row = header_override if (header_override is not None and 0 <= header_override < max(1, total_rows)) else guessed_header

    # Check if merged cells overlap top 5 rows
    top_merged = []
    for ref in merged_cells:
        m = re.match(r"^[A-Z]+(\d+):", ref)
        if m and int(m.group(1)) <= 5:
            top_merged.append(ref)
    if top_merged:
        multi_row = True

    data_rows = rows[header_row + 1 :] if total_rows > header_row else []
    header_vals = rows[header_row] if total_rows > header_row else []

    columns: list[dict[str, Any]] = []
    seen_names: Counter[str] = Counter()
    for idx in range(col_count):
        raw_name = header_vals[idx].strip() if idx < len(header_vals) else ""
        if not raw_name:
            raw_name = f"Column {idx + 1}"
        seen_names[raw_name] += 1
        disp_name = raw_name if seen_names[raw_name] == 1 else f"{raw_name} ({seen_names[raw_name]})"
        col_vals = [r[idx] if idx < len(r) else "" for r in data_rows[:INFER_SAMPLE_ROWS]]
        inf = infer_column(disp_name, col_vals)
        columns.append({
            "index": idx,
            "originalName": disp_name,
            **inf,
        })

    warnings: list[dict[str, Any]] = []
    if total_rows == 0 or len(data_rows) == 0:
        warnings.append({"code": "empty_sheet", "count": 0})
    if uncached_formulas > 0:
        warnings.append({"code": "uncached_formulas", "count": uncached_formulas, "samples": uncached_samples})
    if merged_cells:
        warnings.append({"code": "merged_cells", "count": len(merged_cells), "samples": merged_cells[:8]})
    if multi_row:
        warnings.append({"code": "multi_row_header", "count": 1})
    for c in columns:
        if c["ambiguousDate"]:
            warnings.append({"code": "ambiguous_date", "column": c["originalName"], "samples": c["ambiguousSamples"]})

    return {
        "name": name,
        "totalRows": total_rows,
        "dataRows": len(data_rows),
        "columnCount": col_count,
        "headerRow": header_row,
        "selected": True,
        "columns": columns,
        "previewRows": rows[:PREVIEW_ROWS],
        "warnings": warnings,
    }


def cmd_inspect(args: argparse.Namespace) -> None:
    path = Path(args.input)
    ext = check_file_basics(path)
    out: dict[str, Any] = {
        "fileName": path.name,
        "format": ext.lstrip("."),
        "fileBytes": path.stat().st_size,
        "encoding": None,
        "delimiter": None,
        "limits": {
            "maxFileBytes": MAX_FILE_BYTES,
            "maxSheets": MAX_SHEETS,
            "maxRows": MAX_ROWS,
            "maxCols": MAX_COLS,
            "maxCells": MAX_CELLS,
        },
        "warnings": [],
        "sheets": [],
    }
    if ext in (".csv", ".tsv"):
        rows, enc, delim = read_csv_rows(path, args.encoding, args.delimiter)
        out["encoding"] = enc
        out["delimiter"] = delim
        if len(rows) > MAX_ROWS:
            raise ToolError("too_many_rows", f"File has {len(rows):,} rows, exceeding the limit of {MAX_ROWS:,}.", {"rows": len(rows), "maxRows": MAX_ROWS})
        if rows and len(rows) * len(rows[0]) > MAX_CELLS:
            raise ToolError("too_many_cells", f"File exceeds the limit of {MAX_CELLS:,} cells.")
        sheet_info = build_sheet_inspection("Sheet1", rows, 0, [], [], args.header_row)
        out["sheets"].append(sheet_info)
    else:
        sheets, sec = read_xlsx_sheets(path)
        if sec.get("hasExternalLinks"):
            out["warnings"].append({"code": "external_links_ignored"})
        for s in sheets:
            sheet_info = build_sheet_inspection(
                s["name"], s["rows"], s["uncachedFormulas"], s["uncachedFormulaSamples"], s["mergedCells"], args.header_row
            )
            out["sheets"].append(sheet_info)
    write_json(args.output, out)


def convert_cell(raw: str, col_type: str, date_format: str) -> tuple[Any, bool]:
    """Convert raw string to typed value for SQLite/CSV. Returns (value, failed)."""
    s = raw.strip()
    if s == "" or (col_type != "text" and col_type != "id" and s.lower() in MISSING_STRINGS):
        return None, False

    if col_type in ("id", "text"):
        return s, False

    if col_type == "integer":
        ok, v, _ = parse_number_str(s, allow_currency=False)
        if not ok or v is None or not float(v).is_integer():
            return None, True
        return int(v), False

    if col_type in ("number", "currency"):
        ok, v, _ = parse_number_str(s, allow_currency=True)
        if not ok or v is None:
            return None, True
        return float(v), False

    if col_type == "percent":
        ok, v = parse_percent_str(s)
        if not ok or v is None:
            return None, True
        return float(v), False

    if col_type == "date":
        ok, iso = parse_date_str(s, date_format)
        if not ok or iso is None:
            return None, True
        return iso, False

    if col_type == "boolean":
        low = s.lower()
        if low in BOOL_TRUE:
            return 1, False
        if low in BOOL_FALSE:
            return 0, False
        return None, True

    return s, False


def sqlite_type_for(col_type: str) -> str:
    if col_type in ("integer", "boolean"):
        return "INTEGER"
    if col_type in ("number", "currency", "percent"):
        return "REAL"
    return "TEXT"


def cmd_ingest(args: argparse.Namespace) -> None:
    path = Path(args.input)
    ext = check_file_basics(path)
    out_dir = Path(args.out_dir)
    sheets_dir = out_dir / "sheets"
    sheets_dir.mkdir(parents=True, exist_ok=True)
    config = json.loads(Path(args.config).read_text(encoding="utf-8"))

    raw_sheets: dict[str, dict[str, Any]] = {}
    file_warnings: list[dict[str, Any]] = []
    if ext in (".csv", ".tsv"):
        rows, enc, delim = read_csv_rows(path, config.get("encoding"), config.get("delimiter"))
        raw_sheets["Sheet1"] = {"name": "Sheet1", "rows": rows, "uncachedFormulas": 0, "uncachedFormulaSamples": [], "mergedCells": []}
    else:
        sheets, sec = read_xlsx_sheets(path)
        if sec.get("hasExternalLinks"):
            file_warnings.append({"code": "external_links_ignored"})
        for s in sheets:
            raw_sheets[s["name"]] = s

    selected_cfg = [s for s in config.get("sheets", []) if s.get("selected", True)]
    if not selected_cfg:
        raise ToolError("no_sheets_selected", "At least one sheet must be selected for analysis.")
    if len(selected_cfg) > MAX_SHEETS:
        raise ToolError("too_many_sheets", f"Selected {len(selected_cfg)} sheets, exceeding limit of {MAX_SHEETS}.")

    db_path = out_dir / "data.db"
    if db_path.exists():
        db_path.unlink()

    conn = sqlite3.connect(str(db_path))
    schema_tables: list[dict[str, Any]] = []
    total_cells = 0

    try:
        for t_idx, sc in enumerate(selected_cfg, start=1):
            sname = sc["name"]
            if sname not in raw_sheets:
                raise ToolError("sheet_not_found", f"Sheet '{sname}' not found in file.")
            rs = raw_sheets[sname]
            all_rows: list[list[str]] = rs["rows"]
            header_row = int(sc.get("headerRow", 0))
            if header_row < 0:
                header_row = 0
            data_rows = all_rows[header_row + 1 :] if len(all_rows) > header_row else []
            if len(data_rows) > MAX_ROWS:
                raise ToolError("too_many_rows", f"Sheet '{sname}' has {len(data_rows):,} rows, exceeding limit of {MAX_ROWS:,}.", {"sheet": sname, "rows": len(data_rows), "maxRows": MAX_ROWS})

            col_count = len(all_rows[0]) if all_rows else 0
            if col_count > MAX_COLS:
                raise ToolError("too_many_columns", f"Sheet '{sname}' has {col_count} columns, exceeding limit of {MAX_COLS}.", {"sheet": sname, "columns": col_count, "maxColumns": MAX_COLS})

            total_cells += len(data_rows) * col_count
            if total_cells > MAX_CELLS:
                raise ToolError("too_many_cells", f"Selected sheets exceed the limit of {MAX_CELLS:,} cells.", {"cells": total_cells, "maxCells": MAX_CELLS})

            header_vals = all_rows[header_row] if len(all_rows) > header_row else []
            cfg_cols = {int(c["index"]): c for c in sc.get("columns", [])}
            internal_table = f"t{t_idx}"

            col_meta: list[dict[str, Any]] = []
            seen_names: Counter[str] = Counter()
            for c_idx in range(col_count):
                cc = cfg_cols.get(c_idx, {})
                raw_name = str(cc.get("originalName") or (header_vals[c_idx].strip() if c_idx < len(header_vals) else "") or f"Column {c_idx + 1}").strip()
                seen_names[raw_name] += 1
                orig_name = raw_name if seen_names[raw_name] == 1 else f"{raw_name} ({seen_names[raw_name]})"
                col_type = str(cc.get("type") or cc.get("inferredType") or "text")
                if col_type not in VALID_COL_TYPES:
                    col_type = "text"
                date_fmt = str(cc.get("dateFormat") or cc.get("detectedDateFormat") or "auto")
                if date_fmt not in VALID_DATE_FORMATS:
                    date_fmt = "auto"
                col_meta.append({
                    "index": c_idx,
                    "internalName": f"c{c_idx + 1}",
                    "originalName": orig_name,
                    "type": col_type,
                    "sqlType": sqlite_type_for(col_type),
                    "dateFormat": date_fmt if col_type == "date" else None,
                    "coercionFailures": 0,
                    "coercionSamples": [],
                })

            # Create SQLite table even if empty (if 0 columns, create placeholder dummy column? No: skip table creation only if 0 cols)
            csv_path = sheets_dir / f"{internal_table}.csv"
            if col_meta:
                cols_ddl = ", ".join(f'"{c["internalName"]}" {c["sqlType"]}' for c in col_meta)
                conn.execute(f'CREATE TABLE "{internal_table}" ({cols_ddl})')
                placeholders = ", ".join("?" for _ in col_meta)
                insert_sql = f'INSERT INTO "{internal_table}" VALUES ({placeholders})'

                converted_batch: list[tuple[Any, ...]] = []
                with open(csv_path, "w", encoding="utf-8", newline="") as f_csv:
                    writer = csv.writer(f_csv)
                    writer.writerow([c["internalName"] for c in col_meta])
                    for r_num, row in enumerate(data_rows, start=header_row + 2):
                        vals: list[Any] = []
                        for c in col_meta:
                            raw_val = row[c["index"]] if c["index"] < len(row) else ""
                            val, failed = convert_cell(raw_val, c["type"], c["dateFormat"] or "auto")
                            if failed:
                                c["coercionFailures"] += 1
                                if len(c["coercionSamples"]) < 5:
                                    c["coercionSamples"].append({"row": r_num, "value": raw_val[:80]})
                            vals.append(val)
                        writer.writerow(["" if v is None else v for v in vals])
                        converted_batch.append(tuple(vals))
                        if len(converted_batch) >= 2000:
                            conn.executemany(insert_sql, converted_batch)
                            converted_batch.clear()
                    if converted_batch:
                        conn.executemany(insert_sql, converted_batch)
            else:
                # 0-column empty sheet
                csv_path.write_text("", encoding="utf-8")

            table_warnings: list[dict[str, Any]] = []
            if rs["uncachedFormulas"] > 0:
                table_warnings.append({"code": "uncached_formulas", "count": rs["uncachedFormulas"], "samples": rs["uncachedFormulaSamples"]})
            if rs["mergedCells"]:
                table_warnings.append({"code": "merged_cells", "count": len(rs["mergedCells"]), "samples": rs["mergedCells"][:8]})

            schema_tables.append({
                "internalName": internal_table,
                "originalName": sname,
                "csvFile": f"sheets/{internal_table}.csv",
                "headerRow": header_row,
                "rowCount": len(data_rows),
                "columnCount": len(col_meta),
                "columns": col_meta,
                "warnings": table_warnings,
            })

        conn.commit()
    finally:
        conn.close()

    schema = {
        "fileName": path.name,
        "tables": schema_tables,
        "warnings": file_warnings,
    }
    write_json(out_dir / "schema.json", schema)


def load_module(name: str, file_path: Path):
    spec = importlib.util.spec_from_file_location(name, str(file_path))
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Could not load upstream module {file_path}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def cmd_profile(args: argparse.Namespace) -> None:
    analysis_dir = Path(args.analysis_dir)
    skills_dir = Path(args.skills_dir)
    schema = json.loads((analysis_dir / "schema.json").read_text(encoding="utf-8"))

    # Import upstream functions directly from the copied skills
    null_profiler = load_module("null_profiler", skills_dir / "programmatic-eda/scripts/null_profiler.py")
    outlier_detector = load_module("outlier_detector", skills_dir / "programmatic-eda/scripts/outlier_detector.py")
    correlation_explorer = load_module("correlation_explorer", skills_dir / "programmatic-eda/scripts/correlation_explorer.py")
    duplicate_finder = load_module("duplicate_finder", skills_dir / "data-quality-audit/scripts/duplicate_finder.py")

    tables_profile: list[dict[str, Any]] = []
    all_issues: list[dict[str, Any]] = []

    for tbl in schema.get("tables", []):
        t_internal = tbl["internalName"]
        t_orig = tbl["originalName"]
        csv_path = analysis_dir / tbl["csvFile"]
        cols_meta: list[dict[str, Any]] = tbl.get("columns", [])

        if not cols_meta or tbl["rowCount"] == 0:
            # Handle empty table cleanly
            empty_cols = [
                {
                    "internalName": c["internalName"],
                    "originalName": c["originalName"],
                    "type": c["type"],
                    "nonNullCount": 0,
                    "nullCount": 0,
                    "nullPct": 0.0,
                    "nullStatus": "OK",
                    "allNull": True,
                    "uniqueCount": 0,
                    "isConstant": False,
                    "coercionFailures": c.get("coercionFailures", 0),
                    "coercionSamples": c.get("coercionSamples", []),
                }
                for c in cols_meta
            ]
            all_issues.append({"severity": "high", "code": "empty_table", "table": t_internal, "tableOriginal": t_orig})
            tables_profile.append({
                "internalName": t_internal,
                "originalName": t_orig,
                "rowCount": 0,
                "columnCount": len(cols_meta),
                "emptyTable": True,
                "duplicates": {"fullRowDuplicates": 0, "fullRowDuplicatePct": 0.0, "status": "PASS", "keyResults": []},
                "columns": empty_cols,
                "correlations": {"columns": [], "matrix": [], "strongPairs": [], "note": "correlation_not_causation"},
                "warnings": tbl.get("warnings", []),
            })
            continue

        # Load standardized CSV keeping id/text/date strictly as string so leading zeros are never lost
        dtype_map: dict[str, Any] = {}
        for c in cols_meta:
            if c["type"] in ("id", "text", "date"):
                dtype_map[c["internalName"]] = "object"
        df = pd.read_csv(csv_path, dtype=dtype_map, keep_default_na=True, na_values=[""])

        # Enforce numeric dtype on numeric columns and count infinities
        inf_counts: dict[str, int] = {}
        numeric_analysis_cols: list[str] = []
        id_cols: list[str] = []
        for c in cols_meta:
            cn = c["internalName"]
            if cn not in df.columns:
                continue
            if c["type"] == "id":
                id_cols.append(cn)
            elif c["type"] in NUMERIC_TYPES:
                s_num = pd.to_numeric(df[cn], errors="coerce")
                inf_mask = np.isinf(s_num.to_numpy(dtype="float64", na_value=np.nan))
                inf_counts[cn] = int(inf_mask.sum())
                df[cn] = s_num.replace([np.inf, -np.inf], np.nan)
                numeric_analysis_cols.append(cn)

        # 1. Null profiling via upstream programmatic-eda/scripts/null_profiler.py
        null_df = null_profiler.profile_nulls(df, warn_pct=5.0, fail_pct=30.0)

        # 2. Duplicate detection via upstream data-quality-audit/scripts/duplicate_finder.py
        key_arg = [[k] for k in id_cols] if id_cols else None
        dup_res = duplicate_finder.find_duplicates(df, key_cols=key_arg)
        if dup_res["full_row_duplicates"] > 0:
            sev = "high" if dup_res["full_row_duplicate_pct"] > 1.0 else "medium"
            all_issues.append({
                "severity": sev,
                "code": "duplicate_rows",
                "table": t_internal,
                "tableOriginal": t_orig,
                "count": dup_res["full_row_duplicates"],
                "pct": dup_res["full_row_duplicate_pct"],
            })

        # 3. Outliers via upstream programmatic-eda/scripts/outlier_detector.py (EXCLUDING id columns!)
        num_df = df[numeric_analysis_cols] if numeric_analysis_cols else pd.DataFrame(index=df.index)
        outlier_df = outlier_detector.detect_outliers(num_df, method="both", k=1.5, z_thresh=3.0)
        outlier_map = {row["column"]: row.to_dict() for _, row in outlier_df.iterrows()} if not outlier_df.empty else {}

        # 4. Per-column detailed stats
        col_profiles: list[dict[str, Any]] = []
        for c in cols_meta:
            cn = c["internalName"]
            s = df[cn]
            non_null = int(s.notna().sum())
            null_count = int(null_df.loc[cn, "null_count"]) if cn in null_df.index else int(s.isna().sum())
            null_pct = float(null_df.loc[cn, "null_pct"]) if cn in null_df.index else 0.0
            null_status = str(null_df.loc[cn, "status"]) if cn in null_df.index else "OK"
            unique_count = int(s.dropna().nunique())
            all_null = non_null == 0
            is_constant = non_null > 0 and unique_count == 1

            entry: dict[str, Any] = {
                "internalName": cn,
                "originalName": c["originalName"],
                "type": c["type"],
                "nonNullCount": non_null,
                "nullCount": null_count,
                "nullPct": null_pct,
                "nullStatus": null_status,
                "allNull": all_null,
                "uniqueCount": unique_count,
                "isConstant": is_constant,
                "coercionFailures": c.get("coercionFailures", 0),
                "coercionSamples": c.get("coercionSamples", []),
            }

            # Issue flagging
            if all_null:
                all_issues.append({"severity": "high", "code": "all_null_column", "table": t_internal, "tableOriginal": t_orig, "column": cn, "columnOriginal": c["originalName"]})
            elif null_status == "FAIL":
                all_issues.append({"severity": "high", "code": "high_null_rate", "table": t_internal, "tableOriginal": t_orig, "column": cn, "columnOriginal": c["originalName"], "pct": null_pct, "count": null_count})
            elif null_status == "WARN":
                all_issues.append({"severity": "medium", "code": "moderate_null_rate", "table": t_internal, "tableOriginal": t_orig, "column": cn, "columnOriginal": c["originalName"], "pct": null_pct, "count": null_count})
            elif null_count > 0:
                all_issues.append({"severity": "low", "code": "some_nulls", "table": t_internal, "tableOriginal": t_orig, "column": cn, "columnOriginal": c["originalName"], "pct": null_pct, "count": null_count})

            if c.get("coercionFailures", 0) > 0:
                all_issues.append({"severity": "high", "code": "coercion_failures", "table": t_internal, "tableOriginal": t_orig, "column": cn, "columnOriginal": c["originalName"], "count": c["coercionFailures"]})

            if is_constant and len(df) > 1:
                all_issues.append({"severity": "low", "code": "constant_column", "table": t_internal, "tableOriginal": t_orig, "column": cn, "columnOriginal": c["originalName"]})

            if c["type"] in NUMERIC_TYPES:
                clean_s = s.dropna()
                entry["infCount"] = inf_counts.get(cn, 0)
                if not clean_s.empty:
                    q05, q25, q50, q75, q95 = [float(clean_s.quantile(q)) for q in (0.05, 0.25, 0.50, 0.75, 0.95)]
                    std_val = float(clean_s.std(ddof=1)) if len(clean_s) > 1 else 0.0
                    skew_val = float(clean_s.skew()) if len(clean_s) > 2 and std_val > 0 else None
                    kurt_val = float(clean_s.kurt()) if len(clean_s) > 3 and std_val > 0 else None
                    entry["stats"] = {
                        "min": float(clean_s.min()),
                        "max": float(clean_s.max()),
                        "mean": float(clean_s.mean()),
                        "median": q50,
                        "std": std_val,
                        "p05": q05,
                        "p25": q25,
                        "p75": q75,
                        "p95": q95,
                        "skew": round(skew_val, 4) if skew_val is not None and math.isfinite(skew_val) else None,
                        "kurt": round(kurt_val, 4) if kurt_val is not None and math.isfinite(kurt_val) else None,
                    }
                    # Histogram bins
                    s_min, s_max = float(clean_s.min()), float(clean_s.max())
                    if s_min < s_max:
                        counts, edges = np.histogram(clean_s.to_numpy(dtype="float64"), bins=min(10, max(2, unique_count)))
                        entry["histogram"] = [
                            {"left": float(edges[i]), "right": float(edges[i + 1]), "count": int(counts[i])}
                            for i in range(len(counts))
                        ]
                    else:
                        entry["histogram"] = []

                    # Outlier info from upstream detector
                    out_row = outlier_map.get(cn)
                    iqr = q75 - q25
                    lower_fence = q25 - 1.5 * iqr
                    upper_fence = q75 + 1.5 * iqr
                    iqr_mask = outlier_detector.detect_iqr(clean_s, 1.5)
                    z_mask = outlier_detector.detect_zscore(clean_s, 3.0)
                    comb_mask = iqr_mask | z_mask
                    out_samples = [float(v) for v in clean_s[comb_mask].head(8).tolist()]
                    out_count = int(out_row["outlier_count"]) if out_row else int(comb_mask.sum())
                    out_pct = float(out_row["outlier_pct"]) if out_row else round(float(comb_mask.mean()) * 100, 2)
                    entry["outliers"] = {
                        "iqrCount": int(out_row["iqr_outliers"]) if out_row else int(iqr_mask.sum()),
                        "zscoreCount": int(out_row["zscore_outliers"]) if out_row else int(z_mask.sum()),
                        "combinedCount": out_count,
                        "outlierPct": out_pct,
                        "lowerFence": float(lower_fence),
                        "upperFence": float(upper_fence),
                        "sampleValues": out_samples,
                        "note": "review_only_not_error",
                    }
                    if out_count > 0:
                        all_issues.append({
                            "severity": "medium",
                            "code": "outliers_worth_review",
                            "table": t_internal,
                            "tableOriginal": t_orig,
                            "column": cn,
                            "columnOriginal": c["originalName"],
                            "count": out_count,
                            "pct": out_pct,
                        })
                else:
                    entry["stats"] = None
                    entry["histogram"] = []
                    entry["outliers"] = None
            elif c["type"] == "date":
                clean_dates = sorted(str(v) for v in s.dropna().tolist())
                if clean_dates:
                    min_d, max_d = clean_dates[0], clean_dates[-1]
                    span_days = None
                    try:
                        d1 = dt.date.fromisoformat(min_d[:10])
                        d2 = dt.date.fromisoformat(max_d[:10])
                        span_days = (d2 - d1).days
                    except Exception:
                        pass
                    entry["dateRange"] = {"min": min_d, "max": max_d, "spanDays": span_days}
                else:
                    entry["dateRange"] = None
            else:
                # text / id / boolean
                vc = s.dropna().astype(str).value_counts().head(10)
                entry["topValues"] = [{"value": str(k), "count": int(v)} for k, v in vc.items()]
                if non_null > 0:
                    lens = s.dropna().astype(str).str.len()
                    entry["minLength"] = int(lens.min())
                    entry["maxLength"] = int(lens.max())

            col_profiles.append(entry)

        # 5. Correlation matrix on non-ID, non-constant numeric columns via upstream correlation_explorer.py
        corr_cols = [
            cn for cn in numeric_analysis_cols
            if df[cn].dropna().nunique() > 1 and df[cn].notna().sum() >= 3
        ]
        corr_info: dict[str, Any] = {"columns": [], "matrix": [], "strongPairs": [], "note": "correlation_not_causation"}
        if len(corr_cols) >= 2:
            corr_df = df[corr_cols].corr(method="pearson")
            strong_df = correlation_explorer.find_strong_pairs(corr_df, threshold=0.7)
            col_orig_map = {c["internalName"]: c["originalName"] for c in cols_meta}
            corr_info = {
                "columns": [{"internalName": cn, "originalName": col_orig_map.get(cn, cn)} for cn in corr_cols],
                "matrix": [
                    [round(float(corr_df.iloc[i, j]), 4) if pd.notna(corr_df.iloc[i, j]) else None for j in range(len(corr_cols))]
                    for i in range(len(corr_cols))
                ],
                "strongPairs": [
                    {
                        "colA": str(r["col_a"]),
                        "colAOriginal": col_orig_map.get(str(r["col_a"]), str(r["col_a"])),
                        "colB": str(r["col_b"]),
                        "colBOriginal": col_orig_map.get(str(r["col_b"]), str(r["col_b"])),
                        "correlation": float(r["correlation"]),
                    }
                    for _, r in strong_df.iterrows()
                ],
                "note": "correlation_not_causation",
            }

        for w in tbl.get("warnings", []):
            if w.get("code") == "uncached_formulas":
                all_issues.append({"severity": "high", "code": "uncached_formulas", "table": t_internal, "tableOriginal": t_orig, "count": w.get("count", 0)})
            elif w.get("code") == "merged_cells":
                all_issues.append({"severity": "medium", "code": "merged_cells", "table": t_internal, "tableOriginal": t_orig, "count": w.get("count", 0)})

        tables_profile.append({
            "internalName": t_internal,
            "originalName": t_orig,
            "rowCount": int(len(df)),
            "columnCount": len(cols_meta),
            "emptyTable": False,
            "duplicates": {
                "fullRowDuplicates": dup_res["full_row_duplicates"],
                "fullRowDuplicatePct": dup_res["full_row_duplicate_pct"],
                "status": dup_res["full_row_status"],
                "keyResults": dup_res["key_results"],
            },
            "columns": col_profiles,
            "correlations": corr_info,
            "warnings": tbl.get("warnings", []),
        })

    sev_rank = {"high": 0, "medium": 1, "low": 2}
    all_issues.sort(key=lambda x: (sev_rank.get(x.get("severity", "low"), 3), -float(x.get("pct", 0) or 0), -int(x.get("count", 0) or 0)))

    profile = {
        "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "fileName": schema.get("fileName", ""),
        "tableCount": len(tables_profile),
        "totalRows": sum(t["rowCount"] for t in tables_profile),
        "issues": all_issues,
        "tables": tables_profile,
    }
    write_json(args.output, profile)


def main() -> None:
    parser = argparse.ArgumentParser(description="Table Analysis Python engine")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_ins = sub.add_parser("inspect")
    p_ins.add_argument("--input", required=True)
    p_ins.add_argument("--output", required=True)
    p_ins.add_argument("--encoding", default=None)
    p_ins.add_argument("--delimiter", default=None)
    p_ins.add_argument("--header-row", type=int, default=None)

    p_ing = sub.add_parser("ingest")
    p_ing.add_argument("--input", required=True)
    p_ing.add_argument("--config", required=True)
    p_ing.add_argument("--out-dir", required=True)

    p_pro = sub.add_parser("profile")
    p_pro.add_argument("--analysis-dir", required=True)
    p_pro.add_argument("--output", required=True)
    p_pro.add_argument("--skills-dir", required=True)

    args = parser.parse_args()
    try:
        if args.cmd == "inspect":
            cmd_inspect(args)
        elif args.cmd == "ingest":
            cmd_ingest(args)
        elif args.cmd == "profile":
            cmd_profile(args)
    except ToolError as err:
        sys.stderr.write(json.dumps({"ok": False, "code": err.code, "error": err.message, "detail": err.detail}, ensure_ascii=False) + "\n")
        sys.exit(2)
    except Exception as exc:
        sys.stderr.write(json.dumps({"ok": False, "code": "python_error", "error": str(exc)}, ensure_ascii=False) + "\n")
        sys.exit(1)


if __name__ == "__main__":
    main()
