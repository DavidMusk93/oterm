import { analyzeContent, type ReshapeAnalysis } from "./reshape";

const WORKER_MIN_BYTES = 4096;

let worker: Worker | null = null;
let workerFailed = false;
let nextId = 1;
const pending = new Map<number, (analysis: ReshapeAnalysis | null) => void>();

function ensureWorker(): Worker | null {
  if (workerFailed || typeof Worker === "undefined") return null;
  if (worker) return worker;
  try {
    const w = new Worker("./reshape_worker.js?v=1", { type: "module" });
    w.onmessage = (ev: MessageEvent<{ id: number; analysis: ReshapeAnalysis | null }>) => {
      const cb = pending.get(ev.data.id);
      if (cb) {
        pending.delete(ev.data.id);
        cb(ev.data.analysis);
      }
    };
    w.onerror = () => {
      workerFailed = true;
      worker = null;
      for (const [, cb] of pending) {
        cb(null);
      }
      pending.clear();
    };
    worker = w;
    return w;
  } catch {
    workerFailed = true;
    return null;
  }
}

/**
 * Runs `analyzeContent()` off the main thread in a Web Worker for payloads >= 4 KiB,
 * preventing UI jank on large diffs, JSON dumps, tables, and logs.
 */
export function analyzeContentAsync(raw: string, command: string): Promise<ReshapeAnalysis> {
  if (raw.length < WORKER_MIN_BYTES) {
    return Promise.resolve(analyzeContent(raw, command));
  }
  const w = ensureWorker();
  if (!w) {
    return Promise.resolve(analyzeContent(raw, command));
  }
  const id = nextId++;
  return new Promise<ReshapeAnalysis>((resolve) => {
    pending.set(id, (res) => {
      resolve(res ?? analyzeContent(raw, command));
    });
    try {
      w.postMessage({ id, raw, command });
    } catch {
      pending.delete(id);
      resolve(analyzeContent(raw, command));
    }
  });
}
