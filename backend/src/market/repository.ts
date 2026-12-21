import sql from 'mssql';
import type { IsoDate, Moneyness, PastSignal, SignalOutcome, SymbolBar } from '@weboptions/shared';
import { isPgAppTarget, requireMssqlDb, type DataTarget } from '../config';
import { getPool } from '../db';
import { fetchLocalOpenPositions, indexOpenPositionsBySignal, positionMatchKey } from '../localFeedClient';
import { getAppPgPool, withAppPgTransaction } from '../pgDb';
import { sqlDateToIso } from '../signals/shape';
import type { SymbolQuote } from './yahoo';

export interface CachedSymbol {
    quote: SymbolQuote;
    bars: SymbolBar[];
    refreshedAt: Date | null;
}

const PROFILE_QUERY = `
SELECT symbol, long_name, exchange, currency, price, price_date, refreshed_at
FROM optcfg.symbol_profile
WHERE symbol = @symbol
`;

const BARS_QUERY = `
SELECT bar_date, [close]
FROM optcfg.price_bar
WHERE symbol = @symbol
ORDER BY bar_date
`;

const PG_PROFILE_QUERY = `
SELECT symbol, long_name, exchange, currency, price, price_date, refreshed_at
FROM public.symbol_profile
WHERE symbol = $1
`;

const PG_BARS_QUERY = `
SELECT bar_date, "close"
FROM public.price_bar
WHERE symbol = $1
ORDER BY bar_date
`;

function toNumber(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    const parsed = typeof value === 'number' ? value : Number(value);
    return Number.isNaN(parsed) ? null : parsed;
}

function shapeCached(row: Record<string, unknown>, barRows: Record<string, unknown>[]): CachedSymbol {
    return {
        quote: {
            longName: (row.long_name as string | null) ?? null,
            exchange: (row.exchange as string | null) ?? null,
            currency: (row.currency as string | null) ?? null,
            price: toNumber(row.price),
            previousClose: null,
            priceDate: sqlDateToIso(row.price_date),
        },
        bars: barRows
            .map((bar) => ({ date: sqlDateToIso(bar.bar_date) as IsoDate, close: toNumber(bar['close']) ?? 0 }))
            .filter((bar) => Boolean(bar.date)),
        refreshedAt:
            row.refreshed_at instanceof Date
                ? row.refreshed_at
                : typeof row.refreshed_at === 'string'
                  ? new Date(row.refreshed_at)
                  : null,
    };
}

export async function readCached(target: DataTarget, symbol: string): Promise<CachedSymbol | null> {
    if (isPgAppTarget(target)) {
        const pool = getAppPgPool(target.pgApp);
        const profile = await pool.query<Record<string, unknown>>(PG_PROFILE_QUERY, [symbol]);
        const row = profile.rows[0];
        if (!row) return null;
        const bars = await pool.query<Record<string, unknown>>(PG_BARS_QUERY, [symbol]);
        return shapeCached(row, bars.rows);
    }

    const pool = await getPool(requireMssqlDb(target));

    const profile = await pool
        .request()
        .input('symbol', sql.VarChar(20), symbol)
        .query<Record<string, unknown>>(PROFILE_QUERY);
    const row = profile.recordset[0];
    if (!row) return null;

    const bars = await pool
        .request()
        .input('symbol', sql.VarChar(20), symbol)
        .query<Record<string, unknown>>(BARS_QUERY);

    return shapeCached(row, bars.recordset);
}

/** Kept well under the driver's 2100 parameter ceiling: 3 parameters a row. */
const BAR_BATCH = 500;

