import type { SolveResult, SolverSettings } from './types';
import type { CameraCalib, CourtDef, Player, RawSession } from './types';
import type { SolveRequest, WorkerMessage } from './solver.worker';
import type { SolveProgress } from './core/solver';

export interface SolveHandle {
  done: Promise<SolveResult>;
  cancel: () => void;
}

/** 在 Web Worker 中运行解算流水线, 避免阻塞主线程 */
export function runSolveWorker(
  req: Omit<SolveRequest, never>,
  onProgress: (p: SolveProgress) => void,
): SolveHandle {
  const worker = new Worker(new URL('./solver.worker.ts', import.meta.url), { type: 'module' });
  let settled = false;

  const done = new Promise<SolveResult>((resolve, reject) => {
    worker.onmessage = (ev: MessageEvent<WorkerMessage>) => {
      const msg = ev.data;
      if (msg.type === 'progress') onProgress(msg.payload);
      else if (msg.type === 'done') {
        settled = true;
        worker.terminate();
        resolve(msg.payload);
      } else if (msg.type === 'error') {
        settled = true;
        worker.terminate();
        reject(new Error(msg.payload));
      }
    };
    worker.onerror = (e) => {
      if (!settled) reject(new Error(e.message));
      worker.terminate();
    };
    worker.postMessage(req satisfies SolveRequest);
  });

  return { done, cancel: () => worker.terminate() };
}

export type { SolveRequest, SolverSettings, CameraCalib, CourtDef, Player, RawSession };
