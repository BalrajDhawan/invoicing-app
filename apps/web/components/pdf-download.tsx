'use client';
import { useRef, useState } from 'react';
import { Button, Icon, Spinner } from './ui';

/**
 * Download a PDF that may not exist yet (rendering is asynchronous, and on hosts with an ephemeral disk a
 * stored file can disappear and be re-rendered). Never navigates to the raw API response: it asks for the
 * file, and while the API answers 202 ("being prepared") it shows "Preparing PDF…" and polls with backoff
 * (1 s, 1.5 s, 2.25 s … capped at 5 s) for up to ~60 s, then saves the file. On timeout it offers a retry.
 */
export function PdfDownloadButton({
  url,
  filename,
  variant = 'link',
  onReady,
  retryUrl,
}: {
  url: string;
  filename: string;
  variant?: 'link' | 'button';
  onReady?: () => void;
  /** POSTed before retrying when rendering failed (owner view only). */
  retryUrl?: string;
}) {
  const [state, setState] = useState<'idle' | 'preparing' | 'failed' | 'timeout'>('idle');
  const cancelled = useRef(false);

  async function download() {
    cancelled.current = false;
    if (state === 'failed' && retryUrl) {
      await fetch(retryUrl, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => {});
    }
    setState('preparing');
    const started = Date.now();
    let delay = 1000;
    for (;;) {
      let res: Response | null = null;
      try {
        res = await fetch(url, { credentials: 'same-origin', headers: { accept: 'application/pdf' } });
      } catch {
        res = null; // offline or waking server: keep trying within the time budget
      }
      if (cancelled.current) return;
      if (res && res.ok && (res.headers.get('content-type') ?? '').includes('application/pdf')) {
        const blob = await res.blob();
        const href = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = href;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(href), 10_000);
        setState('idle');
        onReady?.();
        return;
      }
      if (res && res.status === 202) {
        const body = await res.json().catch(() => ({}));
        if (body?.pdfStatus === 'failed') {
          setState('failed');
          return;
        }
      } else if (res && res.status !== 202 && res.status < 500) {
        setState('failed');
        return;
      }
      if (Date.now() - started > 60_000) {
        setState('timeout');
        return;
      }
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(5000, Math.round(delay * 1.5));
    }
  }

  const label =
    state === 'preparing' ? (
      <>
        <Spinner className="size-4" /> Preparing PDF…
      </>
    ) : (
      <>
        <Icon.download className="size-4" /> Download PDF
      </>
    );
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      {variant === 'button' ? (
        <Button variant="secondary" onClick={download} disabled={state === 'preparing'} aria-busy={state === 'preparing'}>
          {label}
        </Button>
      ) : (
        <button
          type="button"
          onClick={download}
          disabled={state === 'preparing'}
          aria-busy={state === 'preparing'}
          className="inline-flex items-center gap-1.5 font-medium text-zinc-700 hover:text-zinc-900 disabled:cursor-wait disabled:text-zinc-500"
        >
          {label}
        </button>
      )}
      <span aria-live="polite" className="text-sm">
        {state === 'timeout' && (
          <span className="text-red-700">
            The PDF is taking longer than usual.{' '}
            <button type="button" className="font-medium underline" onClick={download}>
              Try again
            </button>
          </span>
        )}
        {state === 'failed' && (
          <span className="text-red-700">
            Couldn&rsquo;t prepare the PDF.{' '}
            <button type="button" className="font-medium underline" onClick={download}>
              Try again
            </button>
          </span>
        )}
      </span>
    </span>
  );
}
