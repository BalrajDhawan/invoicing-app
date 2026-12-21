import { getPool, closePool } from './db';
import { migrate } from './migrate';

const url = process.argv[2] ?? process.env.DATABASE_URL;
const pool = getPool(url);
await migrate(pool, console.log);
console.log('migrations up to date');
await closePool();
