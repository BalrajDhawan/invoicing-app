import { AppError } from '@inv/core';

/**
 * Per-key concurrency limiter (in-process). Excess calls wait in a FIFO queue without holding a
 * database connection. A bounded queue turns extreme bursts into 429 + Retry-After instead of
 * unbounded memory growth. Per API instance; with N instances the per-tenant limit is N x limit.
 */
export class KeyedLimiter {
  private active = new Map<string, number>();
  private queues = new Map<string, Array<() => void>>();
  constructor(private limit: number, private maxQueue: number) {}

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    if ((this.active.get(key) ?? 0) >= this.limit) {
      const q = this.queues.get(key) ?? [];
      if (q.length >= this.maxQueue) {
        throw new AppError(429, 'too_many_requests', 'Too many invoices are being created at once. Retry shortly.', { retryAfterSeconds: 2 });
      }
      await new Promise<void>((resolve) => {
        q.push(resolve);
        this.queues.set(key, q);
      });
    } else {
      this.active.set(key, (this.active.get(key) ?? 0) + 1);
    }
    try {
      return await fn();
    } finally {
      const q = this.queues.get(key);
      const next = q?.shift();
      if (next) next(); // hand the slot over directly
      else {
        const n = (this.active.get(key) ?? 1) - 1;
        if (n <= 0) this.active.delete(key);
        else this.active.set(key, n);
      }
      if (q && q.length === 0) this.queues.delete(key);
    }
  }
}
