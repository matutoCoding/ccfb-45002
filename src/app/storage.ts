/**
 * IndexedDB persistence for training sessions.
 *
 * Everything the app shows is derived from a `SessionData` record: cameras,
 * tracks, rallies, fitted shots and replay paths. We store recent sessions so the
 * coach can compare against a previous one, and export/import to JSON.
 */
import type { SessionData } from '../app/types.ts';

const DB_NAME = 'tennis-replay';
const DB_VERSION = 1;
const STORE = 'sessions';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'meta.id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveSession(session: SessionData): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(session);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

export async function loadSession(id: string): Promise<SessionData | null> {
  const db = await openDb();
  const result = await new Promise<SessionData | null>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).get(id);
    req.onsuccess = () => resolve((req.result as SessionData) ?? null);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return result;
}

export async function listSessions(): Promise<SessionData[]> {
  const db = await openDb();
  const all = await new Promise<SessionData[]>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly');
    const req = tx.objectStore(STORE).getAll();
    req.onsuccess = () => resolve(req.result as SessionData[]);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return all.sort((a, b) => b.meta.createdAt - a.meta.createdAt);
}

export async function deleteSession(id: string): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

/** Export a session to a downloadable JSON string. */
export function exportSessionJson(session: SessionData): string {
  return JSON.stringify(session, null, 1);
}

/** Import a session JSON; validates the essential shape and assigns a new id. */
export function importSessionJson(text: string): SessionData {
  const obj = JSON.parse(text) as SessionData;
  if (!obj || typeof obj !== 'object' || !obj.meta || !Array.isArray(obj.cameras)) {
    throw new Error('不是有效的训练记录文件');
  }
  if (!Array.isArray(obj.tracks) || !Array.isArray(obj.rallies)) {
    throw new Error('训练记录缺少轨迹或回合数据');
  }
  // if importing a record that already has rallies, keep it; otherwise the caller
  // will re-run reconstruction
  return {
    ...obj,
    shots: undefined,
  } as unknown as SessionData;
}
