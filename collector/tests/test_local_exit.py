from datetime import date
from decimal import Decimal
from unittest.mock import MagicMock, patch

from collector.backfill_from_azure import SPECS, build_insert_sql, coerce_row
from collector.config import load_config
from collector.outcomes import compute_outcome, is_illiquid_quote, select_close_capture_kinds
from collector.source import discover_local, sync_signals_from_feed


def test_select_close_capture_kinds_respects_holidays_and_early_closes():
    assert select_close_capture_kinds(date(2026, 12, 25)) is None  # Christmas holiday
    assert select_close_capture_kinds(date(2026, 11, 27)) == ("close",)  # Black Friday early close
    assert select_close_capture_kinds(date(2026, 10, 20)) == ("settle", "close")  # Regular trading day


def test_compute_outcome_morning_snapshot_and_expiration_otm():
    sig = {
        "signal_key": "a" * 64,
        "contract_key": "c" * 64,
        "symbol": "PEP",
        "option_right": "P",
        "strike": Decimal("130.00"),
        "expiration": date(2026, 8, 21),
        "strategy_type": "CSP",
        "report_date": date(2026, 7, 20),
        "premium": Decimal("2.10"),
    }
    entry = {
        "mark": Decimal("2.00"),
        "underlying_price": Decimal("140.00"),
        "delta": Decimal("-0.25"),
        "implied_volatility": Decimal("0.31"),
    }
    series = [
        {"price_date": date(2026, 7, 20), "mark": Decimal("1.90"), "underlying_price": Decimal("141.00")},
        {"price_date": date(2026, 7, 25), "mark": Decimal("0.90"), "underlying_price": Decimal("145.00")},
        {"price_date": date(2026, 8, 21), "mark": Decimal("0.05"), "underlying_price": Decimal("148.00")},
    ]
    out = compute_outcome(sig, series, date(2026, 8, 22), entry_quote=entry)
    assert out is not None
    assert out["entry_price_source"] == "morning_snapshot"
    assert out["executed_premium"] == 2.0
    assert out["entry_date_close_mark"] == 1.9
    assert out["days_to_50pct"] == 5
    assert out["is_final"] is True
    assert out["moneyness_at_expiration"] == "OTM"
    assert out["finished_itm"] is False
    assert out["intrinsic_value_at_expiration"] == 0.0
    assert out["exit_reason"] == "expired"


def test_compute_outcome_skips_late_signal_without_morning_quote():
    sig = {
        "signal_key": "a" * 64,
        "contract_key": "c" * 64,
        "symbol": "PEP",
        "option_right": "P",
        "strike": Decimal("130.00"),
        "expiration": date(2026, 8, 21),
        "strategy_type": "CSP",
        "report_date": date(2026, 7, 20),
        "premium": Decimal("2.10"),
    }
    series = [
        {"price_date": date(2026, 7, 22), "mark": Decimal("1.50"), "underlying_price": Decimal("141.00")},
    ]
    assert compute_outcome(sig, series, date(2026, 7, 23), entry_quote=None) is None


def test_illiquid_quote_flag():
    assert is_illiquid_quote(0.80, 1.20, 1.00) is True
    assert is_illiquid_quote(0.95, 1.05, 1.00) is False


def test_sync_signals_from_feed_pages_composite_cursor():
    repo = MagicMock()
    repo.get_feed_cursor.return_value = (None, None)
    pages = [
        {
            "signals": [{"signal_key": "a" * 64}],
            "next_cursor": {"since_ts": "2026-12-20T14:00:00Z", "since_key": "a" * 64},
            "has_more": True,
        },
        {
            "signals": [{"signal_key": "b" * 64}],
            "next_cursor": {"since_ts": "2026-12-20T14:00:00Z", "since_key": "b" * 64},
            "has_more": False,
        },
    ]
    with patch("collector.source._http_get_json", side_effect=pages) as get_json:
        synced = sync_signals_from_feed("http://127.0.0.1:18796", repo)
    assert synced == 2
    assert get_json.call_count == 2
    assert get_json.call_args_list[1].args[2]["since_key"] == "a" * 64
    assert repo.set_feed_cursor.call_count == 2


def test_discover_local_retains_cached_owners_when_open_positions_fails():
    repo = MagicMock()
    repo.get_feed_cursor.return_value = (None, None)
    repo.active_mirror_signals.return_value = []
    repo.recent_portfolio_owners.return_value = [
        {
            "source_id": 42,
            "authenticated_user_id": 3,
            "account_id": 9,
            "is_paper": False,
            "symbol": "AAPL",
            "expiration": date(2027, 1, 15),
            "strike": Decimal("200"),
            "transaction_date": "2026-12-19",
            "contracts": 1,
        }
    ]

    def fake_get(base_url, path, params=None, *, timeout=15):
        if path == "/api/local-feed/tracked-contracts":
            return {
                "contracts": [
                    {
                        "contract_key": "c" * 64,
                        "symbol": "PEP",
                        "option_right": "P",
                        "strike": 130,
                        "expiration": "2027-01-15",
                        "first_seen_date": "2026-12-19",
                    }
                ]
            }
        if path == "/api/local-feed/signals":
            return {"signals": [], "next_cursor": None, "has_more": False}
        raise OSError("open-positions timeout")

    with patch("collector.source._http_get_json", side_effect=fake_get):
        rows, owners_stale = discover_local("http://127.0.0.1:18796", date(2026, 12, 20), repo=repo)
    assert owners_stale is True
    assert any(r["source_kind"] == "vader_contract" for r in rows)
    assert any(r["source_kind"] == "portfolio" and r["source_id"] == "42" for r in rows)


def test_config_accepts_local_only_without_azure(tmp_path):
    cfg_file = tmp_path / "collector.json"
    cfg_file.write_text(
        '{"postgres":"dsn","webportfolio_api_url":"http://127.0.0.1:18796","client_secret":"s","refresh_token":"r"}',
        encoding="utf-8",
    )
    cfg = load_config(str(cfg_file))
    assert cfg.azure is None
    assert cfg.webportfolio_api_url == "http://127.0.0.1:18796"


def test_backfill_specs_add_azure_provenance_where_expected():
    entry_spec = next(s for s in SPECS if s.pg_table == "public.signal_entry_quote")
    sql = build_insert_sql(entry_spec)
    assert "source_provenance" in sql
    assert "ON CONFLICT (contract_key, report_date) DO NOTHING" in sql
    row = coerce_row(
        (1, "k" * 64 + " ", "OCC", date(2026, 8, 1), None, 1, 2, 1.5, 1.5, 1.5, 100, -0.2, 0.3, 0, None),
        entry_spec,
    )
    assert row[-1] == "azure_backfill"
    assert row[13] is False
