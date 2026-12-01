import type { SolveResult } from '../types';
import { storage } from '../db';
import { store, fmtNum } from '../app-state';
import { STANDARD_COURT } from '../core/court';
import { createReplay, type ReplayHandle } from '../babylon/replay-scene';

let handle: ReplayHandle | null = null;

export async function renderReplay(): Promise<string> {
  const result = store.get().activeResult ?? await loadResult();
  if (!result) {
    return '<div class="empty">尚无解算结果。请先运行轨迹解算。</div>';
  }
  const closeCalls = result.shots.filter((s) => s.bounce?.closeCall);

  return `
    <h2 class="page-title">落点回放</h2>
    <p class="page-sub">鼠标拖拽旋转、滚轮缩放、右键平移; 绿=界内, 红=出界, 橙=压线。点击下方列表可定位任意一拍。</p>
    <div class="grid" style="grid-template-columns: 1fr 340px">
      <div class="card" style="padding:10px">
        <canvas id="replay-canvas" style="width:100%; height:620px; outline:none; border-radius:6px; touch-action:none"></canvas>
        <div class="pill-row" style="margin-top:10px; align-items:center">
          <button id="play-btn">暂停</button>
          <button class="secondary" id="prev-shot">上一拍</button>
          <button class="secondary" id="next-shot">下一拍</button>
          <button class="ghost" id="reset-view">复位视角</button>
          <label style="margin:0">速度
            <select id="speed-sel" style="width:auto; display:inline-block; margin-left:6px">
              <option value="0.15">0.25×</option>
              <option value="0.35" selected>0.5×</option>
              <option value="0.7">1×</option>
              <option value="1.4">2×</option>
            </select>
          </label>
        </div>
      </div>
      <div class="card" style="max-height:680px; overflow:auto">
        <h3>拍次列表 (${result.shots.length})</h3>
        <div id="shot-list" style="font-size:12px"></div>
        <h3 style="margin-top:16px">压线复核 (${closeCalls.length})</h3>
        <div id="close-list" style="font-size:12px"></div>
      </div>
    </div>
    <div class="card" id="shot-detail"><h3>拍次详情</h3><div class="muted">选择一拍查看落点与置信区间。</div></div>`;
}

async function loadResult(): Promise<SolveResult | null> {
  const records = await storage.listRecords();
  const solved = records.filter((r) => r.resultId).sort((a, b) => (b.solvedAt ?? 0) - (a.solvedAt ?? 0))[0];
  if (!solved?.resultId) return null;
  const result = await storage.getResult(solved.resultId);
  store.set({ activeResult: result, activeRecordId: solved.id });
  return result;
}

export async function bindReplay(): Promise<void> {
  const result = store.get().activeResult;
  const court = (await storage.listCourts())[0] ?? STANDARD_COURT;
  if (!result) return;

  const canvas = document.getElementById('replay-canvas') as HTMLCanvasElement;
  handle = createReplay(canvas, court, result, (idx) => highlightShot(idx));

  renderShotList(result, 0);
  renderCloseList(result);
  showDetail(result, 0);

  let playing = true;
  document.getElementById('play-btn')!.addEventListener('click', () => {
    playing = !playing;
    handle!.setPlaying(playing);
    document.getElementById('play-btn')!.textContent = playing ? '暂停' : '播放';
  });
  document.getElementById('prev-shot')!.addEventListener('click', () => {
    const cur = currentIndex;
    handle!.setShotIndex(cur - 1);
  });
  document.getElementById('next-shot')!.addEventListener('click', () => {
    handle!.setShotIndex(currentIndex + 1);
  });
  document.getElementById('reset-view')!.addEventListener('click', () => handle!.resetView());
  document.getElementById('speed-sel')!.addEventListener('change', (e) => {
    handle!.setSpeed(Number((e.target as HTMLSelectElement).value));
  });
}

let currentIndex = 0;

function highlightShot(idx: number): void {
  currentIndex = idx;
  document.querySelectorAll<HTMLElement>('#shot-list [data-shot]').forEach((el) => {
    el.style.background = Number(el.dataset.shot) === idx ? 'rgba(54,197,240,0.15)' : '';
  });
}

