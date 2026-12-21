import { Worker } from 'node:worker_threads';
import type { PdfInvoiceData } from '@inv/shared';

interface Task {
  id: number;
  data: PdfInvoiceData;
  resolve: (r: { pdf: Buffer; ms: number }) => void;
  reject: (e: Error) => void;
  timer?: NodeJS.Timeout;
}

/** A render that takes longer than this is treated as hung: the thread is killed and replaced. */
const RENDER_TIMEOUT_MS = Number(process.env.PDF_RENDER_TIMEOUT_MS ?? 20_000);

/** Fixed-size pool of worker threads for PDF rendering. A crashed thread is replaced. */
export class PdfPool {
  private idle: Worker[] = [];
  private busy = new Map<Worker, Task>();
  private queue: Task[] = [];
  private seq = 0;
  private closed = false;

  constructor(private size: number) {
    for (let i = 0; i < size; i++) this.spawn();
  }

  private spawn() {
    // .ts under tsx in development, .js in the compiled bundle (dist/pdf-thread.js next to dist/worker.js).
    const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
    const w = new Worker(new URL(`./pdf-thread${ext}`, import.meta.url));
    w.on('message', (m: any) => {
      const task = this.busy.get(w);
      this.busy.delete(w);
      if (task) {
        clearTimeout(task.timer);
        if (m.ok) task.resolve({ pdf: Buffer.from(m.pdf), ms: m.ms });
        else task.reject(new Error(m.error));
      }
      this.release(w);
    });
    const fail = (err: Error) => {
      const task = this.busy.get(w);
      this.busy.delete(w);
      this.idle = this.idle.filter((x) => x !== w);
      if (task) {
        clearTimeout(task.timer);
        task.reject(err);
      }
    };
    w.on('error', (err) => fail(err));
    // Any exit (crash, OOM, terminate after timeout): fail the in-flight task and replace the thread.
    w.on('exit', (code) => {
      fail(new Error(`pdf thread exited (${code})`));
      if (!this.closed) this.spawn();
    });
    this.release(w);
  }

  private dispatch(w: Worker, task: Task) {
    this.busy.set(w, task);
    task.timer = setTimeout(() => {
      task.reject(new Error(`pdf render timed out after ${RENDER_TIMEOUT_MS} ms`));
      this.busy.delete(w);
      void w.terminate(); // 'exit' handler spawns a replacement
    }, RENDER_TIMEOUT_MS);
    w.postMessage({ id: task.id, data: task.data });
  }

  private release(w: Worker) {
    const next = this.queue.shift();
    if (next) {
      this.dispatch(w, next);
    } else {
      this.idle.push(w);
    }
  }

  render(data: PdfInvoiceData): Promise<{ pdf: Buffer; ms: number }> {
    return new Promise((resolve, reject) => {
      const task: Task = { id: ++this.seq, data, resolve, reject };
      const w = this.idle.pop();
      if (w) {
        this.dispatch(w, task);
      } else {
        this.queue.push(task);
      }
    });
  }

  async close() {
    this.closed = true;
    await Promise.all([...this.idle, ...this.busy.keys()].map((w) => w.terminate()));
  }
}
