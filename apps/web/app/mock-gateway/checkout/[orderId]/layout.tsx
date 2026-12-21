import type { Metadata } from 'next';

export const metadata: Metadata = { title: { absolute: 'Mock payment checkout (test mode)' } };

export default function L({ children }: { children: React.ReactNode }) {
  return children;
}
