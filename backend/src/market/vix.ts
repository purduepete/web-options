import type { VixQuote } from '@weboptions/shared';
import { isPgAppTarget, requireMssqlDb, type DataTarget } from '../config';
import { getPool } from '../db';
import { fetchLocalVix } from '../localFeedClient';
import { sqlDateToIso } from '../signals/shape';

/**
 * In local PostgreSQL mode (`config.pgApp`), VIX is read from WebPortfolio's
 * loopback `/api/local-feed/vix` endpoint (backed by `signals.vix_latest`).
 * In legacy Azure SQL mode, it reads `dbo.stock_price` directly.
 */

const VIX_QUERY = `
SELECT TOP 2 current_price, system_date
FROM dbo.stock_price
WHERE symbol = 'VIX' AND current_price IS NOT NULL
ORDER BY system_date DESC
`;

interface VixRow {
    current_price: unknown;
    system_date: unknown;
}

function toNumber(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    const parsed = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

export async function readVix(target: DataTarget): Promise<VixQuote | null> {
    if (isPgAppTarget(target)) {
        return fetchLocalVix(target);
    }

    const pool = await getPool(requireMssqlDb(target));
    const result = await pool.request().query<VixRow>(VIX_QUERY);
    const row = result.recordset[0];
    if (!row) return null;

    const value = toNumber(row.current_price);
    const asOf = sqlDateToIso(row.system_date);
    // A row without a usable figure or date describes nothing, so it is no row.
    if (value === null || asOf === null) return null;

    // A day change wants the day before, so a second row from the same date is no
    // help — the job ran twice rather than the market having closed twice.
    const prior = result.recordset[1];
    const priorDate = prior ? sqlDateToIso(prior.system_date) : null;
    const previousValue = prior && priorDate !== null && priorDate !== asOf ? toNumber(prior.current_price) : null;

    return { value, asOf, previousValue };
}
