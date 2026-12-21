import fs from 'node:fs';
import { Pool, types as pgTypes, type PoolClient } from 'pg';
import type { PgAppConfig } from './config';

let appPool: Pool | null = null;
let appPoolKey: string | null = null;

/**
 * Parses a standard PostgreSQL .pgpass file (`hostname:port:database:username:password`)
 * without touching `process.env.PGPASSWORD` or `process.env.PGPASSFILE`, because
 * `history/db.ts` asserts that neither env var is mutated.
 */
function splitPgPassLine(line: string): string[] | null {
    const fields: string[] = [];
    let current = '';
    let escaped = false;
    for (let i = 0; i < line.length; i += 1) {
        const ch = line[i]!;
        if (escaped) {
            current += ch;
            escaped = false;
            continue;
        }
        if (ch === '\\') {
            escaped = true;
            continue;
        }
        if (ch === ':') {
            fields.push(current);
            current = '';
            continue;
        }
        current += ch;
    }
    if (escaped) current += '\\';
    fields.push(current);
    return fields.length >= 5 ? [...fields.slice(0, 4), fields.slice(4).join(':')] : null;
}

export function readPgPassPassword(
    passfile: string,
    host: string,
    port: number,
    database: string,
    user: string
): string {
    const content = fs.readFileSync(passfile, 'utf-8');
    const targetPort = String(port);
    for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const parts = splitPgPassLine(line);
        if (!parts) continue;
        const [h, p, d, u, pw] = parts;
        const matches =
            (h === '*' || h === host) &&
            (p === '*' || p === targetPort) &&
            (d === '*' || d === database) &&
            (u === '*' || u === user);
        if (matches) return pw!;
    }
    throw new Error(`No matching entry in pgpass file for ${user}@${host}:${port}/${database}`);
}

/**
 * Per-pool type parsers scoped only to the app pool (never mutating global `pg.types`
 * so `history/db.ts` keeps its exact behavior):
 * - DATE (OID 1082): kept as raw `YYYY-MM-DD` string so `TZ=America/Los_Angeles` cannot shift dates.
 * - TIMESTAMP WITHOUT TIME ZONE (OID 1114): stored as UTC `timestamp(0)`, parsed explicitly as UTC Date.
 * - NUMERIC (OID 1700) & INT8 (OID 20): parsed to finite JS numbers to match existing mssql numeric handling.
 */
const appPgTypes = {
    getTypeParser(oid: number, format?: 'text' | 'binary') {
        if (format !== 'binary') {
            if (oid === 1082) return ((value: string) => value) as ReturnType<typeof pgTypes.getTypeParser>;
            if (oid === 1114) {
                return ((value: string) => {
                    const normalized = value.includes('T') ? value : value.replace(' ', 'T');
                    return new Date(normalized.endsWith('Z') ? normalized : `${normalized}Z`);
                }) as ReturnType<typeof pgTypes.getTypeParser>;
            }
            if (oid === 1700 || oid === 20) {
                return ((value: string) => Number(value)) as ReturnType<typeof pgTypes.getTypeParser>;
            }
        }
        return pgTypes.getTypeParser(oid, format);
    },
};

export function getAppPgPool(pgApp: PgAppConfig): Pool {
    const key = `${pgApp.host}|${pgApp.port}|${pgApp.database}|${pgApp.user}|${pgApp.passfile}`;
    if (appPool && appPoolKey === key) return appPool;

    if (appPool) {
        void appPool.end().catch(() => undefined);
        appPool = null;
        appPoolKey = null;
    }

    const password = readPgPassPassword(pgApp.passfile, pgApp.host, pgApp.port, pgApp.database, pgApp.user);
    const created = new Pool({
        host: pgApp.host,
        port: pgApp.port,
        database: pgApp.database,
        user: pgApp.user,
        password,
        max: 10,
        connectionTimeoutMillis: 5_000,
        idleTimeoutMillis: 30_000,
        options: '-c timezone=UTC -c statement_timeout=15000 -c jit=off',
        types: appPgTypes,
    });
    created.on('error', () => {
        console.error('[weboptions] idle PostgreSQL app connection lost');
    });
    appPool = created;
    appPoolKey = key;
    return created;
}

export async function withAppPgTransaction<T>(
    pgApp: PgAppConfig,
    work: (client: PoolClient) => Promise<T>
): Promise<T> {
    const pool = getAppPgPool(pgApp);
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await work(client);
        await client.query('COMMIT');
        return result;
    } catch (error) {
        try {
            await client.query('ROLLBACK');
        } catch {
            // ignored so the original error surfaces
        }
        throw error;
    } finally {
        client.release();
    }
}

export async function closeAppPgPool(): Promise<void> {
    const current = appPool;
    appPool = null;
    appPoolKey = null;
    await current?.end();
}

export async function pingAppPgDatabase(pgApp: PgAppConfig): Promise<void> {
    const pool = getAppPgPool(pgApp);
    await pool.query('SELECT 1 FROM public.app_setting LIMIT 1');
}

const PG_UNREACHABLE_CODES = new Set([
    'ECONNREFUSED',
    'ETIMEDOUT',
    'ECONNRESET',
    'ENOTFOUND',
    'EHOSTUNREACH',
    '08000',
    '08001',
    '08003',
    '08006',
    '57P01',
    '57P02',
    '57P03',
]);

const PG_LOGIN_CODES = new Set(['28000', '28P01']);

export function classifyPgError(error: unknown): 'database_unreachable' | 'database_login_failed' | null {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code !== 'string') return null;
    if (PG_LOGIN_CODES.has(code)) return 'database_login_failed';
    return PG_UNREACHABLE_CODES.has(code) ? 'database_unreachable' : null;
}
