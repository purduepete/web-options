import sql from 'mssql';
import type { DaySignals, IsoDate, Trade } from '@weboptions/shared';
import { isPgAppTarget, requireMssqlDb, type AppConfig, type DataTarget, type DbConfig } from '../config';
import { getPool } from '../db';
import { fetchLocalOpenPositions, indexOpenPositionsBySignal, positionMatchKey } from '../localFeedClient';
import { getAppPgPool } from '../pgDb';
import { addDays, mondayOf, toIsoDate } from '../weeks';
import { groupIntoDays, sqlDateToIso, toTrade, type SignalRow } from './shape';
import {
    EARLIEST_DATE_QUERY,
    EXISTS_QUERY,
    PG_EARLIEST_DATE_QUERY,
    PG_EXISTS_QUERY,
    PG_SIGNAL_DATES_QUERY,
    PG_SIGNAL_QUERY,
    SIGNAL_DATES_QUERY,
    SIGNAL_QUERY,
} from './sql';

async function requestFor(db: DbConfig): Promise<sql.Request> {
    const pool = await getPool(db);
    return pool.request();
}

function bindWeek(request: sql.Request, monday: Date): sql.Request {
    return request
        .input('weekStart', sql.VarChar(10), toIsoDate(monday))
        .input('weekEnd', sql.VarChar(10), toIsoDate(addDays(monday, 4)));
}

/**
 * The same two parameters over an arbitrary span. Separate from bindWeek because
 * that one derives its end from its start (monday + 4) and would silently clip a
 * multi-week range down to five days. Strings, for the reason sql.ts explains.
 */
function bindRange(request: sql.Request, from: IsoDate, to: IsoDate): sql.Request {
    return request.input('weekStart', sql.VarChar(10), from).input('weekEnd', sql.VarChar(10), to);
}

async function attachOwnedCounts(config: AppConfig, rows: SignalRow[]): Promise<SignalRow[]> {
    if (rows.length === 0) return rows;
    const positions = await fetchLocalOpenPositions(config);
    if (positions.length === 0) return rows;

    const index = indexOpenPositionsBySignal(positions);
    return rows.map((row) => {
        const strike = typeof row.strike === 'number' ? row.strike : Number(row.strike);
        const key = positionMatchKey(
            row.symbol,
            Number.isFinite(strike) ? strike : null,
            sqlDateToIso(row.expiration),
            sqlDateToIso(row.report_date)
        );
        const counts = key ? index.get(key) : undefined;
        if (!counts) return row;
        return {
            ...row,
            owned_live_contracts: counts.live,
            owned_paper_contracts: counts.paper,
        };
    });
}

export async function fetchWeek(target: DataTarget, monday: Date): Promise<DaySignals[]> {
    const from = toIsoDate(monday);
    const to = toIsoDate(addDays(monday, 4));
    if (isPgAppTarget(target)) {
        const pool = getAppPgPool(target.pgApp);
        const result = await pool.query<SignalRow>(PG_SIGNAL_QUERY, [from, to]);
        const enriched = await attachOwnedCounts(target, result.rows);
        return groupIntoDays(enriched, monday);
    }
    const request = bindWeek(await requestFor(requireMssqlDb(target)), monday);
    const result = await request.query<SignalRow>(SIGNAL_QUERY);
    return groupIntoDays(result.recordset, monday);
}

/**
 * Rows across a span, ungrouped. The summary needs each row's own report_date to
 * file it under a week, and a Trade carries no date.
 */
export async function fetchRange(target: DataTarget, from: IsoDate, to: IsoDate): Promise<SignalRow[]> {
    if (isPgAppTarget(target)) {
        const pool = getAppPgPool(target.pgApp);
        const result = await pool.query<SignalRow>(PG_SIGNAL_QUERY, [from, to]);
        return attachOwnedCounts(target, result.rows);
    }
    const request = bindRange(await requestFor(requireMssqlDb(target)), from, to);
    const result = await request.query<SignalRow>(SIGNAL_QUERY);
    return result.recordset;
}

/**
 * One signal, for opening the drill-in on a contract whose week is not loaded.
 *
 * Reuses the week query over a single day rather than adding SQL of its own, so the
 * Trade this returns is built the same way as every other, down to the tier dedup and
 * the ownership join. A day is tens of rows, so narrowing it here costs nothing.
 */
export async function fetchSignal(
    target: DataTarget,
    lookup: { symbol: string; reportDate: IsoDate; strike: number; expiration: IsoDate }
): Promise<Trade | null> {
    const rows = await fetchRange(target, lookup.reportDate, lookup.reportDate);
    const match = rows.find(
        (row) =>
            row.symbol === lookup.symbol &&
            Number(row.strike) === lookup.strike &&
            sqlDateToIso(row.expiration) === lookup.expiration
    );
    return match ? toTrade(match) : null;
}

/** Every date with signals, ascending. Small: one row per trading day, ever. */
export async function signalDates(target: DataTarget): Promise<IsoDate[]> {
    const rawRows: { report_date: unknown }[] = isPgAppTarget(target)
        ? (await getAppPgPool(target.pgApp).query<{ report_date: unknown }>(PG_SIGNAL_DATES_QUERY)).rows
        : (await (await requestFor(requireMssqlDb(target))).query<{ report_date: unknown }>(SIGNAL_DATES_QUERY))
              .recordset;

    const dates: IsoDate[] = [];
    for (const row of rawRows) {
        const iso = sqlDateToIso(row.report_date);
        if (iso) dates.push(iso);
    }
    return dates;
}

export async function weekHasData(target: DataTarget, monday: Date): Promise<boolean> {
    if (isPgAppTarget(target)) {
        const pool = getAppPgPool(target.pgApp);
        const result = await pool.query(PG_EXISTS_QUERY, [toIsoDate(monday), toIsoDate(addDays(monday, 4))]);
        return result.rows.length > 0;
    }
    const request = bindWeek(await requestFor(requireMssqlDb(target)), monday);
    const result = await request.query(EXISTS_QUERY);
    return result.recordset.length > 0;
}

export async function earliestWeekMonday(target: DataTarget): Promise<IsoDate | null> {
    const earliest: unknown = isPgAppTarget(target)
        ? (await getAppPgPool(target.pgApp).query<{ earliest: unknown }>(PG_EARLIEST_DATE_QUERY)).rows[0]?.earliest
        : (await (await requestFor(requireMssqlDb(target))).query<{ earliest: unknown }>(EARLIEST_DATE_QUERY))
              .recordset[0]?.earliest;

    if (earliest === null || earliest === undefined) return null;
    const isoDate = sqlDateToIso(earliest);
    if (!isoDate) return null;
    const [year, month, day] = isoDate.split('-').map(Number);
    if (!year || !month || !day) return null;
    const asLocal = new Date(year, month - 1, day);
    return toIsoDate(mondayOf(asLocal));
}