function renderShotList(result: SolveResult, active: number): void {
  const host = document.getElementById('shot-list')!;
  host.innerHTML = result.shots.map((s, i) => {
    const b = s.bounce;
    const badge = !b ? '<span class="badge info">无反弹</span>'
      : b.closeCall ? '<span class="badge warn">压线</span>'
      : b.inCourt ? '<span class="badge in">界内</span>'
      : '<span class="badge out">出界</span>';
    return `<div data-shot="${i}" style="padding:7px 9px; border-bottom:1px solid var(--border); cursor:pointer; ${i === active ? 'background:rgba(54,197,240,0.15)' : ''}">
      #${i + 1} ${badge} <span class="muted">${s.kind}${s.serveNumber ? ` ${s.serveNumber}发` : ''}</span>
      ${b ? `<span class="muted mono" style="float:right">CI ${(b.ci95Radius * 1000).toFixed(0)}mm</span>` : ''}
    </div>`;
  }).join('');
  host.addEventListener('click', (e) => {
    const el = (e.target as HTMLElement).closest('[data-shot]') as HTMLElement | null;
    if (!el) return;
    const idx = Number(el.dataset.shot);
    handle!.setShotIndex(idx);
    showDetail(result, idx);
  });
}

function renderCloseList(result: SolveResult): void {
  const host = document.getElementById('close-list')!;
  const close = result.shots.map((s, i) => ({ s, i })).filter((x) => x.s.bounce?.closeCall);
  if (!close.length) {
    host.innerHTML = '<div class="muted">本场无压线球。</div>';
    return;
  }
  host.innerHTML = close.map(({ s, i }) => {
    const b = s.bounce!;
    return `<div data-close="${i}" style="padding:7px 9px; border-bottom:1px solid var(--border); cursor:pointer">
      #${i + 1} 裕度 ${fmtNum(b.lineMargin * 1000, 0)}mm · CI ${(b.ci95Radius * 1000).toFixed(0)}mm
      <button class="sm ghost" style="float:right">放大</button>
    </div>`;
  }).join('');
  host.addEventListener('click', (e) => {
    const el = (e.target as HTMLElement).closest('[data-close]') as HTMLElement | null;
    if (!el) return;
    const idx = Number(el.dataset.close);
    const b = result.shots[idx].bounce!;
    handle!.setShotIndex(idx);
    handle!.focusCloseCall(b);
    showDetail(result, idx);
  });
}

function showDetail(result: SolveResult, idx: number): void {
  const s = result.shots[idx];
  if (!s) return;
  const b = s.bounce;
  const host = document.getElementById('shot-detail')!;
  host.innerHTML = `<h3>第 ${idx + 1} 拍详情</h3>
    <div class="grid grid-4">
      <div class="stat"><div class="value">${(s.stats.launchSpeed * 3.6).toFixed(1)}</div><div class="label">出发速度 km/h</div></div>
      <div class="stat"><div class="value">${s.stats.spinRpm.toFixed(0)}</div><div class="label">转速 rpm</div></div>
      <div class="stat"><div class="value ${b && b.ci95Radius * 1000 < 10 ? 'green' : 'amber'}">${b ? (b.ci95Radius * 1000).toFixed(1) : '—'}</div><div class="label">95% CI 半径 mm</div></div>
      <div class="stat"><div class="value">${(s.fit.rpe * 1000).toFixed(1)}</div><div class="label">拟合 RMS mm</div></div>
    </div>
    ${b ? `<table style="margin-top:14px">
      <tr><th>接触点 (x, y)</th><td class="mono">(${b.contact[0].toFixed(3)}, ${b.contact[1].toFixed(3)}) m</td></tr>
      <tr><th>界内判定</th><td>${b.inCourt ? '<span class="badge in">界内</span>' : '<span class="badge out">出界</span>'} 置信度 ${(b.confidence * 100).toFixed(0)}%</td></tr>
      <tr><th>界线裕度</th><td class="mono">${(b.lineMargin * 1000).toFixed(1)} mm (负=出界, 已含球半径)</td></tr>
      <tr><th>反弹时刻</th><td class="mono">${b.t.toFixed(3)} s</td></tr>
      <tr><th>水平协方差</th><td class="mono">${[b.cov[0], b.cov[1], b.cov[4]].map((v) => v.toExponential(2)).join(', ')}</td></tr>
    </table>` : '<p class="muted">该段未检测到可靠反弹。</p>'}`;
}

export function disposeReplay(): void {
  handle?.dispose();
  handle = null;
}