export async function writeCached(
    target: DataTarget,
    symbol: string,
    quote: SymbolQuote,
    bars: readonly SymbolBar[]
): Promise<void> {
    if (isPgAppTarget(target)) {
        await withAppPgTransaction(target.pgApp, async (client) => {
            await client.query('DELETE FROM public.symbol_profile WHERE symbol = $1', [symbol]);
            await client.query('DELETE FROM public.price_bar WHERE symbol = $1', [symbol]);

            await client.query(
                `INSERT INTO public.symbol_profile (symbol, long_name, exchange, currency, price, price_date)
                 VALUES ($1, $2, $3, $4, $5, $6::date)`,
                [symbol, quote.longName, quote.exchange, quote.currency, quote.price, quote.priceDate]
            );

            for (let start = 0; start < bars.length; start += BAR_BATCH) {
                const batch = bars.slice(start, start + BAR_BATCH);
                const params: unknown[] = [symbol];
                const tuples = batch
                    .map((bar, index) => {
                        const dateIdx = index * 2 + 2;
                        const closeIdx = index * 2 + 3;
                        params.push(bar.date, bar.close);
                        return `($1, $${dateIdx}::date, $${closeIdx})`;
                    })
                    .join(', ');
                await client.query(`INSERT INTO public.price_bar (symbol, bar_date, "close") VALUES ${tuples}`, params);
            }
        });
        return;
    }

    const pool = await getPool(requireMssqlDb(target));
    const transaction = new sql.Transaction(pool);
    await transaction.begin();
    try {
        for (const table of ['optcfg.symbol_profile', 'optcfg.price_bar']) {
            await new sql.Request(transaction)
                .input('symbol', sql.VarChar(20), symbol)
                .query(`DELETE FROM ${table} WHERE symbol = @symbol`);
        }

        await new sql.Request(transaction)
            .input('symbol', sql.VarChar(20), symbol)
            .input('longName', sql.NVarChar(120), quote.longName)
            .input('exchange', sql.VarChar(40), quote.exchange)
            .input('currency', sql.VarChar(10), quote.currency)
            .input('price', sql.Decimal(18, 4), quote.price)
            .input('priceDate', sql.VarChar(10), quote.priceDate).query(`
                INSERT INTO optcfg.symbol_profile (symbol, long_name, exchange, currency, price, price_date)
                VALUES (@symbol, @longName, @exchange, @currency, @price, CAST(@priceDate AS DATE))
            `);

        for (let start = 0; start < bars.length; start += BAR_BATCH) {
            const batch = bars.slice(start, start + BAR_BATCH);
            const request = new sql.Request(transaction).input('symbol', sql.VarChar(20), symbol);
            batch.forEach((bar, index) => {
                request.input(`d${index}`, sql.VarChar(10), bar.date);
                request.input(`c${index}`, sql.Decimal(18, 4), bar.close);
            });
            const values = batch.map((_, index) => `(@symbol, CAST(@d${index} AS DATE), @c${index})`).join(', ');
            await request.query(`INSERT INTO optcfg.price_bar (symbol, bar_date, [close]) VALUES ${values}`);
        }

        await transaction.commit();
    } catch (error) {
        await transaction.rollback();
        throw error;
    }
}

const PAST_SIGNALS_QUERY = `
SELECT
    report_date, strike, expiration, annualized_yield, strategy_type, collateral_bucket, tier, is_top_pick,
    owned_live_contracts, owned_paper_contracts
FROM (
    SELECT
        d.*,
        ROW_NUMBER() OVER (
            PARTITION BY d.is_owned
            ORDER BY d.report_date DESC, d.strike DESC
        ) AS rank_in_group
    FROM (
        SELECT
            s.report_date,
            s.strike,
            s.expiration,
            s.annualized_yield,
            s.strategy_type,
            s.collateral_bucket,
            COALESCE(s.tier, s.profile) AS tier,
            MAX(CAST(s.is_top_pick AS INT)) OVER (
                PARTITION BY s.report_date, s.strike, s.expiration
            ) AS is_top_pick,
            own.owned_live_contracts,
            own.owned_paper_contracts,
            CASE
                WHEN own.owned_live_contracts > 0 OR own.owned_paper_contracts > 0 THEN 1
                ELSE 0
            END AS is_owned,
            ROW_NUMBER() OVER (
                PARTITION BY s.report_date, s.strike, s.expiration
                ORDER BY CASE WHEN COALESCE(s.tier, s.profile) IS NULL THEN 1 ELSE 0 END,
                         s.annualized_yield DESC
            ) AS rn
        FROM opt.telegram_signal s
        OUTER APPLY (
            SELECT
                COALESCE(SUM(CASE WHEN ot.is_paper = 0 THEN ot.contracts ELSE 0 END), 0) AS owned_live_contracts,
                COALESCE(SUM(CASE WHEN ot.is_paper = 1 THEN ot.contracts ELSE 0 END), 0) AS owned_paper_contracts
            FROM dbo.option_transactions ot
            WHERE ot.symbol = s.symbol
              AND ot.strike_price = s.strike
              AND ot.expiration_date = s.expiration
              AND ot.status = 'open'
              AND ot.action = 'sell_to_open'
              AND CAST(ot.transaction_date AS DATE) = s.report_date
        ) own
        WHERE s.is_current = 1
          AND s.parse_status = 'parsed'
          AND s.option_right = 'P'
          AND s.symbol = @symbol
          AND NOT (
                @excludeStrike IS NOT NULL
            AND @excludeExpiration IS NOT NULL
            AND s.strike = @excludeStrike
            AND s.expiration = CAST(@excludeExpiration AS DATE)
            AND (@excludeReportDate IS NULL OR s.report_date = CAST(@excludeReportDate AS DATE))
          )
    ) d
    WHERE d.rn = 1
) g
WHERE g.is_owned = 1 OR g.rank_in_group <= @otherLimit
ORDER BY g.is_owned DESC, g.report_date DESC, g.strike DESC
`;

