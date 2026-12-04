import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config';
import { searchContracts } from '../src/history/repository';

const query = vi.hoisted(() => vi.fn());
vi.mock('../src/history/db', () => ({
    withHistory: (_config: unknown, work: (db: { query: typeof query }) => unknown) => work({ query }),
}));

describe('history contract captured percentages', () => {
    it.each(['37.75', '-12.5', '0', null])(
        'returns %s without changing its sign or treating zero as missing',
        async (value) => {
            query.mockReset();
            query
                .mockResolvedValueOnce({
                    rows: [
                        {
                            contract_key: 'AAPL',
                            symbol: 'AAPL',
                            expiration: '2026-11-20',
                            strike: '150',
                            added: '2026-10-23',
                            tier: 'balanced',
                            tiers: ['balanced'],
                            top_pick: false,
                            underlying_price: '160',
                            underlying_at: null,
                            captured_percent: value,
                        },
                    ],
                })
                .mockResolvedValueOnce({ rows: [{ count: '0' }] });
            const result = await searchContracts({} as AppConfig, '', 0, 100);
            expect(result.items[0]?.capturedPercent).toBe(value === null ? null : Number(value));
            const sql = query.mock.calls[0]![0] as string;
            expect(sql).toContain('g.report_date=l.added::date');
            expect(sql).toContain('e.entry_mark_per_share > 0');
            expect(sql).toContain(
                '(e.entry_mark_per_share - COALESCE(rm.mark_per_share, mf.mark_per_share)) / e.entry_mark_per_share * 100'
            );
            expect(sql).toContain("q.price_status='ok' AND q.mark_per_share >= 0");
            expect(sql).toContain('r.session_date <= x.expiration ORDER BY r.seq DESC LIMIT 10');
            expect(sql).toContain('w.session_date >= l.added::date');
            expect(sql).toContain('w.scheduled_at >= COALESCE(e.captured_at');
            expect(sql).toContain('r.scheduled_at <= CURRENT_TIMESTAMP');
            expect(sql).toContain('row_number() OVER (ORDER BY r.scheduled_at, r.id)');
            // A contract with no qualifying quote in its recent runs falls back to an exact search.
            expect(sql).toContain('WHERE ru.contract_key IS NULL');
            expect(sql).toContain('WHERE rm.contract_key IS NULL AND e.entry_mark_per_share > 0');
            // The page is cut before any quote lookup, so an empty search prices only one page.
            expect(sql.indexOf('OFFSET $2 LIMIT $3')).toBeLessThan(sql.indexOf('broker_option_quote'));
            // The symbol filter runs before the capture-owner probe, so a filtered search stays narrow.
            expect(sql.indexOf('c.symbol ILIKE $1')).toBeLessThan(sql.indexOf('option_capture_owner'));
            expect(query.mock.calls[0]![1]).toEqual(['%', 0, 101]);
        }
    );
});
