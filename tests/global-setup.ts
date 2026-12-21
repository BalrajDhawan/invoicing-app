import pg from 'pg';

export default async function setup() {
  const url = process.env.DATABASE_URL_TEST ?? 'postgres://postgres:postgres@localhost:5432/invoicing_test';
  process.env.DATABASE_URL = url;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query('DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS mock_gateway CASCADE; CREATE SCHEMA public;');
  await admin.end();
  const { getPool, migrate, closePool } = await import('../packages/core/src/index');
  await migrate(getPool(url));
  // Test-only trigger: lets a test force a rollback AFTER the invoice number was taken.
  await getPool().query(`
    CREATE FUNCTION test_fail_after_number() RETURNS trigger AS $$
    BEGIN
      IF NEW.notes = 'FAIL_AFTER_NUMBER' THEN RAISE EXCEPTION 'forced failure after numbering'; END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql;
    CREATE TRIGGER test_fail_after_number BEFORE INSERT ON invoices FOR EACH ROW EXECUTE FUNCTION test_fail_after_number();
  `);
  await closePool();
}
