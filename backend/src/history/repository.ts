import type { PoolClient } from 'pg';
import type { ContractSearchResponse, HistoryContract, HistoryPoint, HistoryResponse } from '@weboptions/shared';
import type { AppConfig } from '../config';
import { withHistory } from './db';
import { readSchedule } from './schedule';
import type { ScheduleSlot } from './schedule';
import { analyzeHistory, isExcludedCapture, type AnalysisRow } from './analysis';
import { findOverrides, type OverrideRow } from './overrides';

export const MAX_DATES = 93;
export const MAX_POINTS = 10000;

export class HistoryRangeError extends Error {}

const CONTRACTS = `
WITH eligible AS (
 SELECT c.contract_key, c.symbol, c.expiration, c.strike
 FROM public.broker_contract c
 WHERE EXISTS (SELECT 1 FROM public.option_owner o WHERE o.contract_key=c.contract_key
               AND o.source_kind IN ('signal','vader_contract'))
    OR EXISTS (SELECT 1 FROM public.option_capture_owner o WHERE o.contract_key=c.contract_key
               AND o.source_kind IN ('signal','vader_contract'))
    OR EXISTS (SELECT 1 FROM public.vader_contract v
               WHERE (CASE WHEN v.symbol IN ('BRK-B','BRK.B','BRKB') THEN 'BRKB' ELSE v.symbol END)=c.symbol
               AND v.expiration=c.expiration AND v.strike=c.strike
               AND (CASE WHEN v.symbol IN ('BRK-B','BRK.B','BRKB')
                         THEN 'BRKB  ' || substring(v.occ_symbol FROM 7) ELSE v.occ_symbol END)=c.contract_key)
)`;

interface ContractRow {
    contract_key: string;
    symbol: string;
    expiration: string;
    strike: string;
    added: string | null;
    tier: string | null;
    tiers: string[] | null;
    top_pick: boolean | null;
    underlying_price: string | null;
    underlying_at: Date | null;
    captured_percent: string | null;
}

const VADER_MATCH = `(CASE WHEN v.symbol IN ('BRK-B','BRK.B','BRKB')
               THEN 'BRKB  ' || substring(v.occ_symbol FROM 7) ELSE v.occ_symbol END)=e.contract_key`;

// One row per contract: its first signal date, with that day's tier and top-pick flag.
const FIRST_SIGNAL = `
   SELECT COALESCE(min(g.report_date), min(v.first_seen))::text AS added,
          (array_agg(lower(g.tier) ORDER BY g.report_date, lower(g.tier))
             FILTER (WHERE g.tier IS NOT NULL))[1] AS tier,
          array_agg(DISTINCT lower(g.tier)) FILTER (WHERE g.tier IS NOT NULL) AS tiers,
          (array_agg(g.is_top_pick ORDER BY g.report_date, g.is_top_pick DESC)
             FILTER (WHERE g.report_date IS NOT NULL))[1] AS top_pick
   FROM public.vader_contract v LEFT JOIN public.vader_signal g ON g.contract_key=v.contract_key
   WHERE ${VADER_MATCH}`;

const contractColumns = (signals: string) => `e.contract_key,e.symbol,e.expiration::text,e.strike,
 s.added,s.tier,s.tiers,s.top_pick,u.underlying_price,u.underlying_at,
 CASE WHEN b.entry_mark_per_share > 0 THEN
   (b.entry_mark_per_share - m.mark_per_share) / b.entry_mark_per_share * 100
 END AS captured_percent FROM eligible e
 LEFT JOIN LATERAL (${signals}
 ) s ON true
 LEFT JOIN LATERAL (
   SELECT q.underlying_price, COALESCE(q.price_received_at, r.scheduled_at) AS underlying_at
   FROM public.broker_option_quote q
   JOIN public.option_collection_run r ON r.id=q.run_id
   WHERE q.contract_key=e.contract_key AND q.underlying_price IS NOT NULL AND r.session_date <= e.expiration
   ORDER BY r.scheduled_at DESC, r.id DESC LIMIT 1
 ) u ON true
 LEFT JOIN LATERAL (
   SELECT g.entry_mark_per_share,g.captured_at
   FROM public.history_signal_entry g JOIN public.vader_contract v ON v.contract_key=g.contract_key
   WHERE ${VADER_MATCH} AND g.report_date=s.added::date AND g.entry_mark_per_share IS NOT NULL
   ORDER BY g.captured_at ASC NULLS LAST,g.entry_mark_per_share,g.entry_delta LIMIT 1
 ) b ON true
 LEFT JOIN LATERAL (
   SELECT q.mark_per_share
   FROM public.broker_option_quote q JOIN public.option_collection_run r ON r.id=q.run_id
   WHERE q.contract_key=e.contract_key AND q.price_status='ok' AND q.mark_per_share >= 0
     AND r.session_date BETWEEN s.added::date AND e.expiration
     AND r.scheduled_at >= COALESCE(b.captured_at, s.added::date::timestamp AT TIME ZONE 'America/Los_Angeles')
     AND r.scheduled_at <= CURRENT_TIMESTAMP
   ORDER BY r.scheduled_at DESC,r.id DESC LIMIT 1
 ) m ON true`;

