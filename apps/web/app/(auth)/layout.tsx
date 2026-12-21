import Link from 'next/link';

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="flex min-h-dvh flex-col items-center px-5 py-10 sm:justify-center">
      <Link href="/" className="mb-8 text-xl font-bold tracking-tight">
        Parchi<span className="text-brand-600">.</span>
      </Link>
      <div className="w-full max-w-sm">{children}</div>
    </main>
  );
}
