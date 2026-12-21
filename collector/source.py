from __future__ import annotations

from datetime import date, datetime
from decimal import Decimal
import json
import logging
import urllib.parse
import urllib.request

from .model import Contract

LOG = logging.getLogger("collector.source")

QUERY = """
SELECT s.signal_key AS source_id, s.contract_key, s.symbol, s.expiration, s.strike,
       s.report_date, COALESCE(s.tier, s.profile) AS tier, s.is_top_pick, s.premium,
       s.annualized_yield, s.collateral, s.dte,
       s.delta AS advertised_delta, q.mark AS entry_mark_per_share,
       q.delta AS entry_delta, q.implied_volatility AS entry_iv,
       q.bid AS entry_bid_per_share, q.ask AS entry_ask_per_share,
       q.underlying_price AS entry_underlying_price,
       q.is_illiquid_quote AS entry_illiquid, q.captured_at_utc AS entry_captured_at
FROM opt.telegram_signal s
INNER JOIN opt.telegram_tracked_contract t ON t.contract_key = s.contract_key AND t.is_active = 1
LEFT JOIN opt.telegram_entry_quote q
  ON q.contract_key = s.contract_key AND q.report_date = s.report_date
WHERE s.is_current = 1 AND s.parse_status = 'parsed' AND s.option_right = 'P'
  AND s.strategy_type = 'CSP'
  AND s.expiration >= CAST(? AS date)
ORDER BY s.signal_key
"""

TRACKED_QUERY = """
SELECT contract_key AS source_id, contract_key, symbol, expiration, strike,
       first_seen_date AS report_date
FROM opt.telegram_tracked_contract
WHERE is_active = 1 AND option_right = 'P'
  AND expiration >= CAST(? AS date)
ORDER BY contract_key
"""

POSITION_QUERY = """
SELECT id AS source_id, authenticated_user_id, account_id, is_paper,
       symbol, expiration_date AS expiration, strike_price AS strike,
       transaction_date, contracts
FROM dbo.option_transactions
WHERE status = 'open' AND action = 'sell_to_open' AND is_paper IN (0, 1)
  AND expiration_date >= CAST(? AS date)
ORDER BY id
"""


def _coerce_date(value: object) -> date | None:
    if value is None:
        return None
    if isinstance(value, date) and not isinstance(value, datetime):
        return value
    text = str(value).strip()
    return date.fromisoformat(text[:10]) if len(text) >= 10 else None


def normalize(row: dict, kind: str) -> dict:
    row = dict(row)
    row["source_kind"] = kind
    row["source_id"] = str(row["source_id"]).strip()
    key = str(row.get("contract_key") or f"portfolio:{row['source_id']}").strip()
    if not key or not row["symbol"] or row["strike"] is None:
        raise ValueError("source contains an invalid contract identity")
    expiration = _coerce_date(row["expiration"])
    if expiration is None:
        raise ValueError("source contains an invalid expiration date")
    row["expiration"] = expiration
    if "report_date" in row and row["report_date"] is not None:
        row["report_date"] = _coerce_date(row["report_date"])
    contract = Contract(key, row["symbol"].strip().upper(), expiration, Decimal(str(row["strike"])))
    _ = contract.occ
    row["contract_key"] = key
    row["contract"] = contract
    return row


def connect(config: dict[str, str]):
    import pyodbc

    def escape(value: str) -> str:
        return "{" + value.replace("}", "}}") + "}"

    connection_string = (
        "DRIVER={ODBC Driver 18 for SQL Server};"
        f"SERVER={escape(config['server'])};DATABASE={escape(config['database'])};"
        f"UID={escape(config['user'])};PWD={escape(config['password'])};"
        "Encrypt=yes;TrustServerCertificate=no;Connection Timeout=15;"
        "ApplicationIntent=ReadOnly;"
    )
    return pyodbc.connect(connection_string, timeout=15)


def discover(config: dict[str, str], day: date) -> list[dict]:
    with connect(config) as connection:
        connection.timeout = 20
        cursor = connection.cursor()
        result = []
        for kind, query in (("vader_contract", TRACKED_QUERY), ("signal", QUERY), ("portfolio", POSITION_QUERY)):
            cursor.execute(query, day.isoformat())
            columns = [column[0] for column in cursor.description]
            result.extend(normalize(dict(zip(columns, row, strict=True)), kind) for row in cursor.fetchall())
    return result


