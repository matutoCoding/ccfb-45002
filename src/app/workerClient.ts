/**
 * Worker client. Wraps the reconstruction Web Worker in a promise-based API so
 * pages can await results without touching postMessage directly.
 */
import ReconstructWorker from '../workers/reconstruct.worker.ts?worker';
import type { WorkerRequest, WorkerResponse, ReconstructPayload } from '../workers/reconstruct.worker.ts';
import type { SessionData } from './types.ts';

let worker: Worker | null = null;
function getWorker(): Worker {
  if (!worker) {
    worker = new ReconstructWorker();
  }
  return worker;
}

export interface ReconstructHandlers {
  onProgress?: (stage: string, done: number, total: number) => void;
}

export function reconstructInWorker(
  session: SessionData,
  handlers: ReconstructHandlers = {},
): Promise<ReconstructPayload> {
  return new Promise((resolve, reject) => {
    const w = getWorker();
    // replace the handler each call; only one reconstruction runs at a time
    w.onmessage = (e: MessageEvent<WorkerResponse>) => {
      const m = e.data;
      if (m.kind === 'progress') {
        handlers.onProgress?.(m.stage, m.done, m.total);
      } else if (m.kind === 'result') {
        resolve(m.payload);
      } else if (m.kind === 'error') {
        reject(new Error(m.message));
      }
    };
    w.onerror = (e) => reject(new Error(e.message || '解算线程出错'));
    const req: WorkerRequest = { kind: 'reconstruct', session };
    w.postMessage(req);
  });
}

export function generateInWorker(seed: number, shots: number, pixelNoise?: number): Promise<SessionData> {
  return new Promise((resolve, reject) => {
    const w = getWorker();
    w.onmessage = (e: MessageEvent<WorkerResponse>) => {
      const m = e.data;
      if (m.kind === 'generated') resolve(m.session);
      else if (m.kind === 'error') reject(new Error(m.message));
    };
    w.onerror = (e) => reject(new Error(e.message || '生成数据出错'));
    const req: WorkerRequest = { kind: 'generate', seed, shots, pixelNoise };
    w.postMessage(req);
  });
}