// One row per contract per signal date, as Live Signals lists them. A contract never
// signaled falls back to a single row on the date it was first seen. Each VADER row's
// broker key is computed once, and the symbol filter runs before eligibility so a
// filtered search never probes option_capture_owner (over a million rows) beyond its
// own symbols. The mapped check comes first because it settles nearly every contract.
const MAPPED = `
WITH mapped AS MATERIALIZED (
 SELECT v.contract_key AS vader_key, v.expiration, v.strike, v.first_seen,
        CASE WHEN v.symbol IN ('BRK-B','BRK.B','BRKB') THEN 'BRKB' ELSE v.symbol END AS symbol,
        CASE WHEN v.symbol IN ('BRK-B','BRK.B','BRKB')
             THEN 'BRKB  ' || substring(v.occ_symbol FROM 7) ELSE v.occ_symbol END AS broker_key
 FROM public.vader_contract v
)`;

const IS_ELIGIBLE = `(EXISTS (SELECT 1 FROM mapped m WHERE m.broker_key=c.contract_key AND m.symbol=c.symbol
              AND m.expiration=c.expiration AND m.strike=c.strike)
   OR EXISTS (SELECT 1 FROM public.option_owner o WHERE o.contract_key=c.contract_key
              AND o.source_kind IN ('signal','vader_contract'))
   OR EXISTS (SELECT 1 FROM public.option_capture_owner o WHERE o.contract_key=c.contract_key
              AND o.source_kind IN ('signal','vader_contract')))`;

// Every signal date for every contract at once, keyed by broker key so BRK aliases merge.
const SIGNALS = `, signals AS (
 SELECT m.broker_key, g.report_date::text AS added,
        (array_agg(lower(g.tier) ORDER BY lower(g.tier)) FILTER (WHERE g.tier IS NOT NULL))[1] AS tier,
        array_agg(DISTINCT lower(g.tier)) FILTER (WHERE g.tier IS NOT NULL) AS tiers,
        bool_or(g.is_top_pick) AS top_pick,
        array_agg(DISTINCT m.vader_key) AS vader_keys
 FROM mapped m JOIN public.vader_signal g ON g.contract_key=m.vader_key
 WHERE g.report_date IS NOT NULL
 GROUP BY m.broker_key, g.report_date
 UNION ALL
 SELECT m.broker_key, min(m.first_seen)::text, NULL, NULL, false, NULL
 FROM mapped m
 GROUP BY m.broker_key
 HAVING NOT bool_or(EXISTS (SELECT 1 FROM public.vader_signal g
          WHERE g.contract_key=m.vader_key AND g.report_date IS NOT NULL))
)`;

const SEARCH_ORDER = `l.added DESC NULLS LAST,
   CASE WHEN l.top_pick THEN 0 WHEN l.tier='conservative' THEN 1 WHEN l.tier='balanced' THEN 2
        WHEN l.tier='aggressive' THEN 3 ELSE 4 END,
   l.expiration,l.symbol,l.strike,l.contract_key`;

