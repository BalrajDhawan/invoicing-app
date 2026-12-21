import { Worker } from 'node:worker_threads';
import type { PdfInvoiceData } from '@inv/shared';

interface Task {
  id: number;
  data: PdfInvoiceData;
  resolve: (r: { pdf: Buffer; ms: number }) => void;
  reject: (e: Error) => void;
}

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
    const w = new Worker(new URL('./pdf-thread.ts', import.meta.url));
    w.on('message', (m: any) => {
      const task = this.busy.get(w);
      this.busy.delete(w);
      if (task) {
        if (m.ok) task.resolve({ pdf: Buffer.from(m.pdf), ms: m.ms });
        else task.reject(new Error(m.error));
      }
      this.release(w);
    });
    w.on('error', (err) => {
      const task = this.busy.get(w);
      this.busy.delete(w);
      task?.reject(err);
      if (!this.closed) this.spawn();
    });
    this.release(w);
  }

  private release(w: Worker) {
    const next = this.queue.shift();
    if (next) {
      this.busy.set(w, next);
      w.postMessage({ id: next.id, data: next.data });
    } else {
      this.idle.push(w);
    }
  }

  render(data: PdfInvoiceData): Promise<{ pdf: Buffer; ms: number }> {
    return new Promise((resolve, reject) => {
      const task: Task = { id: ++this.seq, data, resolve, reject };
      const w = this.idle.pop();
      if (w) {
        this.busy.set(w, task);
        w.postMessage({ id: task.id, data });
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
