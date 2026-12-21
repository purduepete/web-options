import { Router } from 'express';
import { isIsoDate } from '@weboptions/shared';
import type { AppConfig } from '../config';
import { getAppPgPool } from '../pgDb';
import { sqlDateToIso } from '../signals/shape';

const CONTRACT_KEY_RE = /^[a-fA-F0-9]{64}$/;
const SYMBOL_RE = /^[A-Z0-9.-]{1,20}$/;

function parseLimit(raw: unknown, fallback = 500, max = 5000): number | null {
    if (raw === undefined) return fallback;
    if (typeof raw !== 'string') return null;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > max) return null;
    return n;
}

/**
 * Read-only local-feed endpoints served by WebOptions over loopback so WebPortfolio
 * can consume WebOptions-owned derived signal outcomes, entry quotes, and daily close
 * prices without ever connecting directly to the `web_options` PostgreSQL database.
 */
export function createLocalFeedRouter(config: AppConfig): Router {
    const router = Router();

    router.get('/signal-outcomes', async (req, res, next) => {
        if (!config.pgApp) {
            res.status(503).json({
                success: false,
                code: 'local_pg_unconfigured',
                error: 'WebOptions local PostgreSQL app pool is not configured.',
            });
            return;
        }

        const reportDate = typeof req.query.report_date === 'string' ? req.query.report_date.trim() : undefined;
        const sinceDate = typeof req.query.since_date === 'string' ? req.query.since_date.trim() : undefined;
        const untilDate = typeof req.query.until_date === 'string' ? req.query.until_date.trim() : undefined;
        const symbol = typeof req.query.symbol === 'string' ? req.query.symbol.trim().toUpperCase() : undefined;
        const contractKey = typeof req.query.contract_key === 'string' ? req.query.contract_key.trim() : undefined;
        const limit = parseLimit(req.query.limit);

        if (reportDate && !isIsoDate(reportDate)) {
            res.status(400).json({ success: false, error: 'report_date must be YYYY-MM-DD' });
            return;
        }
        if (sinceDate && !isIsoDate(sinceDate)) {
            res.status(400).json({ success: false, error: 'since_date must be YYYY-MM-DD' });
            return;
        }
        if (untilDate && !isIsoDate(untilDate)) {
            res.status(400).json({ success: false, error: 'until_date must be YYYY-MM-DD' });
            return;
        }
        if (symbol && !SYMBOL_RE.test(symbol)) {
            res.status(400).json({ success: false, error: 'symbol must be a valid ticker' });
            return;
        }
        if (contractKey && !CONTRACT_KEY_RE.test(contractKey)) {
            res.status(400).json({ success: false, error: 'contract_key must be a 64-char hex hash' });
            return;
        }
        if (limit === null) {
            res.status(400).json({ success: false, error: 'limit must be an integer between 1 and 5000' });
            return;
        }

        const clauses: string[] = [];
        const params: unknown[] = [];
        if (reportDate) {
            params.push(reportDate);
            clauses.push(`report_date = $${params.length}::date`);
        }
        if (sinceDate) {
            params.push(sinceDate);
            clauses.push(`report_date >= $${params.length}::date`);
        }
        if (untilDate) {
            params.push(untilDate);
            clauses.push(`report_date <= $${params.length}::date`);
        }
        if (symbol) {
            params.push(symbol);
            clauses.push(`symbol = $${params.length}`);
        }
        if (contractKey) {
            params.push(contractKey);
            clauses.push(`TRIM(contract_key) = $${params.length}`);
        }
        params.push(limit);
        const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

        try {
            const pool = getAppPgPool(config.pgApp);
            const result = await pool.query<Record<string, unknown>>(
                `SELECT
                    TRIM(signal_key) AS signal_key,
                    TRIM(contract_key) AS contract_key,
                    symbol,
                    TRIM(option_right) AS option_right,
                    strike,
                    expiration,
                    strategy_type,
                    report_date,
                    collateral,
                    quoted_premium,
                    executed_premium,
                    entry_date,
                    entry_price_source,
                    entry_underlying_price,
                    entry_delta,
                    entry_implied_volatility,
                    entry_date_close_mark,
                    breakeven_price,
                    has_entry_quote,
                    current_mark,
                    as_of_date,
                    days_held,
                    pnl_dollar,
                    pnl_pct_of_premium,
                    return_on_collateral,
                    annualized_roc,
                    max_profit_capture_pct,
                    max_profit_date,
                    eod_mfe,
                    eod_mae,
                    days_to_50pct,
                    expiration_close_price,
                    moneyness_at_expiration,
                    finished_itm,
                    intrinsic_value_at_expiration,
                    has_expiration_underlying,
                    managed_pl,
                    exit_reason,
                    has_full_daily_series,
                    partial_outcome,
                    price_source,
                    computed_date,
                    is_final,
                    source_provenance
                 FROM public.signal_outcome
                 ${whereSql}
                 ORDER BY report_date DESC, symbol ASC, strike ASC
                 LIMIT $${params.length}`,
                params
            );

            const outcomes = result.rows.map((row) => ({
                ...row,
                expiration: sqlDateToIso(row.expiration),
                report_date: sqlDateToIso(row.report_date),
                entry_date: sqlDateToIso(row.entry_date),
                as_of_date: sqlDateToIso(row.as_of_date),
                max_profit_date: sqlDateToIso(row.max_profit_date),
                computed_date:
                    row.computed_date instanceof Date ? row.computed_date.toISOString() : (row.computed_date ?? null),
            }));

            res.json({ success: true, data: { outcomes } });
        } catch (error) {
            next(error);
        }
    });

    router.get('/entry-quotes', async (req, res, next) => {
        if (!config.pgApp) {
            res.status(503).json({
                success: false,
                code: 'local_pg_unconfigured',
                error: 'WebOptions local PostgreSQL app pool is not configured.',
            });
            return;
        }

        const reportDate = typeof req.query.report_date === 'string' ? req.query.report_date.trim() : undefined;
        const contractKey = typeof req.query.contract_key === 'string' ? req.query.contract_key.trim() : undefined;
        const limit = parseLimit(req.query.limit);

        if (reportDate && !isIsoDate(reportDate)) {
            res.status(400).json({ success: false, error: 'report_date must be YYYY-MM-DD' });
            return;
        }
        if (contractKey && !CONTRACT_KEY_RE.test(contractKey)) {
            res.status(400).json({ success: false, error: 'contract_key must be a 64-char hex hash' });
            return;
        }
        if (limit === null) {
            res.status(400).json({ success: false, error: 'limit must be an integer between 1 and 5000' });
            return;
        }

        const clauses: string[] = [];
        const params: unknown[] = [];
        if (reportDate) {
            params.push(reportDate);
            clauses.push(`report_date = $${params.length}::date`);
        }
        if (contractKey) {
            params.push(contractKey);
            clauses.push(`TRIM(contract_key) = $${params.length}`);
        }
        params.push(limit);
        const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

        try {
            const pool = getAppPgPool(config.pgApp);
            const result = await pool.query<Record<string, unknown>>(
                `SELECT
                    TRIM(contract_key) AS contract_key,
                    occ_symbol,
                    report_date,
                    captured_at_utc,
                    bid,
                    ask,
                    mark,
                    mid,
                    last_price,
                    underlying_price,
                    delta,
                    implied_volatility,
                    is_illiquid_quote,
                    source_provenance
                 FROM public.signal_entry_quote
                 ${whereSql}
                 ORDER BY report_date DESC, id DESC
                 LIMIT $${params.length}`,
                params
            );

            const entryQuotes = result.rows.map((row) => ({
                ...row,
                report_date: sqlDateToIso(row.report_date),
                captured_at_utc:
                    row.captured_at_utc instanceof Date
                        ? row.captured_at_utc.toISOString()
                        : (row.captured_at_utc ?? null),
            }));

            res.json({ success: true, data: { entry_quotes: entryQuotes } });
        } catch (error) {
            next(error);
        }
    });

    router.get('/close-prices', async (req, res, next) => {
        if (!config.pgApp) {
            res.status(503).json({
                success: false,
                code: 'local_pg_unconfigured',
                error: 'WebOptions local PostgreSQL app pool is not configured.',
            });
            return;
        }

        const contractKey = typeof req.query.contract_key === 'string' ? req.query.contract_key.trim() : undefined;
        const sinceDate = typeof req.query.since_date === 'string' ? req.query.since_date.trim() : undefined;
        const limit = parseLimit(req.query.limit);

        if (contractKey && !CONTRACT_KEY_RE.test(contractKey)) {
            res.status(400).json({ success: false, error: 'contract_key must be a 64-char hex hash' });
            return;
        }
        if (sinceDate && !isIsoDate(sinceDate)) {
            res.status(400).json({ success: false, error: 'since_date must be YYYY-MM-DD' });
            return;
        }
        if (limit === null) {
            res.status(400).json({ success: false, error: 'limit must be an integer between 1 and 5000' });
            return;
        }

        const clauses: string[] = [];
        const params: unknown[] = [];
        if (contractKey) {
            params.push(contractKey);
            clauses.push(`TRIM(contract_key) = $${params.length}`);
        }
        if (sinceDate) {
            params.push(sinceDate);
            clauses.push(`price_date >= $${params.length}::date`);
        }
        params.push(limit);
        const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

        try {
            const pool = getAppPgPool(config.pgApp);
            const result = await pool.query<Record<string, unknown>>(
                `SELECT
                    TRIM(contract_key) AS contract_key,
                    occ_symbol,
                    price_date,
                    captured_at_utc,
                    market_session,
                    bid,
                    ask,
                    mark,
                    mid,
                    last_price,
                    underlying_price,
                    delta,
                    implied_volatility,
                    is_illiquid_quote,
                    source_provenance
                 FROM public.signal_close_price
                 ${whereSql}
                 ORDER BY price_date DESC, id DESC
                 LIMIT $${params.length}`,
                params
            );

            const closePrices = result.rows.map((row) => ({
                ...row,
                price_date: sqlDateToIso(row.price_date),
                captured_at_utc:
                    row.captured_at_utc instanceof Date
                        ? row.captured_at_utc.toISOString()
                        : (row.captured_at_utc ?? null),
            }));

            res.json({ success: true, data: { close_prices: closePrices } });
        } catch (error) {
            next(error);
        }
    });

    return router;
}