// Sort and page on the cheap signal columns, then price only the page's rows. Runs are
// numbered in (scheduled_at, id) order. Each contract's quotes are probed by key in only
// the ten latest runs its bounds allow; the latest qualifying quote there is the answer,
// since every qualifying quote outside that window is older. A contract with none in the
// window falls back to an ordered search of its own quotes. Reading every quote for a full
// page took several seconds in production.
const SEARCH = `${MAPPED}, eligible AS (
 SELECT c.contract_key, c.symbol, c.expiration, c.strike
 FROM public.broker_contract c
 WHERE c.symbol ILIKE $1 AND ${IS_ELIGIBLE}
)${SIGNALS}, listed AS MATERIALIZED (
 SELECT l.contract_key,l.symbol,l.expiration,l.strike,
        s.added,s.tier,s.tiers,s.top_pick,s.vader_keys
 FROM eligible l LEFT JOIN signals s ON s.broker_key=l.contract_key
 ORDER BY s.added DESC NULLS LAST,
   CASE WHEN s.top_pick THEN 0 WHEN s.tier='conservative' THEN 1 WHEN s.tier='balanced' THEN 2
        WHEN s.tier='aggressive' THEN 3 ELSE 4 END,
   l.expiration,l.symbol,l.strike,l.contract_key
 OFFSET $2 LIMIT $3
), runs AS MATERIALIZED (
 SELECT r.id, r.session_date, r.scheduled_at, row_number() OVER (ORDER BY r.scheduled_at, r.id) AS seq
 FROM public.option_collection_run r
), recent_runs AS MATERIALIZED (
 SELECT x.expiration, w.id, w.seq, w.scheduled_at
 FROM (SELECT DISTINCT expiration FROM listed) x
 CROSS JOIN LATERAL (
   SELECT r.id, r.seq, r.scheduled_at
   FROM runs r WHERE r.session_date <= x.expiration ORDER BY r.seq DESC LIMIT 10) w
), recent_past_runs AS MATERIALIZED (
 SELECT x.expiration, w.id, w.seq, w.session_date, w.scheduled_at
 FROM (SELECT DISTINCT expiration FROM listed) x
 CROSS JOIN LATERAL (
   SELECT r.id, r.seq, r.session_date, r.scheduled_at
   FROM runs r WHERE r.session_date <= x.expiration AND r.scheduled_at <= CURRENT_TIMESTAMP
   ORDER BY r.seq DESC LIMIT 10) w
), entries AS (
 SELECT DISTINCT ON (l.contract_key, l.added) l.contract_key, l.added, g.entry_mark_per_share, g.captured_at
 FROM listed l CROSS JOIN LATERAL unnest(l.vader_keys) k(vader_key)
 JOIN public.history_signal_entry g ON g.contract_key=k.vader_key AND g.report_date=l.added::date
 WHERE g.entry_mark_per_share IS NOT NULL
 ORDER BY l.contract_key, l.added, g.captured_at ASC NULLS LAST, g.entry_mark_per_share, g.entry_delta
), recent_underlying AS (
 SELECT DISTINCT ON (k.contract_key) k.contract_key, q.underlying_price,
        COALESCE(q.price_received_at, w.scheduled_at) AS underlying_at
 FROM (SELECT DISTINCT contract_key, expiration FROM listed) k
 JOIN recent_runs w ON w.expiration=k.expiration
 CROSS JOIN LATERAL (SELECT q.underlying_price, q.price_received_at FROM public.broker_option_quote q
   WHERE q.run_id=w.id AND q.contract_key=k.contract_key OFFSET 0) q
 WHERE q.underlying_price IS NOT NULL
 ORDER BY k.contract_key, w.seq DESC
), recent_mark AS (
 SELECT DISTINCT ON (l.contract_key, l.added) l.contract_key, l.added, q.mark_per_share
 FROM listed l
 JOIN entries e ON e.contract_key=l.contract_key AND e.added=l.added AND e.entry_mark_per_share > 0
 JOIN recent_past_runs w ON w.expiration=l.expiration AND w.session_date >= l.added::date
   AND w.scheduled_at >= COALESCE(e.captured_at, l.added::date::timestamp AT TIME ZONE 'America/Los_Angeles')
 CROSS JOIN LATERAL (SELECT q.mark_per_share FROM public.broker_option_quote q
   WHERE q.run_id=w.id AND q.contract_key=l.contract_key
     AND q.price_status='ok' AND q.mark_per_share >= 0 OFFSET 0) q
 ORDER BY l.contract_key, l.added, w.seq DESC
)
SELECT l.contract_key,l.symbol,l.expiration::text,l.strike,
 l.added,l.tier,l.tiers,l.top_pick,
 COALESCE(ru.underlying_price, uf.underlying_price) AS underlying_price,
 COALESCE(ru.underlying_at, uf.underlying_at) AS underlying_at,
 CASE WHEN e.entry_mark_per_share > 0 THEN
   (e.entry_mark_per_share - COALESCE(rm.mark_per_share, mf.mark_per_share)) / e.entry_mark_per_share * 100
 END AS captured_percent
FROM listed l
LEFT JOIN entries e ON e.contract_key=l.contract_key AND e.added=l.added
LEFT JOIN recent_underlying ru ON ru.contract_key=l.contract_key
LEFT JOIN LATERAL (
   SELECT q.underlying_price, COALESCE(q.price_received_at, r.scheduled_at) AS underlying_at
   FROM public.broker_option_quote q
   JOIN public.option_collection_run r ON r.id=q.run_id
   WHERE ru.contract_key IS NULL
     AND q.contract_key=l.contract_key AND q.underlying_price IS NOT NULL AND r.session_date <= l.expiration
   ORDER BY r.scheduled_at DESC, r.id DESC LIMIT 1
) uf ON true
LEFT JOIN recent_mark rm ON rm.contract_key=l.contract_key AND rm.added=l.added
LEFT JOIN LATERAL (
   SELECT q.mark_per_share
   FROM public.broker_option_quote q JOIN public.option_collection_run r ON r.id=q.run_id
   WHERE rm.contract_key IS NULL AND e.entry_mark_per_share > 0
     AND q.contract_key=l.contract_key AND q.price_status='ok' AND q.mark_per_share >= 0
     AND r.session_date BETWEEN l.added::date AND l.expiration
     AND r.scheduled_at >= COALESCE(e.captured_at, l.added::date::timestamp AT TIME ZONE 'America/Los_Angeles')
     AND r.scheduled_at <= CURRENT_TIMESTAMP
   ORDER BY r.scheduled_at DESC,r.id DESC LIMIT 1
) mf ON true
ORDER BY ${SEARCH_ORDER}`;

