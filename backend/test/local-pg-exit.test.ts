import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app';
import { loadConfig, type AppConfig } from '../src/config';
import { classifyDbError } from '../src/db';
import {
    fetchLocalOpenPositions,
    fetchLocalVix,
    indexOpenPositionsBySignal,
    positionMatchKey,
} from '../src/localFeedClient';
import * as pgDb from '../src/pgDb';
import { fetchCalendar, listCalendars } from '../src/calendars/repository';
import { listCautionSymbols, replaceCautionSymbols } from '../src/caution/repository';
import { outcomeFor, ownedContractsFor, pastSignalsFor } from '../src/market/repository';
import { readVix } from '../src/market/vix';
import { readGradeSettings, replaceGradeSettings } from '../src/settings/repository';
import { fetchRange, fetchWeek } from '../src/signals/repository';
import { GRADE_DEFAULTS } from '@weboptions/shared';

const PUBLIC_ORIGIN = 'https://web-options.headlonglabs.com';

const pgConfig: AppConfig = {
    auth: { mode: 'access', allowedOrigins: [PUBLIC_ORIGIN] },
    pgApp: {
        host: '127.0.0.1',
        port: 5432,
        database: 'web_options',
        user: 'sd_web_options_app',
        passfile: 'C:\\secrets\\weboptions_app.pgpass',
    },
    webportfolio: {
        apiUrl: 'http://127.0.0.1:18796',
        serviceKey: null,
    },
    port: 18797,
    host: '127.0.0.1',
    nodeEnv: 'test',
    webRoot: null,
};

afterEach(() => {
    vi.restoreAllMocks();
});

describe('pgpass parsing and error classification', () => {
    it('parses exact, wildcard, and escaped passwords without touching PG env vars', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weboptions-pgpass-'));
        const file = path.join(dir, '.pgpass');
        fs.writeFileSync(
            file,
            [
                '# comment line',
                '',
                '127.0.0.1:5432:web_options:sd_web_options_app:secret\\:with\\:colons',
                '*:*:*:fallback_user:wildpass',
            ].join('\n'),
            'utf-8'
        );

        const prevPgPassword = process.env.PGPASSWORD;
        const prevPgPassfile = process.env.PGPASSFILE;
        try {
            expect(pgDb.readPgPassPassword(file, '127.0.0.1', 5432, 'web_options', 'sd_web_options_app')).toBe(
                'secret:with:colons'
            );
            expect(pgDb.readPgPassPassword(file, '127.0.0.1', 5432, 'other_db', 'fallback_user')).toBe('wildpass');
            expect(() => pgDb.readPgPassPassword(file, '127.0.0.1', 5432, 'web_options', 'missing')).toThrow(
                /No matching entry/
            );
            expect(process.env.PGPASSWORD).toBe(prevPgPassword);
            expect(process.env.PGPASSFILE).toBe(prevPgPassfile);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('classifies PostgreSQL login and connectivity errors alongside MSSQL codes', () => {
        expect(classifyDbError({ code: '28P01' })).toBe('database_login_failed');
        expect(classifyDbError({ code: 'ECONNREFUSED' })).toBe('database_unreachable');
        expect(classifyDbError({ code: '57P03' })).toBe('database_unreachable');
        expect(classifyDbError({ code: '42P01' })).toBeNull();
    });
});

describe('loadConfig in local PostgreSQL access mode', () => {
    it('loads with WEBOPTIONS_APP_PGPASSFILE and zero Azure SQL credentials', () => {
        const loaded = loadConfig({
            WEBOPTIONS_AUTH_MODE: 'access',
            WEBOPTIONS_ALLOWED_ORIGINS: PUBLIC_ORIGIN,
            WEBOPTIONS_APP_PGPASSFILE: 'C:\\ProgramData\\secrets\\app.pgpass',
            WEBPORTFOLIO_API_URL: 'http://127.0.0.1:18796',
        });

        expect(loaded.db).toBeUndefined();
        expect(loaded.pgApp).toMatchObject({
            host: '127.0.0.1',
            port: 5432,
            database: 'web_options',
            user: 'sd_web_options_app',
        });
        expect(loaded.webportfolio.apiUrl).toBe('http://127.0.0.1:18796');
        expect(loaded.webportfolio.serviceKey).toBeNull();
    });

    it('refuses api-key mode when Azure SQL credentials are absent', () => {
        expect(() =>
            loadConfig({
                WEBOPTIONS_AUTH_MODE: 'api-key',
                WEBOPTIONS_APP_PGPASSFILE: 'C:\\ProgramData\\secrets\\app.pgpass',
            })
        ).toThrow(/api-key mode requires/);
    });
});

describe('localFeedClient', () => {
    it('indexes open positions by signal identity and separates live vs paper contracts', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(
                JSON.stringify({
                    success: true,
                    data: {
                        positions: [
                            {
                                id: 1,
                                authenticated_user_id: 1,
                                account_id: 10,
                                is_paper: false,
                                symbol: 'aapl',
                                strike_price: 170,
                                expiration_date: '2026-08-21',
                                contracts: 2,
                                transaction_date: '2026-08-10',
                            },
                            {
                                id: 2,
                                authenticated_user_id: 1,
                                account_id: 11,
                                is_paper: true,
                                symbol: 'AAPL',
                                strike_price: 170,
                                expiration_date: '2026-08-21',
                                contracts: 3,
                                transaction_date: '2026-08-10',
                            },
                        ],
                    },
                }),
                { status: 200, headers: { 'content-type': 'application/json' } }
            )
        );

        const positions = await fetchLocalOpenPositions(pgConfig);
        const index = indexOpenPositionsBySignal(positions);
        const key = positionMatchKey('AAPL', 170, '2026-08-21', '2026-08-10')!;
        expect(index.get(key)).toEqual({ live: 2, paper: 3 });
    });

    it('maps /api/local-feed/vix into VixQuote and handles nullable previousClose', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(
                JSON.stringify({
                    success: true,
                    data: {
                        symbol: 'VIX',
                        currentPrice: 16.25,
                        previousClose: null,
                        status: 'ok',
                        sessionDate: '2026-08-19',
                    },
                }),
                { status: 200, headers: { 'content-type': 'application/json' } }
            )
        );

        expect(await fetchLocalVix(pgConfig)).toEqual({
            value: 16.25,
            asOf: '2026-08-19',
            previousValue: null,
        });
    });

    it('returns null when /api/local-feed/vix responds with 404', async () => {
        vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 404 }));
        expect(await readVix(pgConfig)).toBeNull();
    });
});

