/**
 * Global application store (zustand). Holds the active session, the
 * reconstruction result and UI-level selections shared between pages.
 */
import { create } from 'zustand';
import type { BounceEvent, CameraCalibration, PathSample, Rally, SessionData, Shot, SessionStats, ShotStats } from './types.ts';
import type { CameraParams } from '../core/camera.ts';
import { computeStats } from './stats.ts';

export type PageKey = 'records' | 'calibration' | 'solve' | 'replay' | 'stats' | 'settings';

interface AppState {
  page: PageKey;
  setPage: (p: PageKey) => void;

  /** all saved sessions (light metadata for the records list) */
  sessions: SessionData[];
  setSessions: (s: SessionData[]) => void;

  /** the session currently open */
  session: SessionData | null;
  setSession: (s: SessionData | null) => void;

  /** reconstruction output for the active session */
  shots: Shot[];
  rallies: Rally[];
  paths: Record<string, PathSample[]>;
  points3dCount: number;
  timings: Record<string, number>;

  setReconstruction: (r: { shots: Shot[]; rallies: Rally[]; paths: Record<string, PathSample[]>; points3dCount: number; timings: Record<string, number> }) => void;

  /** worker status */
  solving: boolean;
  progress: { stage: string; done: number; total: number } | null;
  setSolving: (b: boolean) => void;
  setProgress: (p: AppState['progress']) => void;
  error: string | null;
  setError: (e: string | null) => void;

  /** replay selection */
  activeRally: number;
  setActiveRally: (i: number) => void;
  activeShot: number; // index within rally
  setActiveShot: (i: number) => void;
  playbackT: number;
  setPlaybackT: (t: number) => void;
  playing: boolean;
  setPlaying: (b: boolean) => void;

  /** calibrated cameras for the active session (edited live on the calibration page) */
  cameras: CameraCalibration[];
  setCameras: (c: CameraCalibration[]) => void;
  updateCamera: (index: number, cam: CameraParams, rmsPx: number) => void;

  /** stats computed from the active shots */
  stats: SessionStats | null;
  computeStats: () => void;

  /** settings */
  settings: {
    theme: 'dark' | 'light';
    units: 'metric' | 'imperial';
    showTrajectories: boolean;
    showHeatmap: boolean;
    lowQualityMm: number;
  };
  setSettings: (s: Partial<AppState['settings']>) => void;
}

export const useApp = create<AppState>((set, get) => ({
  page: 'records',
  setPage: (p) => set({ page: p }),

  sessions: [],
  setSessions: (s) => set({ sessions: s }),

  session: null,
  setSession: (s) =>
    set({
      session: s,
      cameras: s ? s.cameras.map((c) => ({ ...c })) : [],
      shots: [],
      rallies: s?.rallies ?? [],
      paths: s?.paths ?? {},
      stats: null,
      activeRally: 0,
      activeShot: 0,
      playbackT: 0,
      playing: false,
    }),

  shots: [],
  rallies: [],
  paths: {},
  points3dCount: 0,
  timings: {},
  setReconstruction: (r) => {
    set({ ...r, stats: null });
    get().computeStats();
  },

  solving: false,
  progress: null,
  setSolving: (b) => set({ solving: b }),
  setProgress: (p) => set({ progress: p }),
  error: null,
  setError: (e) => set({ error: e }),

  activeRally: 0,
  setActiveRally: (i) => set({ activeRally: i, activeShot: 0, playbackT: 0 }),
  activeShot: 0,
  setActiveShot: (i) => set({ activeShot: i }),
  playbackT: 0,
  setPlaybackT: (t) => set({ playbackT: t }),
  playing: false,
  setPlaying: (b) => set({ playing: b }),

  cameras: [],
  setCameras: (c) => set({ cameras: c }),
  updateCamera: (index, cam, rmsPx) =>
    set((st) => {
      const cameras = st.cameras.slice();
      if (!cameras[index]) return {};
      cameras[index] = { ...cameras[index], camera: cam, rmsPx, calibratedAt: Date.now(), fromFile: false };
      return { cameras };
    }),

  stats: null,
  computeStats: () => {
    const { shots, session } = get();
    if (!session) return;
    set({ stats: computeStats(shots, session) });
  },

  settings: {
    theme: 'dark',
    units: 'metric',
    showTrajectories: true,
    showHeatmap: true,
    lowQualityMm: 6,
  },
  setSettings: (s) => set((st) => ({ settings: { ...st.settings, ...s } })),
}));

export type { BounceEvent, Shot, ShotStats };