const UNMAPPED = `${MAPPED}
SELECT count(*) FROM mapped v WHERE NOT EXISTS (
 SELECT 1 FROM public.broker_contract c WHERE c.contract_key=v.broker_key AND ${IS_ELIGIBLE})`;

function contract(row: ContractRow): HistoryContract {
    return {
        key: row.contract_key,
        symbol: row.symbol,
        expiration: row.expiration,
        strike: Number(row.strike),
        added: row.added,
        tier: row.tier,
        tiers: row.tiers ?? [],
        topPick: row.top_pick === true,
        underlyingPrice: row.underlying_price === null ? null : Number(row.underlying_price),
        underlyingAt: row.underlying_at === null ? null : new Date(row.underlying_at).toISOString(),
        capturedPercent: row.captured_percent == null ? null : Number(row.captured_percent),
    };
}

export async function searchContracts(
    config: AppConfig,
    query: string,
    offset: number,
    limit: number
): Promise<ContractSearchResponse> {
    return withHistory(config, async (db) => {
        const rows = await db.query<ContractRow>(SEARCH, [`${query}%`, offset, limit + 1]);
        const unmapped = await db.query<{ count: string }>(UNMAPPED);
        return {
            items: rows.rows.slice(0, limit).map(contract),
            hasMore: rows.rows.length > limit,
            unmappedContracts: Number(unmapped.rows[0]?.count ?? 0),
        };
    });
}

async function findContract(db: PoolClient, key: string): Promise<HistoryContract | null> {
    const result = await db.query<ContractRow>(
        `${CONTRACTS} SELECT ${contractColumns(FIRST_SIGNAL)} WHERE e.contract_key=$1`,
        [key]
    );
    return result.rows[0] ? contract(result.rows[0]) : null;
}

export async function historyDates(config: AppConfig, key: string): Promise<string[] | null> {
    return withHistory(config, async (db) => {
        if (!(await findContract(db, key))) return null;
        const result = await db.query<{ date: string }>(
            `SELECT DISTINCT r.session_date::text AS date FROM public.broker_option_quote q
             JOIN public.option_collection_run r ON r.id=q.run_id WHERE q.contract_key=$1
             AND ((q.price_status='ok' AND q.mark_per_share IS NOT NULL)
               OR (q.delta_status='ok' AND q.delta IS NOT NULL)) ORDER BY date DESC`,
            [key]
        );
        return result.rows.map((row) => row.date);
    });
}

export interface QuoteRow {
    run_id: string;
    session_date: string;
    scheduled_at: Date;
    capture_kind: string;
    status: string;
    discovery_status: string;
    contract_key: string | null;
    mark_per_share: string | null;
    delta: string | null;
    underlying_price: string | null;
    price_status: string | null;
    delta_status: string | null;
    price_flags: string[] | null;
    delta_flags: string[] | null;
    provider_quote_time: Date | null;
    delta_event_time: Date | null;
    price_received_at: Date | null;
    delta_received_at: Date | null;
    eligible: boolean;
}