describe('local PostgreSQL repository paths (zero Azure SQL)', () => {
    it('attaches live and paper owned counts to fetchWeek and fetchRange from local-feed', async () => {
        const fakePool = {
            query: vi.fn().mockResolvedValue({
                rows: [
                    {
                        report_date: '2026-08-10',
                        symbol: 'VST',
                        sector: 'Utilities',
                        option_right: 'P',
                        strike: 170,
                        expiration: '2026-08-21',
                        dte: 11,
                        delta: -0.25,
                        annualized_yield: 32.5,
                        premium: 350,
                        collateral: 17000,
                        collateral_bucket: '15k-25k',
                        tier: 'Balanced',
                        is_top_pick: 1,
                        actual_delta: -0.24,
                        actual_mark: 3.4,
                        actual_illiquid: false,
                        actual_iv: 0.45,
                        actual_underlying: 180.5,
                        close_date: '2026-08-10',
                        close_underlying: 181.0,
                        best_premium_kept: 0.42,
                        owned_live_contracts: 0,
                        owned_paper_contracts: 0,
                    },
                ],
            }),
        };
        vi.spyOn(pgDb, 'getAppPgPool').mockReturnValue(fakePool as never);
        vi.spyOn(globalThis, 'fetch').mockImplementation(
            async () =>
                new Response(
                    JSON.stringify({
                        success: true,
                        data: {
                            positions: [
                                {
                                    id: 1,
                                    authenticated_user_id: 1,
                                    account_id: 1,
                                    is_paper: false,
                                    symbol: 'VST',
                                    strike_price: 170,
                                    expiration_date: '2026-08-21',
                                    contracts: 2,
                                    transaction_date: '2026-08-10',
                                },
                            ],
                        },
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } }
                )
        );

        const days = await fetchWeek(pgConfig, new Date(2026, 7, 10));
        expect(days).toHaveLength(1);
        expect(days[0]?.trades[0]?.ownedLiveContracts).toBe(2);
        expect(days[0]?.trades[0]?.ownedPaperContracts).toBe(0);

        const range = await fetchRange(pgConfig, '2026-08-10', '2026-08-14');
        expect(range[0]?.owned_live_contracts).toBe(2);
    });

    it('keeps all owned signals and trims unowned signals in pastSignalsFor and counts ownedContractsFor', async () => {
        const fakePool = {
            query: vi.fn().mockResolvedValue({
                rows: [
                    {
                        report_date: '2026-08-14',
                        strike: 175,
                        expiration: '2026-08-28',
                        annualized_yield: 30,
                        strategy_type: 'CSP',
                        collateral_bucket: '15k-25k',
                        tier: 'Balanced',
                        is_top_pick: 0,
                    },
                    {
                        report_date: '2026-08-12',
                        strike: 170,
                        expiration: '2026-08-21',
                        annualized_yield: 28,
                        strategy_type: 'CSP',
                        collateral_bucket: '15k-25k',
                        tier: 'Balanced',
                        is_top_pick: 1,
                    },
                    {
                        report_date: '2026-08-05',
                        strike: 165,
                        expiration: '2026-08-21',
                        annualized_yield: 25,
                        strategy_type: 'CSP',
                        collateral_bucket: '15k-25k',
                        tier: 'Conservative',
                        is_top_pick: 0,
                    },
                ],
            }),
        };
        vi.spyOn(pgDb, 'getAppPgPool').mockReturnValue(fakePool as never);
        vi.spyOn(globalThis, 'fetch').mockImplementation(
            async () =>
                new Response(
                    JSON.stringify({
                        success: true,
                        data: {
                            positions: [
                                {
                                    id: 7,
                                    authenticated_user_id: 1,
                                    account_id: 1,
                                    is_paper: false,
                                    symbol: 'VST',
                                    strike_price: 165,
                                    expiration_date: '2026-08-21',
                                    contracts: 4,
                                    transaction_date: '2026-08-05',
                                },
                            ],
                        },
                    }),
                    { status: 200, headers: { 'content-type': 'application/json' } }
                )
        );

        const seeds = await pastSignalsFor(pgConfig, 'VST', { strike: null, expiration: null, reportDate: null }, 1);
        expect(seeds).toHaveLength(2);
        expect(seeds[0]?.strike).toBe(165);
        expect(seeds[0]?.ownedLiveContracts).toBe(4);
        expect(seeds[1]?.strike).toBe(175);

        expect(
            await ownedContractsFor(pgConfig, 'VST', {
                strike: 165,
                expiration: '2026-08-21',
                reportDate: '2026-08-05',
            })
        ).toBe(4);
    });

    it('reads calendars (including JSONB macro arrays), outcomes, caution symbols, and grade settings from PostgreSQL', async () => {
        const queries: string[] = [];
        const fakeClient = {
            query: vi.fn().mockImplementation(async (text: string) => {
                queries.push(text);
                return { rows: [] };
            }),
            release: vi.fn(),
        };
        const fakePool = {
            connect: vi.fn().mockResolvedValue(fakeClient),
            query: vi.fn().mockImplementation(async (text: string) => {
                queries.push(text);
                if (text.includes('FROM public.calendar_week w')) {
                    return {
                        rows: [
                            {
                                publish_date: '2026-08-10',
                                week_start: '2026-08-10',
                                week_end: '2026-08-14',
                                title: 'Test Week',
                                trade_count: 1,
                            },
                        ],
                    };
                }
                if (text.includes('FROM public.calendar_week')) {
                    return {
                        rows: [
                            {
                                id: 1,
                                publish_date: '2026-08-10',
                                week_start: '2026-08-10',
                                week_end: '2026-08-14',
                                title: 'Test Week',
                                macro: [{ day: 'Wed', label: 'CPI', detail: '8:30 ET' }],
                            },
                        ],
                    };
                }
                if (text.includes('FROM public.calendar_day')) {
                    return {
                        rows: [
                            {
                                id: 10,
                                day_name: 'Monday',
                                day_date: '2026-08-10',
                                rule: 'Calm',
                                event: null,
                                sort_order: 0,
                            },
                        ],
                    };
                }
                if (text.includes('FROM public.calendar_trade')) {
                    return { rows: [] };
                }
                if (text.includes('FROM public.caution_symbol')) {
                    return { rows: [{ symbol: 'NVDA' }] };
                }
                if (text.includes('FROM public.app_setting')) {
                    return { rows: [{ name: 'deltaThreshold', value: '-0.35' }] };
                }
                if (text.includes('FROM public.signal_outcome')) {
                    return {
                        rows: [
                            {
                                report_date: '2026-08-10',
                                executed_premium: 3.5,
                                current_mark: 1.75,
                                as_of_date: '2026-08-14',
                                days_held: 4,
                                pnl_dollar: 175,
                                pnl_pct_of_premium: 0.5,
                                max_profit_capture_pct: 0.52,
                                max_profit_date: '2026-08-14',
                                eod_mfe: 182,
                                eod_mae: -35,
                                days_to_50pct: 4,
                                is_final: false,
                                moneyness_at_expiration: null,
                            },
                        ],
                    };
                }
                return { rows: [] };
            }),
        };
        vi.spyOn(pgDb, 'getAppPgPool').mockReturnValue(fakePool as never);
        vi.spyOn(pgDb, 'withAppPgTransaction').mockImplementation(async (_pgApp, work) => work(fakeClient as never));

        const list = await listCalendars(pgConfig);
        expect(list[0]?.tradeCount).toBe(1);

        const cal = await fetchCalendar(pgConfig, '2026-08-10');
        expect(cal?.macro).toEqual([{ day: 'Wed', label: 'CPI', detail: '8:30 ET' }]);

        expect(await listCautionSymbols(pgConfig)).toEqual(['NVDA']);
        expect(await replaceCautionSymbols(pgConfig, ['AAPL'])).toEqual(['AAPL']);

        const settings = await readGradeSettings(pgConfig);
        expect(settings.deltaThreshold).toBe(-0.35);
        await replaceGradeSettings(pgConfig, GRADE_DEFAULTS);
        expect(queries.some((q) => q.includes('DELETE FROM public.app_setting WHERE name = ANY'))).toBe(true);

        const outcome = await outcomeFor(pgConfig, 'VST', {
            strike: 170,
            expiration: '2026-08-21',
            reportDate: '2026-08-10',
        });
        expect(outcome?.profit).toBe(175);
        expect(outcome?.worstPremiumKept).toBeCloseTo(-0.1);
    });
});

