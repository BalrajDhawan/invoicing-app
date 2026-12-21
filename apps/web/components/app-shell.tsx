'use client';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { useMe } from '@/lib/hooks';
import { ApiError } from '@/lib/api';
import { cn, Icon, Skeleton } from './ui';

const nav = [
  { href: '/app', label: 'Home', icon: Icon.home, exact: true },
  { href: '/app/invoices', label: 'Invoices', icon: Icon.doc },
  { href: '/app/settings', label: 'Settings', icon: Icon.cog },
];

export function AppShell({ children }: { children: React.ReactNode }) {
  const { data: me, error } = useMe();
  const router = useRouter();
  const pathname = usePathname();
  useEffect(() => {
    if (error instanceof ApiError && error.status === 401) router.replace('/login');
  }, [error, router]);
  const active = (href: string, exact?: boolean) =>
    exact ? pathname === href : pathname === href || (pathname.startsWith(href + '/') && !pathname.startsWith('/app/invoices/new'));
  const creating = pathname.startsWith('/app/invoices/new');

  return (
    <div className="min-h-dvh md:flex">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:rounded focus:bg-white focus:px-3 focus:py-2">
        Skip to content
      </a>
      {/* Desktop sidebar */}
      <aside className="hidden w-60 shrink-0 flex-col border-r border-zinc-200 bg-white px-3 py-5 md:flex">
        <Link href="/app" className="px-3 text-lg font-bold tracking-tight">
          Parchi<span className="text-brand-600">.</span>
        </Link>
        <div className="mt-1 px-3 text-xs text-zinc-500">The Invoicing app</div>
        <Link
          href="/app/invoices/new"
          className="mt-6 inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-brand-600 text-sm font-medium text-white shadow-sm hover:bg-brand-700"
        >
          <Icon.plus className="size-4" /> New invoice
        </Link>
        <nav className="mt-6 space-y-1" aria-label="Main">
          {nav.map((n) => (
            <Link
              key={n.href}
              href={n.href}
              aria-current={active(n.href, n.exact) ? 'page' : undefined}
              className={cn(
                'flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium',
                active(n.href, n.exact) ? 'bg-brand-50 text-brand-700' : 'text-zinc-700 hover:bg-zinc-100',
              )}
            >
              <n.icon className="size-5" /> {n.label}
            </Link>
          ))}
        </nav>
        {/* Account: the business and login, kept low-key at the bottom of the sidebar. */}
        <Link href="/app/settings" className="mt-auto rounded-lg px-3 py-2 text-xs text-zinc-500 hover:bg-zinc-100" aria-label="Account and business settings">
          <div className="truncate font-medium text-zinc-700">{me?.business.name ?? <Skeleton className="h-3 w-24" />}</div>
          <div className="truncate">{me?.user.email}</div>
        </Link>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Mobile top bar */}
        <header className="sticky top-0 z-20 flex h-14 items-center justify-between border-b border-zinc-200 bg-white/90 px-4 backdrop-blur md:hidden">
          <Link href="/app" className="font-bold tracking-tight">
            Parchi<span className="text-brand-600">.</span>
          </Link>
          <span className="text-xs text-zinc-500">The Invoicing app</span>
        </header>
        <main id="main" className={cn('mx-auto w-full max-w-3xl flex-1 px-4 py-5 md:px-8 md:py-8', !creating && 'pb-28 md:pb-8')}>
          {children}
        </main>
      </div>

      {/* Mobile bottom nav (hidden on the create screen, which has its own action bar) */}
      {!creating && (
        <nav
          aria-label="Main"
          className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-4 border-t border-zinc-200 bg-white pb-[env(safe-area-inset-bottom)] md:hidden"
        >
          {nav.slice(0, 2).map((n) => (
            <Link key={n.href} href={n.href} aria-current={active(n.href, n.exact) ? 'page' : undefined}
              className={cn('flex flex-col items-center gap-0.5 py-2 text-[11px] font-medium', active(n.href, n.exact) ? 'text-brand-600' : 'text-zinc-500')}>
              <n.icon className="size-6" />
              {n.label}
            </Link>
          ))}
          <Link href="/app/invoices/new" className="flex flex-col items-center gap-0.5 py-2 text-[11px] font-medium text-brand-600" aria-label="New invoice">
            <span className="-mt-5 flex size-12 items-center justify-center rounded-full bg-brand-600 text-white shadow-lg ring-4 ring-white">
              <Icon.plus className="size-6" />
            </span>
            New
          </Link>
          {nav.slice(2).map((n) => (
            <Link key={n.href} href={n.href} aria-current={active(n.href, n.exact) ? 'page' : undefined}
              className={cn('flex flex-col items-center gap-0.5 py-2 text-[11px] font-medium', active(n.href, n.exact) ? 'text-brand-600' : 'text-zinc-500')}>
              <n.icon className="size-6" />
              {n.label}
            </Link>
          ))}
        </nav>
      )}
    </div>
  );
}
