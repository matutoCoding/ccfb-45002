import { useState } from 'react';
import { useApp } from '../app/store.ts';
import type { SessionData } from '../app/types.ts';
import { saveSession, listSessions, deleteSession, exportSessionJson, importSessionJson } from '../app/storage.ts';
import { generateSession } from '../sim/generate.ts';
import {
  IconPlus,
  IconDownload,
  IconUpload,
  IconTrash,
  IconRecords,
} from '../app/icons.tsx';

export function RecordsPage() {
  const sessions = useApp((s) => s.sessions);
  const setSessions = useApp((s) => s.setSessions);
  const setSession = useApp((s) => s.setSession);
  const setPage = useApp((s) => s.setPage);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  async function refresh() {
    setSessions(await listSessions());
  }

  async function open(s: SessionData) {
    setSession(s);
    setPage('solve');
  }

  async function createGenerated(shots: number) {
    setBusy(true);
    setMsg(null);
    try {
      const seed = Math.floor(Math.random() * 1e9);
      const gen = generateSession({ seed, shots });
      const s = gen.session;
      // embed ground truth so the stats page can report error vs truth
      s.truths = gen.shots.map((g) => g.truth);
      await saveSession(s);
      await refresh();
      setSession(s);
      setPage('solve');
    } catch (e) {
      setMsg(`生成失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  async function onImport(file: File) {
    setBusy(true);
    setMsg(null);
    try {
      const text = await file.text();
      const s = importSessionJson(text);
      s.meta.id = `${s.meta.id}-imported-${Date.now()}`;
      s.meta.createdAt = Date.now();
      await saveSession(s);
      await refresh();
      setMsg(`已导入：${s.meta.name}`);
    } catch (e) {
      setMsg(`导入失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  function onExport(s: SessionData) {
    const blob = new Blob([exportSessionJson(s)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${s.meta.name.replace(/\s+/g, '_')}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function onDelete(s: SessionData) {
    if (!confirm(`删除训练记录“${s.meta.name}”？`)) return;
    await deleteSession(s.meta.id);
    await refresh();
  }

  return (
    <div className="grid" style={{ maxWidth: 1100 }}>
      <div className="row spread wrap">
        <div>
          <h2 style={{ margin: '0 0 4px', fontSize: 18 }}>训练记录</h2>
          <div className="muted tiny">导入或生成一场训练，然后在“轨迹解算”里重建落点。</div>
        </div>
        <div className="row">
          <label className="btn ghost" style={{ position: 'relative', overflow: 'hidden' }}>
            <IconUpload />
            导入记录
            <input
              type="file"
              accept="application/json,.json"
              style={{ position: 'absolute', inset: 0, opacity: 0, cursor: 'pointer' }}
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) onImport(f);
                e.target.value = '';
              }}
            />
          </label>
          <button className="btn primary" disabled={busy} onClick={() => createGenerated(200)}>
            <IconPlus />
            生成 200 拍测试数据
          </button>
        </div>
      </div>

      {msg && (
        <div className="card" style={{ padding: '10px 14px', borderColor: 'var(--line)' }}>
          {msg}
        </div>
      )}

      <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))' }}>
        {sessions.length === 0 && (
          <div className="card" style={{ gridColumn: '1 / -1' }}>
            <div className="empty" style={{ padding: '30px 10px' }}>
              <div className="big">
                <IconRecords />
              </div>
              <div>还没有训练记录</div>
              <button className="btn primary" disabled={busy} onClick={() => createGenerated(200)}>
                生成本地测试数据
              </button>
            </div>
          </div>
        )}
        {sessions.map((s) => (
          <div className="card" key={s.meta.id}>
            <div className="row spread" style={{ alignItems: 'flex-start' }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 600, fontSize: 15 }}>{s.meta.name}</div>
                <div className="muted tiny" style={{ marginTop: 3 }}>
                  {s.meta.venue} · {s.meta.date}
                </div>
                <div className="faint tiny" style={{ marginTop: 2 }}>
                  {s.meta.players.join(' vs ')}
                </div>
              </div>
              <span className="pill neutral">{s.cameras.length} 机位</span>
            </div>
            <div className="divider" />
            <div className="row spread tiny muted">
              <span>
                {s.rallies.length} 回合 · {s.tracks.reduce((a, t) => a + t.points.length, 0)} 采样
              </span>
              <span>{s.meta.source === 'generated' ? '合成数据' : '导入'}</span>
            </div>
            <div className="row" style={{ marginTop: 14, gap: 8 }}>
              <button className="btn primary sm" onClick={() => open(s)}>
                打开
              </button>
              <button className="btn ghost sm" onClick={() => onExport(s)} title="导出 JSON">
                <IconDownload />
              </button>
              <button className="btn ghost sm" onClick={() => onDelete(s)} title="删除">
                <IconTrash />
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