describe('HTTP routes for Phase 1 local exit', () => {
    it('allows GET /api/owned-contracts in access mode without WEBPORTFOLIO_SERVICE_KEY', async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(JSON.stringify({ success: true, data: [] }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            })
        );

        const response = await request(createApp(pgConfig)).get('/api/owned-contracts');
        expect(response.status).toBe(200);
        expect(fetchSpy).toHaveBeenCalledWith(
            new URL('http://127.0.0.1:18796/api/option-transactions/open-positions/realtime'),
            {
                headers: { Accept: 'application/json' },
                signal: expect.any(AbortSignal),
            }
        );
    });

    it('serves GET /api/local-feed/signal-outcomes, /entry-quotes, and /close-prices from local PostgreSQL', async () => {
        const fakePool = {
            query: vi.fn().mockResolvedValue({
                rows: [
                    {
                        signal_key: 'a'.repeat(64),
                        contract_key: 'b'.repeat(64),
                        report_date: '2026-08-10',
                        price_date: '2026-08-10',
                    },
                ],
            }),
        };
        vi.spyOn(pgDb, 'getAppPgPool').mockReturnValue(fakePool as never);

        const app = createApp(pgConfig);
        const outcomes = await request(app).get('/api/local-feed/signal-outcomes?report_date=2026-08-10&symbol=VST');
        expect(outcomes.status).toBe(200);
        expect(outcomes.body.success).toBe(true);
        expect(outcomes.body.data.outcomes).toHaveLength(1);

        const entries = await request(app).get('/api/local-feed/entry-quotes?report_date=2026-08-10');
        expect(entries.status).toBe(200);
        expect(entries.body.data.entry_quotes).toHaveLength(1);

        const closes = await request(app).get('/api/local-feed/close-prices?since_date=2026-08-10');
        expect(closes.status).toBe(200);
        expect(closes.body.data.close_prices).toHaveLength(1);

        const badDate = await request(app).get('/api/local-feed/signal-outcomes?report_date=not-a-date');
        expect(badDate.status).toBe(400);
    });

    it('returns 503 on /api/local-feed/* when pgApp is not configured', async () => {
        const legacyAccessConfig: AppConfig = {
            ...pgConfig,
            pgApp: undefined,
            db: { server: 'unused', database: 'unused', user: 'weboptions_ro', password: 'unused' },
        };
        const response = await request(createApp(legacyAccessConfig)).get('/api/local-feed/signal-outcomes');
        expect(response.status).toBe(503);
        expect(response.body.code).toBe('local_pg_unconfigured');
    });
});