const PG_PAST_SIGNALS_QUERY = `
SELECT
    report_date, strike, expiration, annualized_yield, strategy_type, collateral_bucket, tier, is_top_pick
FROM (
    SELECT
        s.report_date,
        s.strike,
        s.expiration,
        s.annualized_yield,
        s.strategy_type,
        s.collateral_bucket,
        COALESCE(s.tier, s.profile) AS tier,
        MAX(CASE WHEN s.is_top_pick THEN 1 ELSE 0 END) OVER (
            PARTITION BY s.report_date, s.strike, s.expiration
        ) AS is_top_pick,
        ROW_NUMBER() OVER (
            PARTITION BY s.report_date, s.strike, s.expiration
            ORDER BY CASE WHEN COALESCE(s.tier, s.profile) IS NULL THEN 1 ELSE 0 END,
                     s.annualized_yield DESC NULLS LAST
        ) AS rn
    FROM public.telegram_signal_mirror s
    WHERE s.is_current = TRUE
      AND s.parse_status = 'parsed'
      AND s.option_right = 'P'
      AND s.symbol = $1
      AND NOT (
            $2::numeric IS NOT NULL
        AND $3::date IS NOT NULL
        AND s.strike = $2::numeric
        AND s.expiration = $3::date
        AND ($4::date IS NULL OR s.report_date = $4::date)
      )
) d
WHERE d.rn = 1
ORDER BY d.report_date DESC, d.strike DESC NULLS LAST
`;

export type PastSignalSeed = Omit<PastSignal, 'outcome' | 'closeAtExpiration'>;

export interface PastSignalExclusion {
    strike: number | null;
    expiration: IsoDate | null;
    /** Null drops every morning of the contract, which is the pre-report-date behaviour. */
    reportDate: IsoDate | null;
}

export async function pastSignalsFor(
    target: DataTarget,
    symbol: string,
    exclude: PastSignalExclusion,
    otherLimit: number
): Promise<PastSignalSeed[]> {
    if (isPgAppTarget(target)) {
        const pool = getAppPgPool(target.pgApp);
        const [result, positions] = await Promise.all([
            pool.query<Record<string, unknown>>(PG_PAST_SIGNALS_QUERY, [
                symbol,
                exclude.strike,
                exclude.expiration,
                exclude.reportDate,
            ]),
            fetchLocalOpenPositions(target),
        ]);
        const ownedIndex = indexOpenPositionsBySignal(positions);
        const owned: PastSignalSeed[] = [];
        const unowned: PastSignalSeed[] = [];

        for (const row of result.rows) {
            const reportDate = sqlDateToIso(row.report_date) as IsoDate;
            const strike = toNumber(row.strike);
            const expiration = sqlDateToIso(row.expiration);
            const key = positionMatchKey(symbol, strike, expiration, reportDate);
            const counts = key ? ownedIndex.get(key) : undefined;
            const ownedLiveContracts = counts?.live ?? 0;
            const ownedPaperContracts = counts?.paper ?? 0;
            const seed: PastSignalSeed = {
                reportDate,
                strike,
                expiration,
                annualizedYield: toNumber(row.annualized_yield),
                strategyType: (row.strategy_type as string | null) ?? null,
                collateralBucket: (row.collateral_bucket as string | null) ?? null,
                tier: (row.tier as string | null) ?? null,
                isTopPick: Boolean(toNumber(row.is_top_pick)),
                ownedLiveContracts,
                ownedPaperContracts,
            };
            if (ownedLiveContracts > 0 || ownedPaperContracts > 0) {
                owned.push(seed);
            } else if (unowned.length < otherLimit) {
                unowned.push(seed);
            }
        }
        return [...owned, ...unowned];
    }

    const pool = await getPool(requireMssqlDb(target));
    const result = await pool
        .request()
        .input('symbol', sql.VarChar(20), symbol)
        .input('excludeStrike', sql.Decimal(18, 4), exclude.strike)
        .input('excludeExpiration', sql.VarChar(10), exclude.expiration)
        .input('excludeReportDate', sql.VarChar(10), exclude.reportDate)
        .input('otherLimit', sql.Int, otherLimit)
        .query<Record<string, unknown>>(PAST_SIGNALS_QUERY);

    return result.recordset.map((row) => ({
        reportDate: sqlDateToIso(row.report_date) as IsoDate,
        strike: toNumber(row.strike),
        expiration: sqlDateToIso(row.expiration),
        annualizedYield: toNumber(row.annualized_yield),
        strategyType: (row.strategy_type as string | null) ?? null,
        collateralBucket: (row.collateral_bucket as string | null) ?? null,
        tier: (row.tier as string | null) ?? null,
        isTopPick: Boolean(toNumber(row.is_top_pick)),
        ownedLiveContracts: Math.trunc(toNumber(row.owned_live_contracts) ?? 0),
        ownedPaperContracts: Math.trunc(toNumber(row.owned_paper_contracts) ?? 0),
    }));
}

