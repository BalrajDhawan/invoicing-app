#!/usr/bin/env node
/**
 * Compile the API, worker, PDF thread, migrator and seed into plain ESM JavaScript under dist/ (no tsx at runtime).
 * Workspace packages (@inv/*) are bundled; third-party packages stay external and load from node_modules
 * (pdfkit reads its own data files relative to its install path, so it must not be bundled).
 */
import { build } from 'esbuild';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const pkgs = ['packages/core', 'packages/shared', 'apps/api', 'apps/worker'].map((p) =>
  JSON.parse(readFileSync(`${p}/package.json`, 'utf8')),
);
const external = [
  ...new Set(pkgs.flatMap((p) => Object.keys({ ...p.dependencies, ...p.optionalDependencies }).filter((d) => !d.startsWith('@inv/')))),
];

rmSync('dist', { recursive: true, force: true });
await build({
  entryPoints: {
    api: 'apps/api/src/main.ts',
    worker: 'apps/worker/src/main.ts',
    'pdf-thread': 'apps/worker/src/pdf-thread.ts',
    migrate: 'packages/core/src/migrate-cli.ts',
    seed: 'scripts/seed.ts',
  },
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  outdir: 'dist',
  external,
  sourcemap: true,
  logLevel: 'info',
  // Some CommonJS dependencies call require(); give ESM bundles a require.
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
});
mkdirSync('dist/fonts', { recursive: true });
cpSync('packages/shared/fonts', 'dist/fonts', { recursive: true });
cpSync('packages/core/src/migrations', 'dist/migrations', { recursive: true });
writeFileSync('dist/package.json', JSON.stringify({ type: 'module' }));
console.log('dist/ ready (external:', external.join(', '), ')');
