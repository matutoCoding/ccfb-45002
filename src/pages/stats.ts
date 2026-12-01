import type { PlayerStatSummary, Shot, SolveResult, HeatmapCell, CourtDef } from '../types';
import { storage } from '../db';
import { store } from '../app-state';
import { STANDARD_COURT, courtLines } from '../core/court';

export async function renderStats(): Promise<string> {
  const s = store.get();
  const result = s.activeResult ?? await loadLatestResult();
  if (!result) {
    return '<div class="empty">尚无解算结果。请先在"轨迹解算"页运行解算。</div>';
  }
  const players = await storage.listPlayers();
  const court = (await storage.listCourts()).find((c) => c.id === s.records.find((r) => r.id === result.recordId)?.courtId) ?? STANDARD_COURT;
  const summaries = summarize(result, players.map((p) => p.id));

  return `
    <h2 class="page-title">球员统计</h2>
    <p class="page-sub">按球员聚合落点, 区分一发/二发、正手/反手; 热力图为俯视场地, 绿色=界内, 红色=出界。</p>
    <div class="card">
      <div class="pill-row" id="player-filter">
        <button class="secondary" data-player="all">全部球员</button>
        ${players.map((p) => `<button class="secondary" data-player="${p.id}">${p.name}</button>`).join('')}
      </div>
      <div class="pill-row" style="margin-top:10px" id="kind-filter">
        <button class="secondary" data-kind="all">全部</button>
        <button class="secondary" data-kind="serve1">一发</button>
        <button class="secondary" data-kind="serve2">二发</button>
        <button class="secondary" data-kind="forehand">正手</button>
        <button class="secondary" data-kind="backhand">反手</button>
      </div>
    </div>
    <div class="grid grid-2">
      <div class="card"><h3>落点热力图</h3><div id="heatmap">${heatmapHtml(result, court, 'all', 'all')}</div></div>
      <div class="card"><h3>汇总指标</h3><div id="summary-table">${summaryTable(summaries, players)}</div></div>
    </div>`;
}

export async function bindStats(): Promise<void> {
  const setActive = (hostId: string) => {
    document.getElementById(hostId)?.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('button') as HTMLButtonElement | null;
      if (!btn) return;
      if (hostId === 'player-filter') state.player = btn.dataset.player!;
      else state.kind = btn.dataset.kind!;
      document.querySelectorAll(`#${hostId} button`).forEach((b) => b.classList.remove('ghost'));
      btn.classList.add('ghost');
      void refreshHeat();
    });
  };
  setActive('player-filter');
  setActive('kind-filter');
}

const state = { player: 'all', kind: 'all' };

async function refreshHeat(): Promise<void> {
  const result = store.get().activeResult ?? await loadLatestResult();
  const court = (await storage.listCourts())[0] ?? STANDARD_COURT;
  if (!result) return;
  document.getElementById('heatmap')!.innerHTML = heatmapHtml(result, court, state.player, state.kind);
}

async function loadLatestResult() {
  const records = await storage.listRecords();
  const solved = records.filter((r) => r.resultId).sort((a, b) => (b.solvedAt ?? 0) - (a.solvedAt ?? 0))[0];
  if (!solved?.resultId) return null;
  const result = await storage.getResult(solved.resultId);
  store.set({ activeResult: result, activeRecordId: solved.id });
  return result;
}

function filterShots(result: SolveResult, player: string, kind: string): Shot[] {
  return result.shots.filter((sh) => {
    if (!sh.bounce) return false;
    if (player !== 'all' && sh.playerId !== player) return false;
    if (kind === 'serve1') return sh.kind === 'serve' && sh.serveNumber === 1;
    if (kind === 'serve2') return sh.kind === 'serve' && sh.serveNumber === 2;
    if (kind === 'forehand') return sh.kind === 'forehand';
    if (kind === 'backhand') return sh.kind === 'backhand';
    return true;
  });
}

