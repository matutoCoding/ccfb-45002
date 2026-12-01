import type { CourtDef, Player, TrainingRecord, CameraCalib, SolveResult, RawSession } from './types';

/** 全局应用状态(轻量响应式, 发布订阅) */
interface AppState {
  court: CourtDef | null;
  players: Player[];
  records: TrainingRecord[];
  calibrations: CameraCalib[];
  activeRecordId: string | null;
  activeResult: SolveResult | null;
  activeSession: RawSession | null;
}

type Listener = () => void;

const state: AppState = {
  court: null,
  players: [],
  records: [],
  calibrations: [],
  activeRecordId: null,
  activeResult: null,
  activeSession: null,
};

const listeners = new Set<Listener>();

export const store = {
  get: (): Readonly<AppState> => state,
  subscribe(fn: Listener): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  set(patch: Partial<AppState>): void {
    Object.assign(state, patch);
    listeners.forEach((fn) => fn());
  },
};

export function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function toast(msg: string, kind: 'info' | 'error' = 'info'): void {
  const el = document.createElement('div');
  el.className = `toast ${kind === 'error' ? 'error' : ''}`;
  el.textContent = msg;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

export function download(filename: string, content: string, mime = 'application/json'): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export function readFile(accept: string): Promise<{ name: string; text: string }> {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) return reject(new Error('未选择文件'));
      const reader = new FileReader();
      reader.onload = () => resolve({ name: file.name, text: String(reader.result) });
      reader.onerror = () => reject(reader.error);
      reader.readAsText(file);
    };
    input.click();
  });
}

export function fmtNum(v: number, digits = 1): string {
  if (!Number.isFinite(v)) return '—';
  return v.toFixed(digits);
}

export function fmtMm(v: number): string {
  return `${fmtNum(v * 1000, 1)} mm`;
}
