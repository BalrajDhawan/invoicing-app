import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { ButtonLink } from '@/components/ui';

export default async function Home() {
  if ((await cookies()).get('sid')) redirect('/app');
  return (
    <main className="mx-auto flex min-h-dvh max-w-5xl flex-col px-5">
      <header className="flex items-center justify-between py-5">
        <span className="text-lg font-bold tracking-tight">
          Parchi<span className="text-brand-600">.</span>
        </span>
        <ButtonLink href="/login" variant="ghost" size="sm">
          Log in
        </ButtonLink>
      </header>
      <section className="flex flex-1 flex-col justify-center py-12 sm:py-20">
        <p className="mb-3 text-sm font-medium text-brand-600">GST invoicing for small businesses</p>
        <h1 className="max-w-2xl text-4xl font-bold tracking-tight text-balance sm:text-5xl">
          Create and send a GST invoice in under a minute.
        </h1>
        <p className="mt-4 max-w-xl text-lg text-zinc-600">
          Pick a customer, add items, tap send. Your customer gets a link on WhatsApp and can pay by UPI. You see
          &ldquo;Paid&rdquo; only when the payment is confirmed.
        </p>
        <div className="mt-8 flex flex-col gap-3 sm:flex-row">
          <ButtonLink href="/signup" size="lg">
            Start free
          </ButtonLink>
          <ButtonLink href="/login" size="lg" variant="secondary">
            I have an account
          </ButtonLink>
        </div>
        <ul className="mt-12 grid gap-4 text-sm text-zinc-600 sm:grid-cols-3">
          <li className="rounded-xl bg-white p-4 ring-1 ring-zinc-200">
            <b className="block text-zinc-900">CGST/SGST or IGST, worked out for you</b>
            Based on your state and your customer&rsquo;s.
          </li>
          <li className="rounded-xl bg-white p-4 ring-1 ring-zinc-200">
            <b className="block text-zinc-900">Free plan: 20 invoices a month</b>
            Your invoices stay yours. Always viewable and downloadable.
          </li>
          <li className="rounded-xl bg-white p-4 ring-1 ring-zinc-200">
            <b className="block text-zinc-900">Payment links</b>
            Customers pay from the invoice page. Partial payments supported.
          </li>
        </ul>
      </section>
    </main>
  );
}
