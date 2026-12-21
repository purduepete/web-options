import sql from 'mssql';
import { isPgAppTarget, requireMssqlDb, type DataTarget } from '../config';
import { getPool } from '../db';
import { getAppPgPool, withAppPgTransaction } from '../pgDb';

const LIST_QUERY = 'SELECT symbol FROM optcfg.caution_symbol ORDER BY symbol';
const PG_LIST_QUERY = 'SELECT symbol FROM public.caution_symbol ORDER BY symbol';

export async function listCautionSymbols(target: DataTarget): Promise<string[]> {
    if (isPgAppTarget(target)) {
        const result = await getAppPgPool(target.pgApp).query<{ symbol: string }>(PG_LIST_QUERY);
        return result.rows.map((row) => row.symbol);
    }
    const pool = await getPool(requireMssqlDb(target));
    const result = await pool.request().query<{ symbol: string }>(LIST_QUERY);
    return result.recordset.map((row) => row.symbol);
}

/**
 * Replaces the whole set. A save is the reader handing over the list they can see,
 * so reconciling it row by row would only invent a way for the two to disagree.
 * The delete and the insert share a transaction, so a failure halfway through
 * cannot leave the list empty.
 */
export async function replaceCautionSymbols(target: DataTarget, symbols: readonly string[]): Promise<string[]> {
    if (isPgAppTarget(target)) {
        await withAppPgTransaction(target.pgApp, async (client) => {
            await client.query('DELETE FROM public.caution_symbol');
            if (symbols.length > 0) {
                const placeholders = symbols.map((_, index) => `($${index + 1})`).join(', ');
                await client.query(`INSERT INTO public.caution_symbol (symbol) VALUES ${placeholders}`, [...symbols]);
            }
        });
        return [...symbols].sort();
    }

    const pool = await getPool(requireMssqlDb(target));
    const transaction = new sql.Transaction(pool);
    await transaction.begin();
    try {
        await new sql.Request(transaction).query('DELETE FROM optcfg.caution_symbol');
        if (symbols.length > 0) {
            const request = new sql.Request(transaction);
            symbols.forEach((symbol, index) => request.input(`s${index}`, sql.VarChar(20), symbol));
            const values = symbols.map((_, index) => `(@s${index})`).join(', ');
            await request.query(`INSERT INTO optcfg.caution_symbol (symbol) VALUES ${values}`);
        }
        await transaction.commit();
    } catch (error) {
        await transaction.rollback();
        throw error;
    }
    return [...symbols].sort();
}
