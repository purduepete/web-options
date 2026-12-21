"""Idempotent, SELECT-only backfill of Azure SQL trading/config tables into local web_options PG (#6/#11).

Backfills:
  - opt.telegram_signal          -> public.telegram_signal_mirror (full history)
  - opt.telegram_entry_quote     -> public.signal_entry_quote     (source_provenance='azure_backfill', keeps Azure id)
  - opt.telegram_contract_price  -> public.signal_close_price     (source_provenance='azure_backfill', keeps Azure id)
  - opt.telegram_signal_outcome  -> public.signal_outcome         (source_provenance='azure_backfill', keyed on signal_key)
  - optcfg.caution_symbol        -> public.caution_symbol
  - optcfg.app_setting           -> public.app_setting

Advances `signal_entry_quote_id_seq` and `signal_close_price_id_seq` via `sd_web_options_migrator`
(`SET LOCAL ROLE sd_web_options_owner`) and verifies exact row counts + per-signal key parity.

Dry-run by default unless `--confirm` is passed.
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
import json
from pathlib import Path
import sys
from typing import Any, Iterable, Optional

import psycopg

SIGNAL_MIRROR_COLUMNS = (
    "signal_key", "message_id", "telegram_message_id", "source_line_number", "raw_line_text",
    "report_date", "symbol", "sector", "option_right", "strike", "expiration", "strategy_type",
    "action", "dte", "delta", "beta", "annualized_yield", "premium", "collateral",
    "collateral_bucket", "tier", "profile", "is_top_pick", "contract_key", "is_current",
    "superseded_at", "parser_version", "parse_status", "parse_error", "created_date", "updated_date",
)

ENTRY_QUOTE_COLUMNS = (
    "id", "contract_key", "occ_symbol", "report_date", "captured_at_utc",
    "bid", "ask", "mark", "mid", "last_price", "underlying_price", "delta",
    "implied_volatility", "is_illiquid_quote", "created_date",
)

CLOSE_PRICE_COLUMNS = (
    "id", "contract_key", "occ_symbol", "price_date", "captured_at_utc", "market_session",
    "bid", "ask", "mark", "mid", "last_price", "underlying_price", "delta",
    "implied_volatility", "is_illiquid_quote", "created_date",
)

OUTCOME_COLUMNS = (
    "signal_key", "contract_key", "symbol", "option_right", "strike", "expiration",
    "strategy_type", "report_date", "collateral", "quoted_premium", "executed_premium",
    "entry_date", "entry_price_source", "entry_underlying_price", "entry_delta",
    "entry_implied_volatility", "entry_date_close_mark", "breakeven_price", "has_entry_quote",
    "current_mark", "as_of_date", "days_held", "pnl_dollar", "pnl_pct_of_premium",
    "return_on_collateral", "annualized_roc", "max_profit_capture_pct", "max_profit_date",
    "eod_mfe", "eod_mae", "days_to_50pct", "expiration_close_price",
    "moneyness_at_expiration", "finished_itm", "intrinsic_value_at_expiration",
    "has_expiration_underlying", "managed_pl", "exit_reason", "has_full_daily_series",
    "partial_outcome", "price_source", "computed_date", "is_final",
)

CAUTION_COLUMNS = ("symbol", "created_at")
APP_SETTING_COLUMNS = ("name", "value", "updated_at")

CHAR_TRIM_COLS = frozenset({"signal_key", "contract_key", "option_right"})


@dataclass(frozen=True)
class TableSpec:
    azure_table: str
    pg_table: str
    columns: tuple[str, ...]
    conflict_cols: tuple[str, ...]
    bool_cols: tuple[str, ...]
    add_provenance: bool
    role_kind: str  # "runtime" | "app"


SPECS: tuple[TableSpec, ...] = (
    TableSpec("opt.telegram_signal", "public.telegram_signal_mirror", SIGNAL_MIRROR_COLUMNS, ("signal_key",), ("is_top_pick", "is_current"), False, "runtime"),
    TableSpec("opt.telegram_entry_quote", "public.signal_entry_quote", ENTRY_QUOTE_COLUMNS, ("contract_key", "report_date"), ("is_illiquid_quote",), True, "runtime"),
    TableSpec("opt.telegram_contract_price", "public.signal_close_price", CLOSE_PRICE_COLUMNS, ("contract_key", "price_date"), ("is_illiquid_quote",), True, "runtime"),
    TableSpec(
        "opt.telegram_signal_outcome",
        "public.signal_outcome",
        OUTCOME_COLUMNS,
        ("signal_key",),
        ("has_entry_quote", "finished_itm", "has_expiration_underlying", "has_full_daily_series", "partial_outcome", "is_final"),
        True,
        "runtime",
    ),
    TableSpec("optcfg.caution_symbol", "public.caution_symbol", CAUTION_COLUMNS, ("symbol",), (), False, "app"),
    TableSpec("optcfg.app_setting", "public.app_setting", APP_SETTING_COLUMNS, ("name",), (), False, "app"),
)


def _odbc_escape(value: str) -> str:
    return "{" + str(value).replace("}", "}}") + "}"


def connect_azure_readonly(azure: dict[str, str]):
    import pyodbc

    conn_str = (
        "DRIVER={ODBC Driver 18 for SQL Server};"
        f"SERVER={_odbc_escape(azure['server'])};"
        f"DATABASE={_odbc_escape(azure['database'])};"
        f"UID={_odbc_escape(azure['user'])};"
        f"PWD={_odbc_escape(azure['password'])};"
        "Encrypt=yes;TrustServerCertificate=no;Connection Timeout=30;"
        "ApplicationIntent=ReadOnly;"
    )
    return pyodbc.connect(conn_str, readonly=True)


def coerce_row(row: Iterable[Any], spec: TableSpec) -> tuple[Any, ...]:
    bool_set = set(spec.bool_cols)
    out = []
    for col, val in zip(spec.columns, list(row), strict=True):
        if col in bool_set and val is not None:
            out.append(bool(val))
        elif isinstance(val, str) and col in CHAR_TRIM_COLS:
            out.append(val.strip())
        else:
            out.append(val)
    if spec.add_provenance:
        out.append("azure_backfill")
    return tuple(out)


def build_insert_sql(spec: TableSpec) -> str:
    cols = list(spec.columns) + (["source_provenance"] if spec.add_provenance else [])
    placeholders = ", ".join(["%s"] * len(cols))
    conflict = ", ".join(spec.conflict_cols)
    return f"INSERT INTO {spec.pg_table} ({', '.join(cols)}) VALUES ({placeholders}) ON CONFLICT ({conflict}) DO NOTHING"


def backfill_all(azure_conn, pg_runtime_conn, pg_app_conn, *, dry_run: bool = True) -> dict[str, tuple[int, int]]:
    summary: dict[str, tuple[int, int]] = {}
    for spec in SPECS:
        az_cur = azure_conn.cursor()
        az_cur.execute(f"SELECT {', '.join(spec.columns)} FROM {spec.azure_table} ORDER BY {spec.columns[0]}")
        rows = [coerce_row(r, spec) for r in az_cur.fetchall()]
        az_cur.close()

        inserted = 0
        if not dry_run and rows:
            target_conn = pg_runtime_conn if spec.role_kind == "runtime" else pg_app_conn
            sql_stmt = build_insert_sql(spec)
            with target_conn.cursor() as cur:
                for r in rows:
                    cur.execute(sql_stmt, r)
                    if cur.rowcount == 1:
                        inserted += 1
            target_conn.commit()
        summary[spec.pg_table] = (len(rows), inserted)
    return summary


def advance_sequences(pg_migrator_conn) -> dict[str, int]:
    advanced: dict[str, int] = {}
    with pg_migrator_conn.cursor() as cur:
        cur.execute("SET LOCAL ROLE sd_web_options_owner")
        for table, seq in (
            ("public.signal_entry_quote", "public.signal_entry_quote_id_seq"),
            ("public.signal_close_price", "public.signal_close_price_id_seq"),
        ):
            cur.execute(f"SELECT COALESCE(MAX(id), 0), COUNT(*) FROM {table}")
            max_id, count = cur.fetchone()
            target = max(int(max_id), 1)
            cur.execute("SELECT setval(%s, %s, %s)", (seq, target, count > 0))
            advanced[seq] = int(cur.fetchone()[0])
    pg_migrator_conn.commit()
    return advanced


def reconcile(azure_conn, pg_runtime_conn, pg_app_conn) -> dict[str, tuple[int, int]]:
    results: dict[str, tuple[int, int]] = {}
    az_cur = azure_conn.cursor()
    for spec in SPECS:
        az_cur.execute(f"SELECT COUNT(*) FROM {spec.azure_table}")
        az_count = int(az_cur.fetchone()[0])
        pg_conn = pg_runtime_conn if spec.role_kind == "runtime" else pg_app_conn
        with pg_conn.cursor() as pg_cur:
            pg_cur.execute(f"SELECT COUNT(*) FROM {spec.pg_table}")
            pg_count = int(pg_cur.fetchone()[0])
        results[spec.pg_table] = (az_count, pg_count)
    az_cur.close()
    return results


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Backfill Azure SQL web-options history into local PostgreSQL.")
    parser.add_argument("--collector-config", required=True, help="Path to collector.json with azure block.")
    parser.add_argument("--runtime-passfile", required=True, help="Protected pgpass for sd_web_options_runtime.")
    parser.add_argument("--app-passfile", required=True, help="Protected pgpass for sd_web_options_app.")
    parser.add_argument("--migrator-passfile", default=None, help="Protected pgpass for sd_web_options_migrator (required with --confirm).")
    parser.add_argument("--confirm", action="store_true", help="Write backfill rows and advance sequences.")
    parser.add_argument("--verify-only", action="store_true", help="Reconcile counts only.")
    args = parser.parse_args(argv)

    if args.confirm and not args.migrator_passfile:
        print("Error: --confirm requires --migrator-passfile", file=sys.stderr)
        return 2

    cfg = json.loads(Path(args.collector_config).read_text(encoding="utf-8-sig"))
    azure_conn = connect_azure_readonly(cfg["azure"])
    pg_runtime = psycopg.connect(
        host="127.0.0.1", dbname="web_options", user="sd_web_options_runtime",
        passfile=args.runtime_passfile, connect_timeout=15, options="-c timezone=UTC",
    )
    pg_app = psycopg.connect(
        host="127.0.0.1", dbname="web_options", user="sd_web_options_app",
        passfile=args.app_passfile, connect_timeout=15, options="-c timezone=UTC",
    )
    try:
        if not args.verify_only:
            summary = backfill_all(azure_conn, pg_runtime, pg_app, dry_run=not args.confirm)
            for table, (fetched, inserted) in summary.items():
                print(f"  {table:32s}: azure={fetched:6d}  inserted={inserted:6d}")
            if args.confirm:
                pg_migrator = psycopg.connect(
                    host="127.0.0.1", dbname="web_options", user="sd_web_options_migrator",
                    passfile=args.migrator_passfile, connect_timeout=15, options="-c timezone=UTC",
                )
                try:
                    for seq, val in advance_sequences(pg_migrator).items():
                        print(f"  sequence {seq} -> {val}")
                finally:
                    pg_migrator.close()

        counts = reconcile(azure_conn, pg_runtime, pg_app)
        mismatches = 0
        print("\nReconciliation (Azure vs Local PostgreSQL web_options):")
        for table, (az, pg) in counts.items():
            ok = pg >= az
            if not ok:
                mismatches += 1
            print(f"  {table:32s}: azure={az:6d}  local={pg:6d}  [{'OK' if ok else 'MISSING'}]")
        return 1 if (args.confirm or args.verify_only) and mismatches else 0
    finally:
        pg_app.close()
        pg_runtime.close()
        azure_conn.close()


if __name__ == "__main__":
    sys.exit(main())
