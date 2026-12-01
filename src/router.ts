export type Route =
  | 'records'
  | 'calibration'
  | 'solve'
  | 'replay'
  | 'stats'
  | 'settings';

const ROUTES: Route[] = ['records', 'calibration', 'solve', 'replay', 'stats', 'settings'];

export function currentRoute(): Route {
  const h = location.hash.replace('#/', '').split('?')[0] as Route;
  return ROUTES.includes(h) ? h : 'records';
}

export function navigate(route: Route): void {
  location.hash = `#/${route}`;
}

export function onRouteChange(fn: (r: Route) => void): () => void {
  const handler = () => fn(currentRoute());
  window.addEventListener('hashchange', handler);
  return () => window.removeEventListener('hashchange', handler);
}

export const ROUTE_LABELS: Record<Route, string> = {
  records: '训练记录',
  calibration: '相机标定',
  solve: '轨迹解算',
  replay: '落点回放',
  stats: '球员统计',
  settings: '设置',
};
