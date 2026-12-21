import sql from 'mssql';
import { GRADE_SETTING_KEYS, type GradeSettings, parseGradeSettings } from '@weboptions/shared';
import { isPgAppTarget, requireMssqlDb, type DataTarget } from '../config';
import { getPool } from '../db';
import { getAppPgPool, withAppPgTransaction } from '../pgDb';

/**
 * `app_setting` is a GENERIC key/value table, so every statement here names
 * the keys it touches. An unqualified `DELETE FROM ...app_setting` would wipe
 * whatever the next feature stores there.
 */

const NAME_PARAMS = GRADE_SETTING_KEYS.map((_, index) => `@n${index}`).join(', ');

function bindNames(request: sql.Request): sql.Request {
    GRADE_SETTING_KEYS.forEach((key, index) => request.input(`n${index}`, sql.VarChar(64), key));
    return request;
}

export async function readGradeSettings(target: DataTarget): Promise<GradeSettings> {
    const stored: Record<string, string> = {};
    if (isPgAppTarget(target)) {
        const result = await getAppPgPool(target.pgApp).query<{ name: string; value: string }>(
            'SELECT name, value FROM public.app_setting WHERE name = ANY($1::varchar[])',
            [[...GRADE_SETTING_KEYS]]
        );
        for (const row of result.rows) stored[row.name] = row.value;
        return parseGradeSettings(stored);
    }

    const pool = await getPool(requireMssqlDb(target));
    const result = await bindNames(pool.request()).query<{ name: string; value: string }>(
        `SELECT name, value FROM optcfg.app_setting WHERE name IN (${NAME_PARAMS})`
    );

    for (const row of result.recordset) stored[row.name] = row.value;
    // Missing rows fall through to the defaults, so a fresh database grades sensibly.
    return parseGradeSettings(stored);
}

export async function replaceGradeSettings(target: DataTarget, settings: GradeSettings): Promise<GradeSettings> {
    if (isPgAppTarget(target)) {
        await withAppPgTransaction(target.pgApp, async (client) => {
            await client.query('DELETE FROM public.app_setting WHERE name = ANY($1::varchar[])', [
                [...GRADE_SETTING_KEYS],
            ]);
            const params: string[] = [];
            const tuples = GRADE_SETTING_KEYS.map((key, index) => {
                params.push(key, String(settings[key]));
                return `($${index * 2 + 1}, $${index * 2 + 2})`;
            }).join(', ');
            await client.query(`INSERT INTO public.app_setting (name, value) VALUES ${tuples}`, params);
        });
        return settings;
    }

    const pool = await getPool(requireMssqlDb(target));
    const transaction = new sql.Transaction(pool);
    await transaction.begin();
    try {
        await bindNames(new sql.Request(transaction)).query(
            `DELETE FROM optcfg.app_setting WHERE name IN (${NAME_PARAMS})`
        );

        const request = new sql.Request(transaction);
        GRADE_SETTING_KEYS.forEach((key, index) => {
            request.input(`k${index}`, sql.VarChar(64), key);
            request.input(`v${index}`, sql.VarChar(64), String(settings[key]));
        });
        const values = GRADE_SETTING_KEYS.map((_, index) => `(@k${index}, @v${index})`).join(', ');
        await request.query(`INSERT INTO optcfg.app_setting (name, value) VALUES ${values}`);

        await transaction.commit();
    } catch (error) {
        await transaction.rollback();
        throw error;
    }
    return settings;
}
