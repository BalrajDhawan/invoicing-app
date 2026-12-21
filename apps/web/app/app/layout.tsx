import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import type { Metadata } from 'next';
import { AppShell } from '@/components/app-shell';

export const metadata: Metadata = { title: { absolute: 'Home · Parchi', template: '%s · Parchi' } };

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  if (!(await cookies()).get('sid')) redirect('/login');
  return <AppShell>{children}</AppShell>;
}