export function buildTimeline(
    rows: QuoteRow[],
    schedule: ScheduleSlot[],
    expiration: string,
    now = Date.now()
): { points: HistoryPoint[]; coverage: HistoryResponse['coverage'] } {
    const points: HistoryPoint[] = [];
    const overrides = findOverrides(rows);
    const existing = new Set(rows.map((row) => `${row.scheduled_at.getTime()}|${row.capture_kind}`));
    const coverage = {
        observations: 0,
        validPrices: 0,
        validDeltas: 0,
        knownExpected: 0,
        knownPriceGaps: 0,
        knownDeltaGaps: 0,
        unknownSlots: 0,
    };
    for (const row of rows) {
        if (isExcludedCapture(row.scheduled_at)) continue;
        const mark = row.price_status === 'ok' && row.mark_per_share !== null ? Number(row.mark_per_share) : null;
        const delta = row.delta_status === 'ok' && row.delta !== null ? Number(row.delta) : null;
        const known = row.eligible && row.contract_key !== null;
        if (row.contract_key !== null) coverage.observations++;
        if (mark !== null) coverage.validPrices++;
        if (delta !== null) coverage.validDeltas++;
        if (known) {
            coverage.knownExpected++;
            if (mark === null) coverage.knownPriceGaps++;
            if (delta === null) coverage.knownDeltaGaps++;
        } else coverage.unknownSlots++;
        points.push({
            time: row.scheduled_at.getTime(),
            sessionDate: row.session_date,
            kind: row.capture_kind,
            mark,
            delta,
            underlyingPrice:
                row.price_status === 'ok' && row.underlying_price !== null ? Number(row.underlying_price) : null,
            priceTime: row.provider_quote_time?.toISOString() ?? null,
            deltaTime: row.delta_event_time?.toISOString() ?? null,
            priceReceivedAt: row.price_received_at?.toISOString() ?? null,
            deltaReceivedAt: row.delta_received_at?.toISOString() ?? null,
            flags: [...new Set([...(row.price_flags ?? []), ...(row.delta_flags ?? [])])],
            reason: !known
                ? `Unknown eligibility (${row.status}; discovery ${row.discovery_status})`
                : mark === null || delta === null
                  ? `Incomplete quote (price ${row.price_status}; delta ${row.delta_status})`
                  : null,
            ...(overrides.has(row) ? { overrides: overrides.get(row) } : {}),
        });
    }
    for (const slot of schedule) {
        const time = Date.parse(slot.scheduledAt);
        if (time > now || slot.sessionDate > expiration || existing.has(`${time}|${slot.captureKind}`)) continue;
        if (isExcludedCapture(time)) continue;
        coverage.unknownSlots++;
        points.push({
            time,
            sessionDate: slot.sessionDate,
            kind: slot.captureKind,
            mark: null,
            delta: null,
            underlyingPrice: null,
            priceTime: null,
            deltaTime: null,
            priceReceivedAt: null,
            deltaReceivedAt: null,
            flags: [],
            reason: 'Unknown coverage: no historical run or discovery evidence for this current-schedule slot.',
        });
    }
    points.sort((a, b) => a.time - b.time || a.kind.localeCompare(b.kind));
    const separated: HistoryPoint[] = [];
    let previous: HistoryPoint | undefined;
    for (const point of points) {
        if (previous && previous.sessionDate !== point.sessionDate) {
            separated.push({
                ...point,
                time: previous.time + 1,
                kind: 'session_boundary',
                mark: null,
                delta: null,
                underlyingPrice: null,
                reason: 'Market session boundary',
                flags: [],
            });
        }
        separated.push(point);
        previous = point;
    }
    if (separated.length > MAX_POINTS) throw new HistoryRangeError();
    return { points: separated, coverage };
}

