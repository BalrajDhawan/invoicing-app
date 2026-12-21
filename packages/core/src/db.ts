import pg from 'pg';
import { config } from './config';

// BIGINT (int8) -> JS number. Paise amounts stay far below 2^53.
pg.types.setTypeParser(20, (v) => Number(v));
// NUMERIC -> number (quantities with 3 decimals)
pg.types.setTypeParser(1700, (v) => Number(v));
// DATE -> 'YYYY-MM-DD' string (no timezone shifting)
pg.types.setTypeParser(1082, (v) => v);

export type Db = pg.Pool;
export type Tx = pg.PoolClient;
export type Queryable = pg.Pool | pg.PoolClient;

let pool: pg.Pool | null = null;

export function getPool(url = config.databaseUrl): pg.Pool {
  if (!pool) {
    pool = new pg.Pool({ connectionString: url, max: config.dbPoolSize, idleTimeoutMillis: 30_000 });
    pool.on('error', (err) => console.error('pg pool error', err));
  }
  return pool;
}

export async function closePool() {
  if (pool) {
    const p = pool;
    pool = null;
    await p.end();
  }
}

/** Run fn in a transaction. Retries on serialization failures / deadlocks. */
export async function withTx<T>(db: pg.Pool, fn: (tx: pg.PoolClient) => Promise<T>, retries = 3): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => {});
      const retryable = err?.code === '40001' || err?.code === '40P01';
      if (retryable && attempt < retries) continue;
      throw err;
    } finally {
      client.release();
    }
  }
}

export async function one<T = any>(q: Queryable, sql: string, params: unknown[] = []): Promise<T | null> {
  const r = await q.query(sql, params);
  return (r.rows[0] as T) ?? null;
}

export async function many<T = any>(q: Queryable, sql: string, params: unknown[] = []): Promise<T[]> {
  const r = await q.query(sql, params);
  return r.rows as T[];
}
