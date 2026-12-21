#!/usr/bin/env node
/**
 * Process launcher used by the Docker image.
 *   APP_ROLE=all     Next.js on $PORT + API on $API_PORT (localhost). Add WORKER_IN_PROCESS=true for
 *                    single-service hosting (Render free tier). Production runs the worker separately.
 *   APP_ROLE=api     API only
 *   APP_ROLE=worker  worker only
 *   APP_ROLE=web     Next.js only (API_INTERNAL_URL must point at the API at build time)
 * SEED_ON_START=true runs the idempotent seed once the database is reachable.
 * If any child exits, everything exits so the platform restarts the container.
 */
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const role = process.env.APP_ROLE ?? 'all';
const apiPort = process.env.API_PORT ?? '4000';
const webPort = process.env.PORT ?? '3000';
const children = [];

function run(name, cmd, args, opts = {}) {
  const child = spawn(cmd, args, { stdio: 'inherit', env: { ...process.env, SERVICE_NAME: name, ...opts.env }, cwd: opts.cwd });
  child.on('exit', (code, sig) => {
    if (opts.oneShot) return;
    console.error(`[launcher] ${name} exited (${code ?? sig}); stopping`);
    shutdown(code ?? 1);
  });
  children.push(child);
  return child;
}

function shutdown(code = 0) {
  for (const c of children) if (c.exitCode === null) c.kill('SIGTERM');
  setTimeout(() => process.exit(code), 3000).unref();
}
process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));

async function waitFor(url, ms = 60000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if ((await fetch(url)).ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

const tsx = resolve('node_modules/.bin/tsx');

if (process.env.SEED_ON_START === 'true') {
  // Seed is idempotent (skips if demo data exists). Runs after migrations, which the API/worker apply on start.
  const { execFileSync } = await import('node:child_process');
  try {
    execFileSync(tsx, ['packages/core/src/migrate-cli.ts'], { stdio: 'inherit' });
    execFileSync(tsx, ['scripts/seed.ts'], { stdio: 'inherit' });
  } catch (e) {
    console.error('[launcher] seed failed (continuing):', e.message);
  }
}

if (role === 'all' || role === 'api') {
  run('api', tsx, ['apps/api/src/main.ts'], { env: { API_PORT: apiPort, API_HOST: process.env.API_HOST ?? (role === 'all' ? '127.0.0.1' : '0.0.0.0') } });
}
if (role === 'worker') {
  run('worker', tsx, ['apps/worker/src/main.ts']);
}
if (role === 'all' || role === 'web') {
  if (role === 'all') await waitFor(`http://127.0.0.1:${apiPort}/health`);
  run('web', resolve('node_modules/.bin/next'), ['start', '-p', webPort, '-H', '0.0.0.0'], { cwd: 'apps/web' });
}
