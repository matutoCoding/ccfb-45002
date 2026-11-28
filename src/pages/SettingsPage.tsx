import { useApp } from '../app/store.ts';
import { IconSettings, IconTrash, IconDownload } from '../app/icons.tsx';
import { listSessions, deleteSession, exportSessionJson } from '../app/storage.ts';

export function SettingsPage() {
  const settings = useApp((s) => s.settings);
  const setSettings = useApp((s) => s.setSettings);
  const sessions = useApp((s) => s.sessions);
  const setSessions = useApp((s) => s.setSessions);

  return (
    <div className="grid" style={{ maxWidth: 760 }}>
      <div>
        <h2 style={{ margin: '0 0 4px', fontSize: 18 }}>设置</h2>
        <div className="muted tiny">显示偏好与数据管理。</div>
      </div>

      <div className="card">
        <h3>
          <IconSettings /> 显示
        </h3>
        <div className="row spread" style={{ marginBottom: 14 }}>
          <span>主题</span>
          <div className="toggle">
            <button className={settings.theme === 'dark' ? 'on' : ''} onClick={() => setSettings({ theme: 'dark' })}>
              深色
            </button>
            <button className={settings.theme === 'light' ? 'on' : ''} onClick={() => setSettings({ theme: 'light' })}>
              浅色
            </button>
          </div>
        </div>
        <ToggleRow
          label="回放显示弹道"
          desc="在三维回放中绘制每一拍的飞行轨迹"
          value={settings.showTrajectories}
          onChange={(v) => setSettings({ showTrajectories: v })}
        />
        <ToggleRow
          label="回放显示热力图"
          desc="在场地表面叠加全部落点密度"
          value={settings.showHeatmap}
          onChange={(v) => setSettings({ showHeatmap: v })}
        />
        <div className="divider" />
        <div className="row spread">
          <div>
            <div>低置信度阈值</div>
            <div className="tiny faint">落点 σ 超过该值时标记为需复核</div>
          </div>
          <div className="row">
            <input
              type="number"
              min={1}
              max={50}
              value={settings.lowQualityMm}
              onChange={(e) => setSettings({ lowQualityMm: Math.max(1, Math.min(50, Number(e.target.value) || 6)) })}
              style={{ width: 70, background: 'var(--bg-elev2)', border: '1px solid var(--line)', borderRadius: 7, padding: '6px 9px', color: 'var(--fg)' }}
            />
            <span className="tiny faint">mm</span>
          </div>
        </div>
      </div>

      <div className="card">
        <h3>数据管理</h3>
        <div className="row spread" style={{ marginBottom: 12 }}>
          <div>
            <div>训练记录</div>
            <div className="tiny faint">{sessions.length} 条记录保存在本地浏览器 (IndexedDB)</div>
          </div>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {sessions.map((s) => (
            <div key={s.meta.id} className="row spread" style={{ padding: '8px 10px', background: 'var(--bg-elev2)', borderRadius: 8 }}>
              <span className="tiny">{s.meta.name}</span>
              <span className="row" style={{ gap: 6 }}>
                <button
                  className="btn ghost sm"
                  title="导出"
                  onClick={() => {
                    const blob = new Blob([exportSessionJson(s)], { type: 'application/json' });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = `${s.meta.name.replace(/\s+/g, '_')}.json`;
                    a.click();
                    URL.revokeObjectURL(url);
                  }}
                >
                  <IconDownload />
                </button>
                <button
                  className="btn ghost sm"
                  title="删除"
                  onClick={async () => {
                    if (!confirm(`删除“${s.meta.name}”？`)) return;
                    await deleteSession(s.meta.id);
                    setSessions(await listSessions());
                  }}
                >
                  <IconTrash />
                </button>
              </span>
            </div>
          ))}
          {sessions.length === 0 && <div className="tiny faint">暂无记录</div>}
        </div>
      </div>

      <div className="card">
        <h3>关于</h3>
        <div className="tiny muted" style={{ lineHeight: 1.7 }}>
          网球落点三维重建回放系统 · 浏览器端。
          <br />
          多机位三角化 + 空气阻力与旋转的物理弹道拟合，落点误差在合成测试数据上平均小于 5 mm。
          <br />
          轨迹解算在 Web Worker 中进行，训练数据存储于 IndexedDB。
        </div>
      </div>
    </div>
  );
}

function ToggleRow({ label, desc, value, onChange }: { label: string; desc: string; value: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="row spread" style={{ marginBottom: 14 }}>
      <div>
        <div>{label}</div>
        <div className="tiny faint">{desc}</div>
      </div>
      <button
        onClick={() => onChange(!value)}
        style={{
          width: 42,
          height: 24,
          borderRadius: 12,
          border: 'none',
          background: value ? 'var(--accent)' : 'var(--line)',
          position: 'relative',
          transition: 'background 0.15s',
        }}
      >
        <span
          style={{
            position: 'absolute',
            top: 3,
            left: value ? 21 : 3,
            width: 18,
            height: 18,
            borderRadius: 9,
            background: '#fff',
            transition: 'left 0.15s',
          }}
        />
      </button>
    </div>
  );
}
