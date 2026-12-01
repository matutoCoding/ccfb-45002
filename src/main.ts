import './styles.css';
import { currentRoute, navigate, onRouteChange, ROUTE_LABELS, type Route } from './router';
import { seedDefaults, storage } from './db';
import { STANDARD_COURT } from './core/court';
import { store } from './app-state';
import { renderRecords, bindRecords } from './pages/records';
import { renderCalibration, bindCalibration } from './pages/calibration';
import { renderSolve, bindSolve } from './pages/solve';
import { renderReplay, bindReplay, disposeReplay } from './pages/replay';
import { renderStats, bindStats } from './pages/stats';
import { renderSettings, bindSettings } from './pages/settings';

const PLAYERS = [
  { id: 'p-near', name: '球员 A(近侧)', side: 'near' as const },
  { id: 'p-far', name: '球员 B(远侧)', side: 'far' as const },
];

async function bootstrap(): Promise<void> {
  await seedDefaults(STANDARD_COURT, PLAYERS);
  const [records, calibrations] = await Promise.all([
    storage.listRecords(),
    storage.listCalibrations(),
  ]);
  store.set({ records, calibrations, court: STANDARD_COURT, players: PLAYERS });
  await renderRoute(currentRoute());
  onRouteChange((r) => void renderRoute(r));
}

async function renderRoute(route: Route): Promise<void> {
  disposeReplay();
  renderHeader(route);
  const main = document.querySelector('main')!;
  try {
    switch (route) {
      case 'records':
        main.innerHTML = await renderRecords();
        await bindRecords();
        break;
      case 'calibration':
        main.innerHTML = await renderCalibration();
        await bindCalibration();
        break;
      case 'solve':
        main.innerHTML = await renderSolve();
        await bindSolve();
        break;
      case 'replay':
        main.innerHTML = await renderReplay();
        await bindReplay();
        break;
      case 'stats':
        main.innerHTML = await renderStats();
        await bindStats();
        break;
      case 'settings':
        main.innerHTML = await renderSettings();
        await bindSettings();
        break;
    }
  } catch (err) {
    main.innerHTML = `<div class="empty">页面加载失败: ${err instanceof Error ? err.message : String(err)}</div>`;
  }
}

function renderHeader(active: Route): void {
  const header = document.querySelector('.app-header')!;
  const routes: Route[] = ['records', 'calibration', 'solve', 'replay', 'stats', 'settings'];
  header.innerHTML = `
    <div class="logo">网球三维落点系统<small>4 路高速相机 · 三角化 · 物理拟合</small></div>
    <nav class="nav">
      ${routes.map((r) => `<a href="#/${r}" class="${r === active ? 'active' : ''}">${ROUTE_LABELS[r]}</a>`).join('')}
    </nav>`;
}

if (!location.hash) navigate('records');
void bootstrap();
