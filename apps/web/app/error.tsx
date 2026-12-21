'use client';
export default function Error({ error, reset }: { error: Error; reset: () => void }) {
  return (
    <main className="mx-auto max-w-md px-6 py-20 text-center">
      <h1 className="text-xl font-semibold">Something went wrong</h1>
      <p className="mt-2 text-sm text-zinc-500">{error.message}</p>
      <button onClick={reset} className="mt-4 text-sm font-medium text-brand-600 underline">Try again</button>
    </main>
  );
}
