import { parentPort } from 'node:worker_threads';
import { renderInvoicePdf } from '@inv/shared/pdf';

// Runs in a worker thread: CPU-bound PDF rendering never touches the main event loop.
parentPort!.on('message', async (msg: { id: number; data: any }) => {
  const t0 = performance.now();
  try {
    const pdf = await renderInvoicePdf(msg.data);
    const ab = pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength);
    parentPort!.postMessage({ id: msg.id, ok: true, pdf: ab, ms: performance.now() - t0 }, [ab as ArrayBuffer]);
  } catch (e: any) {
    parentPort!.postMessage({ id: msg.id, ok: false, error: String(e?.stack ?? e) });
  }
});