export async function fetchHistory(
    config: AppConfig,
    key: string,
    from: string,
    to: string,
    signalDate?: string
): Promise<HistoryResponse | null> {
    const snapshot = await withHistory(config, async (db) => {
        const selected = await findContract(db, key);
        if (!selected) return null;
        const selectedSignal = signalDate ?? selected.added;
        const entry = selectedSignal
            ? await db.query<{ entry_mark_per_share: string; entry_delta: string | null; captured_at: Date | null }>(
                  `SELECT g.entry_mark_per_share,g.entry_delta,g.captured_at
                   FROM public.history_signal_entry g JOIN public.vader_contract v
                     ON v.contract_key=g.contract_key
                   WHERE (CASE WHEN v.symbol IN ('BRK-B','BRK.B','BRKB')
                     THEN 'BRKB  ' || substring(v.occ_symbol FROM 7) ELSE v.occ_symbol END)=$1
                     AND g.report_date=$2::date AND g.entry_mark_per_share IS NOT NULL
                   ORDER BY g.captured_at ASC NULLS LAST,g.entry_mark_per_share,g.entry_delta LIMIT 1`,
                  [key, selectedSignal]
              )
            : null;
        const activation = await db.query<{ first: string | null }>(
            'SELECT min(session_date)::text AS first FROM public.option_collection_run WHERE started_at IS NOT NULL'
        );
        const result = await db.query<QuoteRow>(
            `SELECT r.id AS run_id,r.session_date::text,r.scheduled_at,r.capture_kind,r.status,r.discovery_status,
             q.contract_key,q.mark_per_share,q.delta,q.underlying_price,q.price_status,q.delta_status,q.price_flags,q.delta_flags,
             q.provider_quote_time,q.delta_event_time,q.price_received_at,q.delta_received_at,
             EXISTS(SELECT 1 FROM public.option_capture_owner o WHERE o.run_id=r.id AND o.contract_key=$1
               AND o.source_kind IN ('signal','vader_contract')) AS eligible
             FROM public.option_collection_run r LEFT JOIN public.broker_option_quote q
               ON q.run_id=r.id AND q.contract_key=$1
             WHERE r.session_date BETWEEN $2::date AND $3::date AND r.session_date <= $4::date
               AND r.scheduled_at <= CURRENT_TIMESTAMP
             ORDER BY r.scheduled_at,r.id LIMIT 10001`,
            [key, from, to, selected.expiration]
        );
        if (result.rows.length > MAX_POINTS) throw new HistoryRangeError();
        const baseline = entry?.rows[0];
        const capturedEntry =
            baseline && selectedSignal
                ? {
                      signalDate: selectedSignal,
                      mark: Number(baseline.entry_mark_per_share),
                      delta: baseline.entry_delta === null ? null : Number(baseline.entry_delta),
                      capturedAt: baseline.captured_at?.toISOString() ?? null,
                  }
                : null;
        const analysisRows =
            capturedEntry && capturedEntry.mark > 0
                ? await db.query<AnalysisRow & OverrideRow>(
                      // Whole sessions from the signal date, so a spike next to the entry is judged the
                      // same way as on the chart; analyzeHistory drops captures before the entry itself.
                      `SELECT r.session_date::text,r.scheduled_at,r.capture_kind,q.mark_per_share,q.price_status,
                   q.delta,q.delta_status,q.underlying_price,q.price_flags
                 FROM public.option_collection_run r LEFT JOIN public.broker_option_quote q
                   ON q.run_id=r.id AND q.contract_key=$1
                 WHERE r.session_date BETWEEN $2::date AND $3::date
                   AND r.scheduled_at <= CURRENT_TIMESTAMP
                 ORDER BY r.scheduled_at,r.id`,
                      [key, capturedEntry.signalDate, selected.expiration]
                  )
                : null;
        return {
            selected,
            selectedSignal,
            entry: capturedEntry,
            analysis: analyzeHistory(capturedEntry, analysisRows?.rows ?? [], findOverrides(analysisRows?.rows ?? [])),
            rows: result.rows,
            activation: activation.rows[0]?.first,
        };
    });
    if (!snapshot) return null;
    const schedule = (await readSchedule(config, from, to)).filter(
        (slot) =>
            snapshot.activation !== null && snapshot.activation !== undefined && slot.sessionDate >= snapshot.activation
    );
    const built = buildTimeline(snapshot.rows, schedule, snapshot.selected.expiration);
    return {
        contract: snapshot.selected,
        from,
        to,
        signalDate: snapshot.selectedSignal,
        entry: snapshot.entry,
        analysis: snapshot.analysis,
        ...built,
        warnings: [
            'Sampled observations can miss moves between captures. Price and delta are separate broker events.',
            'Missing run/discovery evidence is unknown coverage. Historical cadence may differ from the current schedule.',
            ...(built.coverage.unknownSlots
                ? ['Some intervals have unknown eligibility or missing collection evidence.']
                : []),
            'Settle and recovery observations are labeled separately. Market-session lines break overnight.',
        ],
    };
}
