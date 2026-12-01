/// <reference lib="webworker" />
import type {
  CameraCalib, CourtDef, Player, RawSession, SolveResult, SolverSettings,
} from './types';
import { solveSession, type SolveProgress } from './core/solver';

export interface SolveRequest {
  recordId: string;
  session: RawSession;
  calibration: CameraCalib[];
  court: CourtDef;
  players: Player[];
  settings: SolverSettings;
}

export type WorkerMessage =
  | { type: 'progress'; payload: SolveProgress }
  | { type: 'done'; payload: SolveResult }
  | { type: 'error'; payload: string };

const ctx = self as unknown as DedicatedWorkerGlobalScope;

ctx.onmessage = (ev: MessageEvent<SolveRequest>) => {
  try {
    const result = solveSession({
      ...ev.data,
      onProgress: (p) => ctx.postMessage({ type: 'progress', payload: p } satisfies WorkerMessage),
    });
    ctx.postMessage({ type: 'done', payload: result } satisfies WorkerMessage);
  } catch (err) {
    ctx.postMessage({
      type: 'error',
      payload: err instanceof Error ? err.message : String(err),
    } satisfies WorkerMessage);
  }
};

export {};
