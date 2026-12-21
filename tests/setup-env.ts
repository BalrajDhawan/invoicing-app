process.env.DATABASE_URL =
  process.env.DATABASE_URL_TEST ?? 'postgres://postgres:postgres@localhost:5432/invoicing_test';
process.env.LOG_LEVEL = 'silent';
process.env.STORAGE_DIR = './tmp/test-storage';
process.env.DB_POOL_SIZE = '30';
