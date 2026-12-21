import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { AppShell } from '@/components/app-shell';

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  if (!(await cookies()).get('sid')) redirect('/login');
  return <AppShell>{children}</AppShell>;
}
