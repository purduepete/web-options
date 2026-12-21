"""Local derivation of signal entry quotes, daily close prices, and outcomes (web-options#11).

Ports the reference outcome math from web-portfolio/telegram_ingest/compute_signal_outcomes.py
and derives daily entry/close rows from local collector `public.broker_option_quote` observations.

Key invariants:
  * NYSE holidays (`session_bounds(day) is None`) never produce spurious `'regular_close'` rows.
  * NYSE early-close days (`closed < 13:00 PT`) derive close prices from the `close` capture slot,
    not the 3-hour-late `13:10 PT` `settle` slot.
  * Pre-cutover rows marked `source_provenance = 'azure_backfill'` are NEVER overwritten.
"""

from __future__ import annotations

from collections import defaultdict
from datetime import date, datetime, time, timedelta
from decimal import Decimal
from typing import Any

from .model import PACIFIC, session_bounds

CAPTURE_START_DATE = date(2026, 7, 17)
MORNING_BACKSTOP_CUTOFF_PT = time(7, 55)


def _f(value: object) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    val = float(value) if isinstance(value, Decimal) else float(value)
    if val != val or val in (float("inf"), float("-inf")):
        return None
    return val


def is_illiquid_quote(bid: object, ask: object, mark: object) -> bool:
    b = _f(bid)
    a = _f(ask)
    m = _f(mark)
    if b is None or a is None or m is None or m <= 0:
        return False
    return (a - b) > 0.20 * m


def select_close_capture_kinds(day: date) -> tuple[str, ...] | None:
    """Return preferred capture_kind order for deriving a session close price, or None on holidays."""
    bounds = session_bounds(day)
    if bounds is None:
        return None
    opened, closed = bounds
    if (closed - opened) < timedelta(hours=6):
        # Early close (3.5h session vs 6.5h regular): use the actual close slot rather than 13:10 PT settle.
        return ("close",)
    return ("settle", "close")


def _business_days(start: date | None, end: date | None) -> int:
    if start is None or end is None or end < start:
        return 0
    days = 0
    d = start
    while d <= end:
        if d.weekday() < 5:
            days += 1
        d += timedelta(days=1)
    return days


