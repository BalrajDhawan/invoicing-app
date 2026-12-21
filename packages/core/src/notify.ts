import type { Queryable } from './db';
import { one } from './db';
import { logger } from './logger';

/**
 * Messaging providers behind an interface. The build ships a logging adapter only
 * (EMAIL_PROVIDER=log). Production: SES / Postmark for email, WhatsApp Business API (via a BSP).
 */
export interface Message {
  businessId: string | null;
  invoiceId?: string | null;
  channel: 'email' | 'whatsapp' | 'sms';
  template: string;
  recipient: string | null;
  subject?: string;
  body: string;
  dedupeKey: string;
}

export interface MessageProvider {
  send(m: Message): Promise<{ providerRef: string }>;
}

const logProvider: MessageProvider = {
  async send(m) {
    logger.info({ channel: m.channel, template: m.template, to: m.recipient, subject: m.subject }, 'message sent (log adapter)');
    return { providerRef: 'log' };
  },
};
let provider: MessageProvider = logProvider;
export function setMessageProvider(p: MessageProvider) {
  provider = p;
}

/**
 * Exactly-once-ish delivery: the row is written as 'pending' first, the provider is called, then the row is
 * marked 'sent' (or 'failed' and the error is rethrown so the job retries). A retried job skips rows already sent.
 */
export async function sendMessage(q: Queryable, m: Message): Promise<'sent' | 'skipped' | 'duplicate'> {
  const existing = await one<{ status: string }>(q, `SELECT status FROM notifications WHERE dedupe_key = $1`, [m.dedupeKey]);
  if (existing?.status === 'sent' || existing?.status === 'skipped') return 'duplicate';
  if (!m.recipient) {
    await q.query(
      `INSERT INTO notifications (business_id, invoice_id, channel, template, recipient, status, dedupe_key)
       VALUES ($1,$2,$3,$4,NULL,'skipped',$5) ON CONFLICT (dedupe_key) DO NOTHING`,
      [m.businessId, m.invoiceId ?? null, m.channel, m.template, m.dedupeKey],
    );
    return 'skipped';
  }
  await q.query(
    `INSERT INTO notifications (business_id, invoice_id, channel, template, recipient, status, dedupe_key, attempts)
     VALUES ($1,$2,$3,$4,$5,'pending',$6,1)
     ON CONFLICT (dedupe_key) DO UPDATE SET attempts = notifications.attempts + 1, status = 'pending'
     WHERE notifications.status <> 'sent'`,
    [m.businessId, m.invoiceId ?? null, m.channel, m.template, m.recipient, m.dedupeKey],
  );
  try {
    const r = await provider.send(m);
    await q.query(`UPDATE notifications SET status = 'sent', sent_at = now(), provider_ref = $2, last_error = NULL WHERE dedupe_key = $1`, [
      m.dedupeKey,
      r.providerRef,
    ]);
    return 'sent';
  } catch (err: any) {
    await q.query(`UPDATE notifications SET status = 'failed', last_error = $2 WHERE dedupe_key = $1`, [m.dedupeKey, String(err?.message ?? err).slice(0, 500)]);
    throw err;
  }
}
