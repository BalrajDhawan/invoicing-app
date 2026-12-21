import type { NextConfig } from 'next';
import { fileURLToPath } from 'node:url';

// The browser only talks to this origin. /api/* is rewritten to the Fastify API, so session cookies
// are first-party and there is no CORS. In single-service hosting the API listens on localhost.
const API = process.env.API_INTERNAL_URL ?? 'http://localhost:4000';

const config: NextConfig = {
  // Self-contained server with only the files it needs (smaller image, less memory than `next start`).
  output: 'standalone',
  outputFileTracingRoot: fileURLToPath(new URL('../../', import.meta.url)),
  transpilePackages: ['@inv/shared'],
  poweredByHeader: false,
  async rewrites() {
    // Operator routes (admin, metrics, ops) are NOT exposed through the public origin; reach them on the
    // internal network only. /api/health stays public for the platform health check.
    return [
      { source: '/api/:path((?!admin(?:/|$)|metrics(?:/|$)|ops(?:/|$)).*)', destination: `${API}/:path` },
      // Plain /health for uptime pings (also used by the keep-warm workflow).
      { source: '/health', destination: `${API}/health` },
    ];
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'X-Frame-Options', value: 'DENY' },
        ],
      },
    ];
  },
};

export default config;
