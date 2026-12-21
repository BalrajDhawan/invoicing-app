#!/usr/bin/env node
/** npm run dev: API + worker (tsx watch) + Next.js dev server against your local Postgres (.env). */
import { spawn } from 'node:child_process';
import { existsSync, copyFileSync } from 'node:fs';

if (!existsSync('.env')) {
  copyFileSync('.env.example', '.env');
  console.log('[dev] created .env from .env.example');
}
const colors = { api: 36, worker: 35, web: 32 };
const procs = [
  ['api', ['run', 'dev', '-w', '@inv/api']],
  ['worker', ['run', 'dev', '-w', '@inv/worker']],
  ['web', ['run', 'dev', '-w', '@inv/web']],
];
const children = procs.map(([name, args]) => {
  const c = spawn('npm', args, { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  const tag = `\x1b[${colors[name]}m[${name}]\x1b[0m `;
  const pipe = (s) => (d) => d.toString().split('\n').filter(Boolean).forEach((l) => s.write(tag + l + '\n'));
  c.stdout.on('data', pipe(process.stdout));
  c.stderr.on('data', pipe(process.stderr));
  return c;
});
const stop = () => children.forEach((c) => c.kill('SIGTERM'));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
console.log('[dev] web http://localhost:3000  api http://localhost:4000');
