import sql from 'mssql';
import type { CalendarSummary, CalendarWeek, MacroNote } from '@weboptions/shared';
import { isPgAppTarget, requireMssqlDb, type DataTarget } from '../config';
import { getPool } from '../db';
import { getAppPgPool } from '../pgDb';
import { sqlDateToIso } from '../signals/shape';

const INDEX_QUERY = `
SELECT w.publish_date, w.week_start, w.week_end, w.title,
       (SELECT COUNT(*)
        FROM opt.calendar_day d
        JOIN opt.calendar_trade t ON t.day_id = d.id
        WHERE d.week_id = w.id) AS trade_count
FROM opt.calendar_week w
ORDER BY w.publish_date DESC
`;

const WEEK_QUERY = `
SELECT TOP 1 id, publish_date, week_start, week_end, title, macro
FROM opt.calendar_week
WHERE publish_date = CAST(@publishDate AS DATE)
`;

const DAYS_QUERY = `
SELECT d.id, d.day_name, d.day_date, d.[rule], d.[event], d.sort_order
FROM opt.calendar_day d
WHERE d.week_id = @weekId
ORDER BY d.sort_order
`;

const TRADES_QUERY = `
SELECT t.day_id, t.ticker, t.option_right, t.strike, t.expiry, t.dte, t.delta,
       t.ann_yield, t.premium, t.collateral, t.risk, t.note, t.sort_order
FROM opt.calendar_trade t
JOIN opt.calendar_day d ON d.id = t.day_id
WHERE d.week_id = @weekId
ORDER BY t.day_id, t.sort_order
`;

const PG_INDEX_QUERY = `
SELECT w.publish_date, w.week_start, w.week_end, w.title,
       (SELECT COUNT(*)
        FROM public.calendar_day d
        JOIN public.calendar_trade t ON t.day_id = d.id
        WHERE d.week_id = w.id) AS trade_count
FROM public.calendar_week w
ORDER BY w.publish_date DESC
`;

const PG_WEEK_QUERY = `
SELECT id, publish_date, week_start, week_end, title, macro
FROM public.calendar_week
WHERE publish_date = $1::date
LIMIT 1
`;

const PG_DAYS_QUERY = `
SELECT d.id, d.day_name, d.day_date, d."rule", d."event", d.sort_order
FROM public.calendar_day d
WHERE d.week_id = $1
ORDER BY d.sort_order
`;

const PG_TRADES_QUERY = `
SELECT t.day_id, t.ticker, TRIM(t.option_right) AS option_right, t.strike, t.expiry, t.dte, t.delta,
       t.ann_yield, t.premium, t.collateral, t.risk, t.note, t.sort_order
FROM public.calendar_trade t
JOIN public.calendar_day d ON d.id = t.day_id
WHERE d.week_id = $1
ORDER BY t.day_id, t.sort_order
`;

function toNumber(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    const parsed = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

/** A macro column that is somehow not an array must not take the page down. */
function parseMacro(value: unknown): MacroNote[] {
    if (Array.isArray(value)) return value as MacroNote[];
    if (typeof value !== 'string' || !value.trim()) return [];
    try {
        const parsed: unknown = JSON.parse(value);
        return Array.isArray(parsed) ? (parsed as MacroNote[]) : [];
    } catch {
        return [];
    }
}

function buildCalendarWeek(
    weekRow: Record<string, unknown>,
    dayRows: Record<string, unknown>[],
    tradeRows: Record<string, unknown>[]
): CalendarWeek {
    const tradesByDay = new Map<number, CalendarWeek['days'][number]['trades']>();
    for (const row of tradeRows) {
        const dayId = Number(row.day_id);
        const bucket = tradesByDay.get(dayId) ?? [];
        bucket.push({
            ticker: String(row.ticker),
            optionRight: String(row.option_right).trim() === 'C' ? 'C' : 'P',
            strike: toNumber(row.strike),
            expiry: sqlDateToIso(row.expiry),
            dte: toNumber(row.dte),
            delta: toNumber(row.delta),
            annualizedYield: toNumber(row.ann_yield),
            premium: toNumber(row.premium),
            collateral: toNumber(row.collateral),
            risk: (row.risk as string | null) ?? null,
            note: (row.note as string | null) ?? null,
        });
        tradesByDay.set(dayId, bucket);
    }

    return {
        publishDate: sqlDateToIso(weekRow.publish_date)!,
        weekStart: sqlDateToIso(weekRow.week_start)!,
        weekEnd: sqlDateToIso(weekRow.week_end)!,
        title: typeof weekRow.title === 'string' ? weekRow.title : null,
        macro: parseMacro(weekRow.macro),
        // Empty days still render: the rule and event are the point of an empty day.
        days: dayRows.map((row) => ({
            name: String(row.day_name),
            date: sqlDateToIso(row.day_date)!,
            rule: (row.rule as string | null) ?? null,
            event: (row.event as string | null) ?? null,
            trades: tradesByDay.get(Number(row.id)) ?? [],
        })),
    };
}

export async function listCalendars(target: DataTarget): Promise<CalendarSummary[]> {
    const rows: Record<string, unknown>[] = isPgAppTarget(target)
        ? (await getAppPgPool(target.pgApp).query<Record<string, unknown>>(PG_INDEX_QUERY)).rows
        : (await (await getPool(requireMssqlDb(target))).request().query<Record<string, unknown>>(INDEX_QUERY))
              .recordset;

    return rows.map((row) => ({
        publishDate: sqlDateToIso(row.publish_date)!,
        weekStart: sqlDateToIso(row.week_start)!,
        weekEnd: sqlDateToIso(row.week_end)!,
        title: typeof row.title === 'string' ? row.title : null,
        tradeCount: toNumber(row.trade_count) ?? 0,
    }));
}

export async function fetchCalendar(target: DataTarget, publishDate: string): Promise<CalendarWeek | null> {
    if (isPgAppTarget(target)) {
        const pool = getAppPgPool(target.pgApp);
        const weekResult = await pool.query<Record<string, unknown>>(PG_WEEK_QUERY, [publishDate]);
        const weekRow = weekResult.rows[0];
        if (!weekRow) return null;
        const weekId = Number(weekRow.id);
        const [dayResult, tradeResult] = await Promise.all([
            pool.query<Record<string, unknown>>(PG_DAYS_QUERY, [weekId]),
            pool.query<Record<string, unknown>>(PG_TRADES_QUERY, [weekId]),
        ]);
        return buildCalendarWeek(weekRow, dayResult.rows, tradeResult.rows);
    }

    const pool = await getPool(requireMssqlDb(target));
    const result = await pool
        .request()
        .input('publishDate', sql.VarChar(10), publishDate)
        .query<Record<string, unknown>>(WEEK_QUERY);
    const weekRow = result.recordset[0];
    if (!weekRow) return null;

    const weekId = weekRow.id as number;
    const [dayResult, tradeResult] = await Promise.all([
        pool.request().input('weekId', sql.Int, weekId).query<Record<string, unknown>>(DAYS_QUERY),
        pool.request().input('weekId', sql.Int, weekId).query<Record<string, unknown>>(TRADES_QUERY),
    ]);
    return buildCalendarWeek(weekRow, dayResult.recordset, tradeResult.recordset);
}
