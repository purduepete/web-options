import type { IsoDate, VixQuote } from '@weboptions/shared';
import type { AppConfig } from './config';

export interface LocalOpenPosition {
    id: number;
    authenticated_user_id: number;
    account_id: number;
    is_paper: boolean;
    symbol: string;
    strike_price: number;
    expiration_date: IsoDate | null;
    contracts: number;
    transaction_date: IsoDate | null;
}

export interface OwnedContractCounts {
    live: number;
    paper: number;
}

const LOCAL_FEED_TIMEOUT_MS = 15_000;

function buildFeedHeaders(config: AppConfig): Record<string, string> {
    const headers: Record<string, string> = {
        Accept: 'application/json',
        'X-Automation-Source': 'web-options-backend',
    };
    const serviceKey = config.webportfolio?.serviceKey;
    if (serviceKey) {
        headers['X-API-Key'] = serviceKey;
    }
    return headers;
}

function toFiniteNumber(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const parsed = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Fetches quote-free open sell_to_open positions (live + paper) from WebPortfolio's
 * loopback `/api/local-feed/open-positions` endpoint.
 *
 * Soft-fails to an empty list when WebPortfolio is unconfigured or temporarily
 * unreachable so signal grids and symbol modals stay responsive without Azure SQL.
 */
export async function fetchLocalOpenPositions(config: AppConfig): Promise<LocalOpenPosition[]> {
    const apiUrl = config.webportfolio?.apiUrl;
    if (!apiUrl) return [];

    const url = new URL('/api/local-feed/open-positions', apiUrl);
    try {
        const response = await fetch(url, {
            headers: buildFeedHeaders(config),
            signal: AbortSignal.timeout(LOCAL_FEED_TIMEOUT_MS),
        });
        if (!response.ok) {
            console.warn(`[weboptions] local-feed open-positions returned HTTP ${response.status}`);
            return [];
        }
        const body = (await response.json()) as {
            success?: boolean;
            data?: { positions?: LocalOpenPosition[] };
        };
        if (!body.success || !Array.isArray(body.data?.positions)) return [];
        return body.data.positions;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`[weboptions] local-feed open-positions unreachable: ${message}`);
        return [];
    }
}

export function positionMatchKey(
    symbol: string,
    strike: number | null,
    expiration: string | null,
    reportDate: string | null
): string | null {
    if (!symbol || strike === null || !Number.isFinite(strike) || !expiration || !reportDate) return null;
    return `${symbol.trim().toUpperCase()}|${strike}|${expiration.slice(0, 10)}|${reportDate.slice(0, 10)}`;
}

export function indexOpenPositionsBySignal(positions: readonly LocalOpenPosition[]): Map<string, OwnedContractCounts> {
    const index = new Map<string, OwnedContractCounts>();
    for (const pos of positions) {
        const strike = toFiniteNumber(pos.strike_price);
        const contracts = toFiniteNumber(pos.contracts) ?? 0;
        const key = positionMatchKey(pos.symbol, strike, pos.expiration_date, pos.transaction_date);
        if (!key) continue;
        const current = index.get(key) ?? { live: 0, paper: 0 };
        if (pos.is_paper) {
            current.paper += contracts;
        } else {
            current.live += contracts;
        }
        index.set(key, current);
    }
    return index;
}

/**
 * Reads the latest VIX observation from WebPortfolio's loopback `/api/local-feed/vix`
 * endpoint (backed by `signals.vix_latest` in local PostgreSQL).
 */
export async function fetchLocalVix(config: AppConfig): Promise<VixQuote | null> {
    const apiUrl = config.webportfolio?.apiUrl;
    if (!apiUrl) return null;

    const url = new URL('/api/local-feed/vix', apiUrl);
    const response = await fetch(url, {
        headers: buildFeedHeaders(config),
        signal: AbortSignal.timeout(LOCAL_FEED_TIMEOUT_MS),
    });
    if (response.status === 404) return null;
    if (!response.ok) {
        throw new Error(`local-feed vix returned HTTP ${response.status}`);
    }

    const body = (await response.json()) as {
        success?: boolean;
        data?: {
            currentPrice?: unknown;
            previousClose?: unknown;
            sessionDate?: unknown;
        };
    };
    const data = body.data;
    if (!body.success || !data) return null;

    const value = toFiniteNumber(data.currentPrice);
    const asOf =
        typeof data.sessionDate === 'string' && data.sessionDate.length >= 10 ? data.sessionDate.slice(0, 10) : null;
    if (value === null || asOf === null) return null;

    return {
        value,
        asOf,
        previousValue: toFiniteNumber(data.previousClose),
    };
}