const RECENT_SIGNALS_QUERY = `
DECLARE @cutoff DATE = (
    SELECT MIN(report_date)
    FROM (
        SELECT DISTINCT TOP (@tradingDays) report_date
        FROM opt.telegram_signal
        WHERE is_current = 1 AND parse_status = 'parsed'
        ORDER BY report_date DESC
    ) recent
);

SELECT DISTINCT s.report_date, s.strike, s.expiration
FROM opt.telegram_signal s
WHERE s.is_current = 1
  AND s.parse_status = 'parsed'
  AND s.option_right = 'P'
  AND s.symbol = @symbol
  AND s.report_date >= @cutoff
`;

const PG_RECENT_SIGNALS_QUERY = `
WITH recent AS (
    SELECT DISTINCT report_date
    FROM public.telegram_signal_mirror
    WHERE is_current = TRUE AND parse_status = 'parsed'
    ORDER BY report_date DESC
    LIMIT $2
),
cutoff AS (
    SELECT MIN(report_date) AS min_date FROM recent
)
SELECT DISTINCT s.report_date, s.strike, s.expiration
FROM public.telegram_signal_mirror s
CROSS JOIN cutoff c
WHERE s.is_current = TRUE
  AND s.parse_status = 'parsed'
  AND s.option_right = 'P'
  AND s.symbol = $1
  AND c.min_date IS NOT NULL
  AND s.report_date >= c.min_date
`;

export interface RecentSignalRow {
    strike: number | null;
    expiration: IsoDate | null;
}

export async function recentSignalsFor(
    target: DataTarget,
    symbol: string,
    tradingDays: number
): Promise<RecentSignalRow[]> {
    const rows: Record<string, unknown>[] = isPgAppTarget(target)
        ? (
              await getAppPgPool(target.pgApp).query<Record<string, unknown>>(PG_RECENT_SIGNALS_QUERY, [
                  symbol,
                  tradingDays,
              ])
          ).rows
        : (
              await (
                  await getPool(requireMssqlDb(target))
              )
                  .request()
                  .input('symbol', sql.VarChar(20), symbol)
                  .input('tradingDays', sql.Int, tradingDays)
                  .query<Record<string, unknown>>(RECENT_SIGNALS_QUERY)
          ).recordset;

    return rows.map((row) => ({
        strike: toNumber(row.strike),
        expiration: sqlDateToIso(row.expiration),
    }));
}

const OWNED_CONTRACTS_QUERY = `
SELECT COALESCE(SUM(contracts), 0) AS owned_contracts
FROM dbo.option_transactions
WHERE symbol = @symbol
  AND strike_price = @strike
  AND expiration_date = CAST(@expiration AS DATE)
  AND status = 'open'
    AND action = 'sell_to_open'
    AND (@reportDate IS NULL OR CAST(transaction_date AS DATE) = CAST(@reportDate AS DATE))
`;