def compute_outcome(
    sig: dict[str, Any],
    series: list[dict[str, Any]],
    today: date,
    entry_quote: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Compute one `public.signal_outcome` row dict matching Azure's reference rollup rules.

    Returns None when the signal was first priced AFTER its report_date (late entry; skipped
    identically to Azure issue #532).
    """
    strike = _f(sig.get("strike"))
    expiration: date | None = sig.get("expiration")
    report_date: date | None = sig.get("report_date")
    quoted_premium = _f(sig.get("premium"))
    collateral = round(strike * 100, 2) if strike is not None else None
    is_final = bool(expiration is not None and expiration < today)

    o: dict[str, Any] = {
        "signal_key": str(sig["signal_key"]).strip(),
        "contract_key": str(sig["contract_key"]).strip(),
        "symbol": str(sig["symbol"]).strip(),
        "option_right": str(sig["option_right"]).strip(),
        "strike": strike,
        "expiration": expiration,
        "strategy_type": str(sig["strategy_type"]).strip(),
        "report_date": report_date,
        "collateral": collateral,
        "quoted_premium": quoted_premium,
        "executed_premium": None,
        "entry_date": None,
        "entry_price_source": None,
        "entry_underlying_price": None,
        "entry_delta": None,
        "entry_implied_volatility": None,
        "entry_date_close_mark": None,
        "breakeven_price": None,
        "has_entry_quote": False,
        "current_mark": None,
        "as_of_date": None,
        "days_held": None,
        "pnl_dollar": None,
        "pnl_pct_of_premium": None,
        "return_on_collateral": None,
        "annualized_roc": None,
        "max_profit_capture_pct": None,
        "max_profit_date": None,
        "eod_mfe": None,
        "eod_mae": None,
        "days_to_50pct": None,
        "expiration_close_price": None,
        "moneyness_at_expiration": None,
        "finished_itm": None,
        "intrinsic_value_at_expiration": None,
        "has_expiration_underlying": False,
        "managed_pl": None,
        "exit_reason": None,
        "has_full_daily_series": False,
        "partial_outcome": True,
        "price_source": None,
        "is_final": is_final,
        "source_provenance": "local_collector",
    }

    close_row = None
    for row in series:
        if _f(row.get("mark")) is None:
            continue
        if report_date is not None and row["price_date"] < report_date:
            continue
        close_row = row
        break

    on_report_date = close_row is not None and (report_date is None or close_row["price_date"] == report_date)
    if on_report_date and close_row is not None:
        o["entry_date_close_mark"] = _f(close_row.get("mark"))

    use_morning = entry_quote is not None and _f(entry_quote.get("mark")) is not None
    if use_morning and entry_quote is not None:
        entry_row = entry_quote
        entry_date = report_date
        o["entry_price_source"] = "morning_snapshot"
    else:
        if close_row is None:
            o["entry_price_source"] = "quoted_only"
            o["price_source"] = "partial"
            o["partial_outcome"] = True
            o["exit_reason"] = "last_available"
            return o
        if not on_report_date:
            return None
        entry_row = close_row
        entry_date = close_row["price_date"]
        o["entry_price_source"] = "report_date_snapshot"

    executed_premium = _f(entry_row.get("mark"))
    o["executed_premium"] = executed_premium
    o["entry_date"] = entry_date
    o["entry_underlying_price"] = _f(entry_row.get("underlying_price"))
    o["entry_delta"] = _f(entry_row.get("delta"))
    o["entry_implied_volatility"] = _f(entry_row.get("implied_volatility"))
    o["has_entry_quote"] = True
    if strike is not None and executed_premium is not None:
        o["breakeven_price"] = round(strike - executed_premium, 6)

    premium_dollars = executed_premium * 100 if executed_premium else None
    walk = [
        r
        for r in series
        if entry_date is not None
        and r["price_date"] >= entry_date
        and _f(r.get("mark")) is not None
        and (expiration is None or r["price_date"] <= expiration)
    ]

    current_mark = None
    as_of_date = None
    best_pnl = None
    best_date = None
    worst_pnl = None
    days_to_50 = None

    for row in walk:
        mark = _f(row.get("mark"))
        assert mark is not None and executed_premium is not None and entry_date is not None
        current_mark = mark
        as_of_date = row["price_date"]
        pnl = round((executed_premium - mark) * 100, 4)
        if best_pnl is None or pnl > best_pnl:
            best_pnl = pnl
            best_date = row["price_date"]
        if worst_pnl is None or pnl < worst_pnl:
            worst_pnl = pnl
        if days_to_50 is None and premium_dollars and pnl >= 0.5 * premium_dollars:
            days_to_50 = (row["price_date"] - entry_date).days

    if current_mark is not None and as_of_date is not None and entry_date is not None and executed_premium is not None:
        o["current_mark"] = current_mark
        o["as_of_date"] = as_of_date
        days_held = (as_of_date - entry_date).days
        o["days_held"] = days_held
        pnl_dollar = round((executed_premium - current_mark) * 100, 4)
        o["pnl_dollar"] = pnl_dollar
        if premium_dollars:
            o["pnl_pct_of_premium"] = round(pnl_dollar / premium_dollars, 6)
        if collateral:
            roc = pnl_dollar / collateral
            o["return_on_collateral"] = round(roc, 8)
            o["annualized_roc"] = round(roc * 365 / max(days_held, 1), 8)
        o["eod_mfe"] = best_pnl
        o["eod_mae"] = worst_pnl
        if premium_dollars and best_pnl is not None:
            o["max_profit_capture_pct"] = round(best_pnl / premium_dollars, 6)
            o["max_profit_date"] = best_date
        o["days_to_50pct"] = days_to_50

    if is_final and strike is not None and expiration is not None:
        exp_underlying = None
        for row in series:
            u = _f(row.get("underlying_price"))
            if u is not None and row["price_date"] <= expiration:
                exp_underlying = u
        if exp_underlying is not None:
            o["expiration_close_price"] = exp_underlying
            o["has_expiration_underlying"] = True
            intrinsic = max(strike - exp_underlying, 0.0)
            o["intrinsic_value_at_expiration"] = round(intrinsic, 6)
            if exp_underlying < strike:
                o["moneyness_at_expiration"] = "ITM"
                o["finished_itm"] = True
            elif exp_underlying > strike:
                o["moneyness_at_expiration"] = "OTM"
                o["finished_itm"] = False
            else:
                o["moneyness_at_expiration"] = "ATM"
                o["finished_itm"] = False
        o["exit_reason"] = "expired"
    else:
        o["exit_reason"] = "last_available"

    end_date = expiration if is_final else as_of_date
    snapshot_days = len({r["price_date"] for r in walk})
    expected_days = _business_days(entry_date, end_date)
    o["has_full_daily_series"] = bool(expected_days and snapshot_days >= expected_days)
    o["price_source"] = "tastytrade_forward"
    o["partial_outcome"] = not (is_final and o["has_entry_quote"] and o["has_full_daily_series"])
    return o


def derive_entry_quotes(repo, day: date, *, cutover_date: date) -> int:
    """Insert morning entry quotes for signals reported on `day` (>= cutover_date) from local collector quotes."""
    if day < cutover_date or session_bounds(day) is None:
        return 0
    cutoff_utc = datetime.combine(day, MORNING_BACKSTOP_CUTOFF_PT, PACIFIC).astimezone(
        datetime.now().astimezone().tzinfo
    )
    # Use UTC explicitly via astimezone(UTC)
    from datetime import UTC

    cutoff_utc = datetime.combine(day, MORNING_BACKSTOP_CUTOFF_PT, PACIFIC).astimezone(UTC)
    rows = repo.execute(
        """
        WITH ranked AS (
            SELECT
                o.original_contract_key AS contract_key,
                q.contract_key AS occ_symbol,
                r.session_date AS report_date,
                COALESCE(q.price_received_at, r.scheduled_at) AS captured_at,
                q.bid_per_share AS bid,
                q.ask_per_share AS ask,
                COALESCE(q.mark_per_share, q.mid_per_share) AS mark,
                q.mid_per_share AS mid,
                q.last_per_share AS last_price,
                q.underlying_price,
                q.delta,
                q.implied_volatility_fraction AS implied_volatility,
                ROW_NUMBER() OVER (
                    PARTITION BY o.original_contract_key
                    ORDER BY r.scheduled_at ASC
                ) AS rn
            FROM public.broker_option_quote q
            JOIN public.option_collection_run r ON r.id = q.run_id
            JOIN public.option_owner o
              ON o.contract_key = q.contract_key
             AND o.source_kind = 'signal'
             AND o.report_date = %s
            WHERE r.session_date = %s
              AND r.scheduled_at <= %s
              AND q.price_status = 'ok'
              AND COALESCE(q.mark_per_share, q.mid_per_share) IS NOT NULL
        )
        SELECT contract_key, occ_symbol, report_date, captured_at,
               bid, ask, mark, mid, last_price, underlying_price, delta, implied_volatility
        FROM ranked
        WHERE rn = 1
        """,
        (day, day, cutoff_utc),
    ).fetchall()

    written = 0
    for row in rows:
        captured_naive = row["captured_at"].replace(tzinfo=None)
        illiquid = is_illiquid_quote(row["bid"], row["ask"], row["mark"])
        cur = repo.execute(
            """
            INSERT INTO public.signal_entry_quote (
                contract_key, occ_symbol, report_date, captured_at_utc,
                bid, ask, mark, mid, last_price, underlying_price,
                delta, implied_volatility, is_illiquid_quote, source_provenance
            )
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, 'local_collector')
            ON CONFLICT (contract_key, report_date) DO NOTHING
            """,
            (
                row["contract_key"],
                row["occ_symbol"],
                row["report_date"],
                captured_naive,
                row["bid"],
                row["ask"],
                row["mark"],
                row["mid"],
                row["last_price"],
                row["underlying_price"],
                row["delta"],
                row["implied_volatility"],
                illiquid,
            ),
        )
        if cur.rowcount == 1:
            written += 1
    return written


def derive_close_prices(repo, day: date, *, cutover_date: date) -> int:
    """Derive daily close prices for `day` (>= cutover_date), respecting holidays and early closes."""
    if day < cutover_date:
        return 0
    preferred = select_close_capture_kinds(day)
    if preferred is None:
        return 0

    rows = repo.execute(
        """
        WITH ranked AS (
            SELECT
                o.original_contract_key AS contract_key,
                q.contract_key AS occ_symbol,
                r.session_date AS price_date,
                COALESCE(q.price_received_at, r.scheduled_at) AS captured_at,
                q.bid_per_share AS bid,
                q.ask_per_share AS ask,
                COALESCE(q.mark_per_share, q.mid_per_share) AS mark,
                q.mid_per_share AS mid,
                q.last_per_share AS last_price,
                q.underlying_price,
                q.delta,
                q.implied_volatility_fraction AS implied_volatility,
                ROW_NUMBER() OVER (
                    PARTITION BY o.original_contract_key
                    ORDER BY array_position(%s::text[], r.capture_kind) ASC, r.scheduled_at DESC
                ) AS rn
            FROM public.broker_option_quote q
            JOIN public.option_collection_run r ON r.id = q.run_id
            JOIN public.option_owner o
              ON o.contract_key = q.contract_key
             AND o.source_kind IN ('signal', 'vader_contract')
             AND o.original_contract_key IS NOT NULL
            WHERE r.session_date = %s
              AND r.capture_kind = ANY(%s::text[])
              AND q.price_status = 'ok'
              AND COALESCE(q.mark_per_share, q.mid_per_share) IS NOT NULL
        )
        SELECT contract_key, occ_symbol, price_date, captured_at,
               bid, ask, mark, mid, last_price, underlying_price, delta, implied_volatility
        FROM ranked
        WHERE rn = 1
        """,
        (list(preferred), day, list(preferred)),
    ).fetchall()

    written = 0
    for row in rows:
        captured_naive = row["captured_at"].replace(tzinfo=None)
        illiquid = is_illiquid_quote(row["bid"], row["ask"], row["mark"])
        cur = repo.execute(
            """
            INSERT INTO public.signal_close_price (
                contract_key, occ_symbol, price_date, captured_at_utc, market_session,
                bid, ask, mark, mid, last_price, underlying_price,
                delta, implied_volatility, is_illiquid_quote, source_provenance
            )
            VALUES (%s, %s, %s, %s, 'regular_close', %s, %s, %s, %s, %s, %s, %s, %s, %s, 'local_collector')
            ON CONFLICT (contract_key, price_date) DO UPDATE SET
                captured_at_utc = EXCLUDED.captured_at_utc,
                bid = EXCLUDED.bid,
                ask = EXCLUDED.ask,
                mark = EXCLUDED.mark,
                mid = EXCLUDED.mid,
                last_price = EXCLUDED.last_price,
                underlying_price = EXCLUDED.underlying_price,
                delta = EXCLUDED.delta,
                implied_volatility = EXCLUDED.implied_volatility,
                is_illiquid_quote = EXCLUDED.is_illiquid_quote
            WHERE public.signal_close_price.source_provenance = 'local_collector'
            """,
            (
                row["contract_key"],
                row["occ_symbol"],
                row["price_date"],
                captured_naive,
                row["bid"],
                row["ask"],
                row["mark"],
                row["mid"],
                row["last_price"],
                row["underlying_price"],
                row["delta"],
                row["implied_volatility"],
                illiquid,
            ),
        )
        if cur.rowcount == 1:
            written += 1
    return written


def rollup_outcomes(repo, today: date, *, cutover_date: date) -> int:
    """Recompute local outcomes for signals reported on/after `cutover_date` (never mutating azure_backfill)."""
    prices = repo.execute(
        """
        SELECT TRIM(contract_key) AS contract_key, price_date, mark, underlying_price,
               delta, implied_volatility, is_illiquid_quote
        FROM public.signal_close_price
        ORDER BY contract_key, price_date
        """
    ).fetchall()
    by_contract: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in prices:
        by_contract[row["contract_key"]].append(row)

    entries = repo.execute(
        """
        SELECT TRIM(contract_key) AS contract_key, report_date, mark, underlying_price,
               delta, implied_volatility, is_illiquid_quote
        FROM public.signal_entry_quote
        """
    ).fetchall()
    entry_map = {(row["contract_key"], row["report_date"]): row for row in entries}

    signals = repo.execute(
        """
        SELECT TRIM(signal_key) AS signal_key, TRIM(contract_key) AS contract_key,
               symbol, TRIM(option_right) AS option_right, strike, expiration,
               strategy_type, report_date, premium
        FROM public.telegram_signal_mirror
        WHERE is_current = TRUE
          AND parse_status = 'parsed'
          AND strategy_type = 'CSP'
          AND option_right = 'P'
          AND contract_key IS NOT NULL
          AND strike IS NOT NULL
          AND expiration IS NOT NULL
          AND report_date >= %s
        """,
        (max(CAPTURE_START_DATE, cutover_date),),
    ).fetchall()

    upserted = 0
    for sig in signals:
        series = by_contract.get(sig["contract_key"], [])
        eq = entry_map.get((sig["contract_key"], sig["report_date"]))
        outcome = compute_outcome(sig, series, today, entry_quote=eq)
        if outcome is None:
            continue
        cur = repo.execute(
            """
            INSERT INTO public.signal_outcome (
                signal_key, contract_key, symbol, option_right, strike, expiration,
                strategy_type, report_date, collateral, quoted_premium, executed_premium,
                entry_date, entry_price_source, entry_underlying_price, entry_delta,
                entry_implied_volatility, entry_date_close_mark, breakeven_price,
                has_entry_quote, current_mark, as_of_date, days_held, pnl_dollar,
                pnl_pct_of_premium, return_on_collateral, annualized_roc,
                max_profit_capture_pct, max_profit_date, eod_mfe, eod_mae, days_to_50pct,
                expiration_close_price, moneyness_at_expiration, finished_itm,
                intrinsic_value_at_expiration, has_expiration_underlying, managed_pl,
                exit_reason, has_full_daily_series, partial_outcome, price_source,
                computed_date, is_final, source_provenance
            )
            VALUES (
                %s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,
                %s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,
                (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'), %s, 'local_collector'
            )
            ON CONFLICT (signal_key) DO UPDATE SET
                collateral = EXCLUDED.collateral,
                quoted_premium = EXCLUDED.quoted_premium,
                executed_premium = EXCLUDED.executed_premium,
                entry_date = EXCLUDED.entry_date,
                entry_price_source = EXCLUDED.entry_price_source,
                entry_underlying_price = EXCLUDED.entry_underlying_price,
                entry_delta = EXCLUDED.entry_delta,
                entry_implied_volatility = EXCLUDED.entry_implied_volatility,
                entry_date_close_mark = EXCLUDED.entry_date_close_mark,
                breakeven_price = EXCLUDED.breakeven_price,
                has_entry_quote = EXCLUDED.has_entry_quote,
                current_mark = EXCLUDED.current_mark,
                as_of_date = EXCLUDED.as_of_date,
                days_held = EXCLUDED.days_held,
                pnl_dollar = EXCLUDED.pnl_dollar,
                pnl_pct_of_premium = EXCLUDED.pnl_pct_of_premium,
                return_on_collateral = EXCLUDED.return_on_collateral,
                annualized_roc = EXCLUDED.annualized_roc,
                max_profit_capture_pct = EXCLUDED.max_profit_capture_pct,
                max_profit_date = EXCLUDED.max_profit_date,
                eod_mfe = EXCLUDED.eod_mfe,
                eod_mae = EXCLUDED.eod_mae,
                days_to_50pct = EXCLUDED.days_to_50pct,
                expiration_close_price = EXCLUDED.expiration_close_price,
                moneyness_at_expiration = EXCLUDED.moneyness_at_expiration,
                finished_itm = EXCLUDED.finished_itm,
                intrinsic_value_at_expiration = EXCLUDED.intrinsic_value_at_expiration,
                has_expiration_underlying = EXCLUDED.has_expiration_underlying,
                managed_pl = EXCLUDED.managed_pl,
                exit_reason = EXCLUDED.exit_reason,
                has_full_daily_series = EXCLUDED.has_full_daily_series,
                partial_outcome = EXCLUDED.partial_outcome,
                price_source = EXCLUDED.price_source,
                computed_date = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'),
                is_final = EXCLUDED.is_final
            WHERE public.signal_outcome.source_provenance = 'local_collector'
            """,
            (
                outcome["signal_key"], outcome["contract_key"], outcome["symbol"],
                outcome["option_right"], outcome["strike"], outcome["expiration"],
                outcome["strategy_type"], outcome["report_date"], outcome["collateral"],
                outcome["quoted_premium"], outcome["executed_premium"], outcome["entry_date"],
                outcome["entry_price_source"], outcome["entry_underlying_price"],
                outcome["entry_delta"], outcome["entry_implied_volatility"],
                outcome["entry_date_close_mark"], outcome["breakeven_price"],
                outcome["has_entry_quote"], outcome["current_mark"], outcome["as_of_date"],
                outcome["days_held"], outcome["pnl_dollar"], outcome["pnl_pct_of_premium"],
                outcome["return_on_collateral"], outcome["annualized_roc"],
                outcome["max_profit_capture_pct"], outcome["max_profit_date"],
                outcome["eod_mfe"], outcome["eod_mae"], outcome["days_to_50pct"],
                outcome["expiration_close_price"], outcome["moneyness_at_expiration"],
                outcome["finished_itm"], outcome["intrinsic_value_at_expiration"],
                outcome["has_expiration_underlying"], outcome["managed_pl"],
                outcome["exit_reason"], outcome["has_full_daily_series"],
                outcome["partial_outcome"], outcome["price_source"], outcome["is_final"],
            ),
        )
        if cur.rowcount == 1:
            upserted += 1
    return upserted


def refresh_local_derived(repo, day: date, *, cutover_date: date) -> dict[str, int]:
    """Run entry-quote, close-price, and outcome derivation for `day`."""
    return {
        "entry_quotes": derive_entry_quotes(repo, day, cutover_date=cutover_date),
        "close_prices": derive_close_prices(repo, day, cutover_date=cutover_date),
        "outcomes": rollup_outcomes(repo, day, cutover_date=cutover_date),
    }
