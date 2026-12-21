import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

const DIR = fileURLToPath(new URL('./migrations/', import.meta.url));

/**
 * Forward-only SQL migrations, applied in filename order inside a transaction each.
 * An advisory lock makes concurrent starters (API + worker) safe.
 */
export async function migrate(db: pg.Pool, log: (m: string) => void = () => {}) {
  const client = await db.connect();
  try {
    await client.query('SELECT pg_advisory_lock(727001)');
    await client.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const applied = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    const files = readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort();
    for (const f of files) {
      if (applied.has(f)) continue;
      const sql = readFileSync(DIR + f, 'utf8');
      await client.query('BEGIN');
      try {
        // Never queue behind live traffic for long: fail the migration instead of stalling the table.
        await client.query(`SET LOCAL lock_timeout = '${process.env.MIGRATION_LOCK_TIMEOUT ?? '5s'}'`);
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations(name) VALUES ($1)', [f]);
        await client.query('COMMIT');
        log(`applied migration ${f}`);
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(727001)').catch(() => {});
    client.release();
  }
}
