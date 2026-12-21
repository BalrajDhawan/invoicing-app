import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { claimJob, closePool, completeJob, enqueue, failJob, reapExpiredLeases, one, LocalDiskStorage, signPublicToken, verifyPublicToken, PRIORITY } from '../packages/core/src/index';
import { db } from './helpers';

afterAll(async () => {
  await closePool();
});
beforeEach(async () => {
  await db().query(`DELETE FROM jobs WHERE kind LIKE 'test.%'`);
});

describe('postgres job queue', () => {
  it('per-tenant fairness: a big tenant backlog does not block a small tenant', async () => {
    const big = randomUUID();
    const small = randomUUID();
    for (let i = 0; i < 50; i++) await enqueue(db(), { kind: 'test.fair', businessId: big, priority: PRIORITY.interactive });
    await enqueue(db(), { kind: 'test.fair', businessId: small, priority: PRIORITY.interactive });
    const opts = { tenantCap: 2, leaseSeconds: 30 };
    const a = await claimJob(db(), 'w1', ['test.fair'], opts);
    const b = await claimJob(db(), 'w2', ['test.fair'], opts);
    expect([a!.business_id, b!.business_id]).toEqual([big, big]);
    // big tenant is at its cap: the next free slot goes to the small tenant even though it enqueued last
    const c = await claimJob(db(), 'w3', ['test.fair'], opts);
    expect(c!.business_id).toBe(small);
    // nobody else waiting: work-conserving, big tenant may exceed the cap
    const d = await claimJob(db(), 'w4', ['test.fair'], opts);
    expect(d!.business_id).toBe(big);
  });

  it('interactive jobs are claimed before bulk jobs', async () => {
    await enqueue(db(), { kind: 'test.prio', payload: { n: 'bulk' }, priority: PRIORITY.bulk });
    await enqueue(db(), { kind: 'test.prio', payload: { n: 'interactive' }, priority: PRIORITY.interactive });
    const j = await claimJob(db(), 'w', ['test.prio'], { tenantCap: 5, leaseSeconds: 30 });
    expect(j!.payload.n).toBe('interactive');
  });

  it('SKIP LOCKED: concurrent claimers never get the same job', async () => {
    for (let i = 0; i < 30; i++) await enqueue(db(), { kind: 'test.skip' });
    const claims = await Promise.all(Array.from({ length: 40 }, (_, i) => claimJob(db(), `w${i}`, ['test.skip'], { tenantCap: 100, leaseSeconds: 30 })));
    const ids = claims.filter(Boolean).map((j) => j!.id);
    expect(ids).toHaveLength(30);
    expect(new Set(ids).size).toBe(30);
  });

  it('retries with backoff, then dead-letters after max attempts', async () => {
    await enqueue(db(), { kind: 'test.retry', maxAttempts: 2 });
    let j = await claimJob(db(), 'w', ['test.retry'], { tenantCap: 5, leaseSeconds: 30 });
    expect(await failJob(db(), j!, 'w', 'boom')).toBe('retry');
    const row = await one<any>(db(), `SELECT status, run_at > now() AS later FROM jobs WHERE id = $1`, [j!.id]);
    expect(row).toMatchObject({ status: 'queued', later: true });
    await db().query(`UPDATE jobs SET run_at = now() WHERE id = $1`, [j!.id]);
    j = await claimJob(db(), 'w', ['test.retry'], { tenantCap: 5, leaseSeconds: 30 });
    expect(await failJob(db(), j!, 'w', 'boom again')).toBe('dead');
    expect((await one<any>(db(), `SELECT status FROM jobs WHERE id = $1`, [j!.id])).status).toBe('dead');
  });

  it('expired leases (crashed worker) are requeued', async () => {
    await enqueue(db(), { kind: 'test.lease' });
    const j = await claimJob(db(), 'w', ['test.lease'], { tenantCap: 5, leaseSeconds: 30 });
    await db().query(`UPDATE jobs SET locked_until = now() - interval '1 second' WHERE id = $1`, [j!.id]);
    expect(await reapExpiredLeases(db())).toBeGreaterThanOrEqual(1);
    const again = await claimJob(db(), 'w2', ['test.lease'], { tenantCap: 5, leaseSeconds: 30 });
    expect(again!.id).toBe(j!.id);
    await completeJob(db(), again!.id, 'w2');
  });

  it('dedupe key prevents a second active job', async () => {
    const k = `dedupe-${randomUUID()}`;
    expect(await enqueue(db(), { kind: 'test.dedupe', dedupeKey: k })).not.toBeNull();
    expect(await enqueue(db(), { kind: 'test.dedupe', dedupeKey: k })).toBeNull();
  });
});

describe('storage and public links', () => {
  it('putIfAbsent never overwrites a deterministic key', async () => {
    const s = new LocalDiskStorage('./tmp/test-storage');
    const k = `t/${randomUUID()}/v1.pdf`;
    const results = await Promise.all([s.putIfAbsent(k, Buffer.from('a')), s.putIfAbsent(k, Buffer.from('b'))]);
    expect(results.sort()).toEqual(['created', 'exists']);
  });

  it('public tokens verify and reject tampering', () => {
    const id = randomUUID();
    const t = signPublicToken(id);
    expect(verifyPublicToken(t)).toBe(id);
    expect(verifyPublicToken(t.slice(0, -1) + (t.endsWith('A') ? 'B' : 'A'))).toBeNull();
    expect(verifyPublicToken(signPublicToken(randomUUID()).split('.')[0] + '.' + t.split('.')[1])).toBeNull();
  });
});