def _http_get_json(base_url: str, path: str, params: dict[str, str] | None = None, *, timeout: int = 15) -> dict:
    url = base_url.rstrip("/") + path
    if params:
        url += "?" + urllib.parse.urlencode(params)
    req = urllib.request.Request(url, headers={"Accept": "application/json"}, method="GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310 — loopback HTTP feed
        body = json.loads(resp.read().decode("utf-8"))
    if not isinstance(body, dict) or body.get("success") is not True or not isinstance(body.get("data"), dict):
        raise RuntimeError(f"Unexpected local-feed response from {path}")
    return body["data"]


def sync_signals_from_feed(api_url: str, repo, *, timeout: int = 15, page_limit: int = 500) -> int:
    """Pull all new/revised signals from WebPortfolio `/api/local-feed/signals` using composite keyset cursor."""
    cursor_ts, cursor_key = repo.get_feed_cursor("signals")
    total_synced = 0
    while True:
        params: dict[str, str] = {"limit": str(page_limit)}
        if cursor_ts:
            params["since_ts"] = cursor_ts
            if cursor_key:
                params["since_key"] = cursor_key
        data = _http_get_json(api_url, "/api/local-feed/signals", params, timeout=timeout)
        signals = data.get("signals") or []
        if signals:
            repo.upsert_signal_mirror(signals)
            total_synced += len(signals)
        next_cursor = data.get("next_cursor")
        if isinstance(next_cursor, dict) and next_cursor.get("since_ts") and next_cursor.get("since_key"):
            cursor_ts = str(next_cursor["since_ts"])
            cursor_key = str(next_cursor["since_key"])
            repo.set_feed_cursor("signals", cursor_ts, cursor_key)
        if not data.get("has_more"):
            break
    return total_synced


def discover_local(
    api_url: str,
    day: date,
    *,
    repo=None,
    timeout: int = 15,
) -> tuple[list[dict], bool]:
    """Discover tracked contracts, signals, and open positions from local WebPortfolio API.

    Returns `(rows, owners_stale)`. If `/api/local-feed/open-positions` fails, retains the last
    known portfolio owners (up to 1 trading day) and sets `owners_stale=True` so signal collection
    never stops.
    """
    result: list[dict] = []

    tracked_data = _http_get_json(
        api_url, "/api/local-feed/tracked-contracts", {"active_only": "true"}, timeout=timeout
    )
    active_keys: set[str] = set()
    for c in tracked_data.get("contracts") or []:
        if c.get("option_right") != "P":
            continue
        exp = _coerce_date(c.get("expiration"))
        if exp is None or exp < day:
            continue
        key = str(c["contract_key"]).strip()
        active_keys.add(key)
        result.append(
            normalize(
                {
                    "source_id": key,
                    "contract_key": key,
                    "symbol": c["symbol"],
                    "expiration": exp,
                    "strike": c["strike"],
                    "report_date": c.get("first_seen_date"),
                },
                "vader_contract",
            )
        )

    if repo is not None:
        sync_signals_from_feed(api_url, repo, timeout=timeout)
        signal_rows = repo.active_mirror_signals(day, active_keys)
    else:
        sig_data = _http_get_json(api_url, "/api/local-feed/signals", {"limit": "2000"}, timeout=timeout)
        signal_rows = [
            s
            for s in (sig_data.get("signals") or [])
            if s.get("is_current")
            and s.get("parse_status") == "parsed"
            and s.get("option_right") == "P"
            and s.get("strategy_type") == "CSP"
            and s.get("contract_key") in active_keys
            and (_coerce_date(s.get("expiration")) or date.min) >= day
        ]

    for s in signal_rows:
        result.append(
            normalize(
                {
                    "source_id": s["signal_key"],
                    "contract_key": s["contract_key"],
                    "symbol": s["symbol"],
                    "expiration": s["expiration"],
                    "strike": s["strike"],
                    "report_date": s["report_date"],
                    "tier": s.get("tier") or s.get("profile"),
                    "is_top_pick": bool(s.get("is_top_pick")),
                    "premium": s.get("premium"),
                    "annualized_yield": s.get("annualized_yield"),
                    "collateral": s.get("collateral"),
                    "dte": s.get("dte"),
                    "advertised_delta": s.get("delta"),
                    "entry_mark_per_share": s.get("entry_mark_per_share"),
                    "entry_delta": s.get("entry_delta"),
                    "entry_iv": s.get("entry_iv"),
                    "entry_bid_per_share": s.get("entry_bid_per_share"),
                    "entry_ask_per_share": s.get("entry_ask_per_share"),
                    "entry_underlying_price": s.get("entry_underlying_price"),
                    "entry_illiquid": s.get("entry_illiquid"),
                    "entry_captured_at": s.get("entry_captured_at"),
                },
                "signal",
            )
        )

    owners_stale = False
    try:
        pos_data = _http_get_json(
            api_url, "/api/local-feed/open-positions", {"min_expiration": day.isoformat()}, timeout=timeout
        )
        for p in pos_data.get("positions") or []:
            result.append(
                normalize(
                    {
                        "source_id": p["id"],
                        "authenticated_user_id": p["authenticated_user_id"],
                        "account_id": p["account_id"],
                        "is_paper": bool(p["is_paper"]),
                        "symbol": p["symbol"],
                        "expiration": p["expiration_date"],
                        "strike": p["strike_price"],
                        "transaction_date": p["transaction_date"],
                        "contracts": p["contracts"],
                    },
                    "portfolio",
                )
            )
    except Exception as exc:  # noqa: BLE001 — owner outage must not stop signal collection
        owners_stale = True
        LOG.warning("open-positions feed failed (%s); retaining last known owners", type(exc).__name__)
        if repo is not None:
            for cached in repo.recent_portfolio_owners(day):
                result.append(normalize(cached, "portfolio"))

    return result, owners_stale
