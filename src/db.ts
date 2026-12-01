import type {
  CameraCalib, CourtDef, Player, RawSession, SolveResult, SolverSettings, TrainingRecord,
} from './types';
import { DEFAULT_SOLVER_SETTINGS } from './types';

const DB_NAME = 'tennis-3d-replay';
const DB_VERSION = 1;
const STORES = {
  records: 'records',
  calibrations: 'calibrations',
  sessions: 'sessions',
  results: 'results',
  courts: 'courts',
  players: 'players',
  settings: 'settings',
} as const;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of Object.values(STORES)) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const s = db.transaction(store, mode).objectStore(store);
        const r = fn(s);
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      }),
  );
}

async function putAll<T extends { id: string }>(store: string, items: T[]): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const t = db.transaction(store, 'readwrite');
    const s = t.objectStore(store);
    for (const it of items) s.put(it, it.id);
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}

export const storage = {
  // 训练记录
  listRecords: () => tx<TrainingRecord[]>(STORES.records, 'readonly', (s) => s.getAll() as IDBRequest<TrainingRecord[]>),
  saveRecord: (r: TrainingRecord) => tx(STORES.records, 'readwrite', (s) => s.put(r, r.id)),
  deleteRecord: async (id: string) => {
    const rec = await tx<TrainingRecord>(STORES.records, 'readonly', (s) => s.get(id));
    await tx(STORES.records, 'readwrite', (s) => s.delete(id));
    if (rec?.sessionId) await tx(STORES.sessions, 'readwrite', (s) => s.delete(rec.sessionId!));
    if (rec?.resultId) await tx(STORES.results, 'readwrite', (s) => s.delete(rec.resultId!));
  },

  // 标定
  listCalibrations: () => tx<CameraCalib[]>(STORES.calibrations, 'readonly', (s) => s.getAll() as IDBRequest<CameraCalib[]>),
  saveCalibration: (c: CameraCalib) => tx(STORES.calibrations, 'readwrite', (s) => s.put(c, c.id)),
  saveCalibrations: (cs: CameraCalib[]) => putAll(STORES.calibrations, cs),
  deleteCalibration: (id: string) => tx(STORES.calibrations, 'readwrite', (s) => s.delete(id)),

  // 原始会话
  saveSession: (sess: RawSession) => tx(STORES.sessions, 'readwrite', (s) => s.put(sess, sess.id)),
  getSession: (id: string) => tx<RawSession>(STORES.sessions, 'readonly', (s) => s.get(id)),

  // 解算结果
  saveResult: (r: SolveResult) => tx(STORES.results, 'readwrite', (s) => s.put(r, r.id)),
  getResult: (id: string) => tx<SolveResult>(STORES.results, 'readonly', (s) => s.get(id)),

  // 球场
  listCourts: () => tx<CourtDef[]>(STORES.courts, 'readonly', (s) => s.getAll() as IDBRequest<CourtDef[]>),
  saveCourt: (c: CourtDef) => tx(STORES.courts, 'readwrite', (s) => s.put(c, c.id)),

  // 球员
  listPlayers: () => tx<Player[]>(STORES.players, 'readonly', (s) => s.getAll() as IDBRequest<Player[]>),
  savePlayers: (ps: Player[]) => putAll(STORES.players, ps),

  // 设置
  getSettings: async (): Promise<SolverSettings> => {
    const v = await tx<SolverSettings | undefined>(STORES.settings, 'readonly', (s) => s.get('solver'));
    return v ?? DEFAULT_SOLVER_SETTINGS;
  },
  saveSettings: (s: SolverSettings) => tx(STORES.settings, 'readwrite', (store) => store.put(s, 'solver')),
};

export async function seedDefaults(court: CourtDef, players: Player[]): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const t = db.transaction([STORES.courts, STORES.players, STORES.settings], 'readwrite');
    t.objectStore(STORES.courts).put(court, court.id);
    t.objectStore(STORES.players).put(players[0], players[0].id);
    t.objectStore(STORES.players).put(players[1], players[1].id);
    t.objectStore(STORES.settings).put(DEFAULT_SOLVER_SETTINGS, 'solver');
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}
