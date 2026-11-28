import { useEffect } from 'react';
import { useApp, type PageKey } from './store.ts';
import {
  IconRecords,
  IconCamera,
  IconSolve,
  IconReplay,
  IconStats,
  IconSettings,
} from './icons.tsx';
import { RecordsPage } from '../pages/RecordsPage.tsx';
import { CalibrationPage } from '../pages/CalibrationPage.tsx';
import { SolvePage } from '../pages/SolvePage.tsx';
import { ReplayPage } from '../pages/ReplayPage.tsx';
import { StatsPage } from '../pages/StatsPage.tsx';
import { SettingsPage } from '../pages/SettingsPage.tsx';
import { listSessions } from './storage.ts';

const NAV: { key: PageKey; label: string; icon: () => React.ReactElement }[] = [
  { key: 'records', label: '训练记录', icon: IconRecords },
  { key: 'calibration', label: '相机标定', icon: IconCamera },
  { key: 'solve', label: '轨迹解算', icon: IconSolve },
  { key: 'replay', label: '落点回放', icon: IconReplay },
  { key: 'stats', label: '球员统计', icon: IconStats },
  { key: 'settings', label: '设置', icon: IconSettings },
];

const PAGE_TITLE: Record<PageKey, string> = {
  records: '训练记录',
  calibration: '相机标定',
  solve: '轨迹解算',
  replay: '落点回放',
  stats: '球员统计',
  settings: '设置',
};

export function App() {
  const page = useApp((s) => s.page);
  const setPage = useApp((s) => s.setPage);
  const session = useApp((s) => s.session);
  const setSessions = useApp((s) => s.setSessions);
  const settings = useApp((s) => s.settings);
  const shots = useApp((s) => s.shots);

  useEffect(() => {
    listSessions()
      .then(setSessions)
      .catch(() => setSessions([]));
  }, [setSessions]);

  useEffect(() => {
    document.documentElement.dataset.theme = settings.theme;
  }, [settings.theme]);

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <div className="logo" />
          <div>
            <h1>落点重建回放</h1>
            <span>多机位三维解算</span>
          </div>
        </div>
        {NAV.map((n) => (
          <button
            key={n.key}
            className={`nav-item ${page === n.key ? 'active' : ''}`}
            onClick={() => setPage(n.key)}
          >
            <span className="ic">
              <n.icon />
            </span>
            {n.label}
          </button>
        ))}
        <div className="sidebar-foot">
          {session ? (
            <>
              <div style={{ color: 'var(--fg-dim)', marginBottom: 2 }}>{session.meta.name}</div>
              {shots.length > 0 ? `${shots.length} 拍已解算` : '尚未解算'}
            </>
          ) : (
            '未打开训练记录'
          )}
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <span className="title">{PAGE_TITLE[page]}</span>
          {session && page !== 'records' && (
            <span className="sub">
              {session.meta.venue} · {session.meta.date} · {session.meta.players.join(' vs ')}
            </span>
          )}
          <span className="spacer" />
          {session && (
            <span className="pill neutral">
              {session.cameras.length} 机位 · {session.tracks.reduce((a, t) => a + t.points.length, 0)} 采样点
            </span>
          )}
        </header>
        <div className={page === 'replay' ? 'page flush' : 'page'}>
          {page === 'records' && <RecordsPage />}
          {page === 'calibration' && <CalibrationPage />}
          {page === 'solve' && <SolvePage />}
          {page === 'replay' && <ReplayPage />}
          {page === 'stats' && <StatsPage />}
          {page === 'settings' && <SettingsPage />}
        </div>
      </div>
    </div>
  );
}