function heatmapHtml(result: SolveResult, court: CourtDef, player: string, kind: string): string {
  const shots = filterShots(result, player, kind);
  const cells = buildHeatCells(shots);
  const maxCount = Math.max(1, ...cells.map((c) => c.count));
  const W = 460;
  const H = (W * court.length) / court.doublesWidth;
  const sx = W / court.doublesWidth;
  const sy = H / court.length;
  const px = (x: number) => (x + court.doublesWidth / 2) * sx;
  const py = (y: number) => (y + court.length / 2) * sy;

  const lines = courtLines(court).map((l) =>
    `<line x1="${px(l.a[0])}" y1="${py(l.a[1])}" x2="${px(l.b[0])}" y2="${py(l.b[1])}" stroke="rgba(255,255,255,0.85)" stroke-width="2"/>`).join('');

  const dots = shots.map((sh) => {
    const b = sh.bounce!;
    const color = b.inCourt ? 'rgba(46,182,125,0.85)' : 'rgba(232,85,85,0.9)';
    const r = 4 + (b.closeCall ? 3 : 0);
    return `<circle cx="${px(b.contact[0])}" cy="${py(b.contact[1])}" r="${r}" fill="${color}" stroke="#fff" stroke-width="0.6">
      <title>${sh.kind} ${b.inCourt ? '界内' : '出界'} CI=${(b.ci95Radius * 1000).toFixed(0)}mm</title></circle>`;
  }).join('');

  const heat = cells.map((c) => {
    const alpha = 0.12 + 0.4 * (c.count / maxCount);
    return `<div class="heat-cell" style="left:${px(c.x)}px; top:${py(c.y)}px; width:${34 * sx}px; height:${34 * sy}px; background:rgba(240,168,50,${alpha})"></div>`;
  }).join('');

  return `<div style="position:relative; width:${W}px; margin:0 auto">
    <svg class="court-svg" viewBox="0 0 ${W} ${H}" style="position:absolute; inset:0">${lines}${dots}</svg>
    <div style="position:absolute; inset:0">${heat}</div>
    <div style="height:${H}px"></div>
    <p class="muted" style="text-align:center; margin-top:6px">${shots.length} 个落点 · 圆圈为实际反弹, 暖色为核密度</p>
  </div>`;
}

function buildHeatCells(shots: Shot[], cellSize = 0.8): HeatmapCell[] {
  const map = new Map<string, HeatmapCell>();
  for (const sh of shots) {
    const b = sh.bounce!;
    const key = `${Math.round(b.contact[0] / cellSize)},${Math.round(b.contact[1] / cellSize)}`;
    let cell = map.get(key);
    if (!cell) {
      cell = {
        x: Math.round(b.contact[0] / cellSize) * cellSize,
        y: Math.round(b.contact[1] / cellSize) * cellSize,
        count: 0,
        inCount: 0,
      };
      map.set(key, cell);
    }
    cell.count += 1;
    if (b.inCourt) cell.inCount += 1;
  }
  return [...map.values()];
}

function summarize(result: SolveResult, playerIds: string[]): PlayerStatSummary[] {
  return playerIds.map((playerId) => {
    const shots = result.shots.filter((s) => s.playerId === playerId && s.bounce);
    const bounces = shots.map((s) => s.bounce!);
    const speeds = shots.map((s) => s.stats.launchSpeed).filter((v) => v > 0);
    const spins = shots.map((s) => s.stats.spinRpm).filter((v) => v > 0);
    const cis = bounces.map((b) => b.ci95Radius * 1000);
    const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
    return {
      playerId,
      total: shots.length,
      inCount: bounces.filter((b) => b.inCourt).length,
      outCount: bounces.filter((b) => !b.inCourt).length,
      firstServeCount: shots.filter((s) => s.kind === 'serve' && s.serveNumber === 1).length,
      secondServeCount: shots.filter((s) => s.kind === 'serve' && s.serveNumber === 2).length,
      forehandCount: shots.filter((s) => s.kind === 'forehand').length,
      backhandCount: shots.filter((s) => s.kind === 'backhand').length,
      avgSpeed: avg(speeds),
      maxSpeed: speeds.length ? Math.max(...speeds) : 0,
      avgSpinRpm: avg(spins),
      avgCi95Mm: avg(cis),
      closeCallCount: bounces.filter((b) => b.closeCall).length,
    };
  });
}

function summaryTable(rows: PlayerStatSummary[], players: { id: string; name: string }[]): string {
  const name = (id: string) => players.find((p) => p.id === id)?.name ?? id;
  return `<table><thead><tr>
    <th>球员</th><th>落点</th><th>界内率</th><th>一发/二发</th><th>正/反手</th>
    <th>均速 km/h</th><th>最快</th><th>均转速 rpm</th><th>CI均值</th><th>压线</th>
  </tr></thead><tbody>
  ${rows.map((r) => `<tr>
    <td><b>${name(r.playerId)}</b></td>
    <td>${r.total}</td>
    <td>${r.total ? ((r.inCount / r.total) * 100).toFixed(0) : 0}%</td>
    <td>${r.firstServeCount}/${r.secondServeCount}</td>
    <td>${r.forehandCount}/${r.backhandCount}</td>
    <td>${(r.avgSpeed * 3.6).toFixed(1)}</td>
    <td>${(r.maxSpeed * 3.6).toFixed(1)}</td>
    <td>${r.avgSpinRpm.toFixed(0)}</td>
    <td>${r.avgCi95Mm.toFixed(1)}mm</td>
    <td>${r.closeCallCount}</td>
  </tr>`).join('')}
  </tbody></table>`;
}
