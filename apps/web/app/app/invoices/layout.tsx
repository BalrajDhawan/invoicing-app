import type { Metadata } from 'next';

export const metadata: Metadata = { title: { absolute: 'Invoices · Parchi', template: '%s · Parchi' } };

export default function InvoicesLayout({ children }: { children: React.ReactNode }) {
  return children;
}