/** Returns the open quantity for one contract, or zero when it is not owned. */
export async function ownedContractsFor(
    target: DataTarget,
    symbol: string,
    lookup: { strike: number; expiration: IsoDate; reportDate?: IsoDate | null }
): Promise<number> {
    if (isPgAppTarget(target)) {
        const positions = await fetchLocalOpenPositions(target);
        const upper = symbol.trim().toUpperCase();
        let total = 0;
        for (const pos of positions) {
            if (pos.symbol.trim().toUpperCase() !== upper) continue;
            if (Number(pos.strike_price) !== lookup.strike) continue;
            if (pos.expiration_date !== lookup.expiration) continue;
            if (lookup.reportDate && pos.transaction_date !== lookup.reportDate) continue;
            total += Number(pos.contracts) || 0;
        }
        return total;
    }

    const pool = await getPool(requireMssqlDb(target));
    const result = await pool
        .request()
        .input('symbol', sql.VarChar(20), symbol)
        .input('strike', sql.Decimal(18, 4), lookup.strike)
        .input('expiration', sql.VarChar(10), lookup.expiration)
        .input('reportDate', sql.VarChar(10), lookup.reportDate ?? null)
        .query<Record<string, unknown>>(OWNED_CONTRACTS_QUERY);

    return toNumber(result.recordset[0]?.owned_contracts) ?? 0;
}

const OUTCOME_QUERY = `
SELECT TOP 1
    report_date, executed_premium, current_mark, as_of_date, days_held,
    pnl_dollar, pnl_pct_of_premium, max_profit_capture_pct, max_profit_date,
    eod_mfe, eod_mae, days_to_50pct, is_final, moneyness_at_expiration
FROM opt.telegram_signal_outcome
WHERE symbol = @symbol
  AND option_right = 'P'
  AND strike = @strike
  AND expiration = CAST(@expiration AS DATE)
  AND report_date = CAST(@reportDate AS DATE)
ORDER BY computed_date DESC
`;

const PG_OUTCOME_QUERY = `
SELECT
    report_date, executed_premium, current_mark, as_of_date, days_held,
    pnl_dollar, pnl_pct_of_premium, max_profit_capture_pct, max_profit_date,
    eod_mfe, eod_mae, days_to_50pct, is_final, moneyness_at_expiration
FROM public.signal_outcome
WHERE symbol = $1
  AND option_right = 'P'
  AND strike = $2
  AND expiration = $3::date
  AND report_date = $4::date
ORDER BY computed_date DESC
LIMIT 1
`;

export interface OutcomeLookup {
    strike: number;
    expiration: IsoDate;
    reportDate: IsoDate;
}

const MONEYNESS: Record<string, Moneyness> = { ITM: 'itm', OTM: 'otm', ATM: 'atm' };

export async function outcomeFor(
    target: DataTarget,
    symbol: string,
    lookup: OutcomeLookup
): Promise<SignalOutcome | null> {
    const row: Record<string, unknown> | undefined = isPgAppTarget(target)
        ? (
              await getAppPgPool(target.pgApp).query<Record<string, unknown>>(PG_OUTCOME_QUERY, [
                  symbol,
                  lookup.strike,
                  lookup.expiration,
                  lookup.reportDate,
              ])
          ).rows[0]
        : (
              await (
                  await getPool(requireMssqlDb(target))
              )
                  .request()
                  .input('symbol', sql.VarChar(20), symbol)
                  .input('strike', sql.Decimal(18, 4), lookup.strike)
                  .input('expiration', sql.VarChar(10), lookup.expiration)
                  .input('reportDate', sql.VarChar(10), lookup.reportDate)
                  .query<Record<string, unknown>>(OUTCOME_QUERY)
          ).recordset[0];

    if (!row) return null;

    const entryPremium = toNumber(row.executed_premium);
    const worstProfit = toNumber(row.eod_mae);

    return {
        reportDate: sqlDateToIso(row.report_date) as IsoDate,
        entryPremium,
        mark: toNumber(row.current_mark),
        asOf: sqlDateToIso(row.as_of_date),
        daysHeld: toNumber(row.days_held),
        profit: toNumber(row.pnl_dollar),
        premiumKept: toNumber(row.pnl_pct_of_premium),
        bestPremiumKept: toNumber(row.max_profit_capture_pct),
        bestProfit: toNumber(row.eod_mfe),
        bestOn: sqlDateToIso(row.max_profit_date),
        worstPremiumKept: worstProfit === null || !entryPremium ? null : worstProfit / (entryPremium * 100),
        worstProfit,
        daysToHalf: toNumber(row.days_to_50pct),
        settled: row.is_final === true || row.is_final === 1,
        moneynessAtExpiration: MONEYNESS[String(row.moneyness_at_expiration ?? '')] ?? null,
    };
}
