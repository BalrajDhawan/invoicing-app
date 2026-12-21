import type { Queryable } from './db';
import { logger } from './logger';

/**
 * Messaging providers behind an interface. The build ships a logging adapter only
 * (EMAIL_PROVIDER=log): it records the message in the notifications table and the log.
 * Production: SES / Postmark for email, WhatsApp Business API (via a BSP) for reminders.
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

export async function sendMessage(q: Queryable, m: Message): Promise<'sent' | 'skipped' | 'duplicate'> {
  if (!m.recipient) {
    await record(q, m, 'skipped');
    return 'skipped';
  }
  // Insert first: the unique dedupe_key makes a retried job not send twice.
  const inserted = await record(q, m, 'sent');
  if (!inserted) return 'duplicate';
  logger.info({ channel: m.channel, template: m.template, to: m.recipient, subject: m.subject }, 'message sent (log adapter)');
  return 'sent';
}

async function record(q: Queryable, m: Message, status: string) {
  const r = await q.query(
    `INSERT INTO notifications (business_id, invoice_id, channel, template, recipient, status, provider_ref, dedupe_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (dedupe_key) DO NOTHING`,
    [m.businessId, m.invoiceId ?? null, m.channel, m.template, m.recipient, status, 'log', m.dedupeKey],
  );
  return (r.rowCount ?? 0) > 0;
}
