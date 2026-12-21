import type { Metadata } from 'next';

export const metadata: Metadata = { title: { absolute: 'Settings · Parchi', template: '%s · Parchi' } };

export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  return children;
}
