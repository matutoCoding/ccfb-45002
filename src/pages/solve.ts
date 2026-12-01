import type { CameraTrack, Obs2D, SolveResult } from '../types';
import { storage } from '../db';
import { store, toast, uid } from '../app-state';
import { navigate } from '../router';
import { runSolveWorker } from '../worker-client';
import { readFile } from '../app-state';

export async function renderSolve(): Promise<string> {
  const s = store.get();
  const record = s.records.find((r) => r.id === s.activeRecordId) ?? s.records[0];
  if (!record) {
    return '<div class="empty">请先在"训练记录"页创建或选择一条记录。</div>';
  }
  store.set({ activeRecordId: record.id });
  const session = await storage.getSession(record.sessionId!);
  const obsSummary = session?.tracks.map((t) =>
    `<span class="badge info">${t.cameraId}: ${t.observations.length} 点</span>`).join(' ') ?? '';

  return `
    <h2 class="page-title">轨迹解算</h2>
    <p class="page-sub">Web Worker 内运行: 时钟同步 → 丢帧补齐 → 多视角三角化 → 事件检测 → 物理拟合(阻力+旋转) → 反弹不确定性。</p>
    <div class="card">
      <h3>${record.name}</h3>
      <div class="metric-inline" style="margin-bottom:14px">
        <span>帧率 <b>${session?.fps ?? '—'} FPS</b></span>
        <span>轨道 <b>${session?.tracks.length ?? 0} 路</b></span>
        <span>状态 <b>${record.status === 'solved' ? '已解算(可重新运行)' : '待解算'}</b></span>
      </div>
      <div class="pill-row" style="margin-bottom:14px">${obsSummary}</div>
      <div class="pill-row">
        <button id="run-solve">开始解算</button>
        <button class="secondary" id="import-tracks">替换/导入 2D 观测(JSON)</button>
      </div>
    </div>
    <div class="card" id="progress-card" style="display:none">
      <h3 id="progress-phase">初始化…</h3>
      <div class="progress-track"><div class="progress-fill" id="progress-fill" style="width:0%"></div></div>
      <p class="muted" id="progress-pct" style="margin-top:8px">0%</p>
    </div>
    <div class="card" id="metrics-card" style="display:none"></div>`;
}

export async function bindSolve(): Promise<void> {
  document.getElementById('run-solve')?.addEventListener('click', runSolve);
  document.getElementById('import-tracks')?.addEventListener('click', importTracks);
}

async function runSolve(): Promise<void> {
  const s = store.get();
  const record = s.records.find((r) => r.id === s.activeRecordId);
  if (!record?.sessionId) return;
  const [session, calibration, court, players, settings] = await Promise.all([
    storage.getSession(record.sessionId),
    storage.listCalibrations(),
    storage.listCourts(),
    storage.listPlayers(),
    storage.getSettings(),
  ]);
  if (!session || calibration.length < 2 || !court.length) {
    toast('数据不完整: 需要会话、至少 2 路标定和球场定义', 'error');
    return;
  }

  const progressCard = document.getElementById('progress-card')!;
  const fill = document.getElementById('progress-fill')! as HTMLElement;
  const phase = document.getElementById('progress-phase')!;
  const pct = document.getElementById('progress-pct')!;
  progressCard.style.display = 'block';
  document.getElementById('metrics-card')!.style.display = 'none';
  const runBtn = document.getElementById('run-solve') as HTMLButtonElement;
  runBtn.disabled = true;

  try {
    const handle = runSolveWorker(
      {
        recordId: record.id,
        session,
        calibration,
        court: court.find((c) => c.id === record.courtId) ?? court[0],
        players,
        settings,
      },
      (p) => {
        fill.style.width = `${p.percent}%`;
        phase.textContent = p.phase;
        pct.textContent = `${p.percent.toFixed(0)}%`;
      },
    );
    const result: SolveResult = await handle.done;
    result.id = uid('result');
    result.recordId = record.id;
    await storage.saveResult(result);
    await storage.saveRecord({ ...record, status: 'solved', resultId: result.id, solvedAt: Date.now() });
    store.set({ activeResult: result, activeSession: session });
    renderMetrics(result);
    toast(`解算完成: ${result.metrics.shotCount} 段飞行, ${result.metrics.bounceCount} 个反弹点`);
    setTimeout(() => navigate('replay'), 900);
  } catch (err) {
    toast(err instanceof Error ? err.message : '解算失败', 'error');
  } finally {
    runBtn.disabled = false;
  }
}

function renderMetrics(r: SolveResult): void {
  const m = r.metrics;
  const host = document.getElementById('metrics-card')!;
  host.style.display = 'block';
  host.innerHTML = `<h3>解算指标</h3>
    <div class="grid grid-4">
      <div class="stat"><div class="value">${m.shotCount}</div><div class="label">飞行段</div></div>
      <div class="stat"><div class="value">${m.bounceCount}</div><div class="label">反弹点</div></div>
      <div class="stat"><div class="value green">${m.rpePx.toFixed(2)}px</div><div class="label">重投影 RMS</div></div>
      <div class="stat"><div class="value">${m.meanCi95Mm.toFixed(1)}mm</div><div class="label">95% CI 平均半径</div></div>
      <div class="stat"><div class="value">${m.maxCi95Mm.toFixed(1)}mm</div><div class="label">95% CI 最大半径</div></div>
      <div class="stat"><div class="value ${m.lowConfidenceCount ? 'amber' : 'green'}">${m.lowConfidenceCount}</div><div class="label">低置信反弹</div></div>
      <div class="stat"><div class="value">${(m.triangulatedRate * 100).toFixed(1)}%</div><div class="label">三角化覆盖率</div></div>
      <div class="stat"><div class="value">${(m.elapsedMs / 1000).toFixed(1)}s</div><div class="label">Worker 耗时</div></div>
    </div>`;
}

async function importTracks(): Promise<void> {
  const s = store.get();
  const record = s.records.find((r) => r.id === s.activeRecordId);
  if (!record?.sessionId) return;
  try {
    const file = await readFile('.json');
    const data = JSON.parse(file.text) as CameraTrack[] | { tracks: CameraTrack[] };
    const tracks: CameraTrack[] = Array.isArray(data) ? data : data.tracks;
    if (!Array.isArray(tracks) || !tracks.every((t) => Array.isArray(t.observations))) {
      throw new Error('需要 [{cameraId, observations:[{t,u,v,conf}]}] 结构');
    }
    const session = await storage.getSession(record.sessionId);
    const validated: CameraTrack[] = tracks.map((t) => ({
      cameraId: String(t.cameraId),
      observations: t.observations.map((o: Obs2D) => ({
        t: Number(o.t), u: Number(o.u), v: Number(o.v),
        conf: Number(o.conf ?? 0.9), interpolated: o.interpolated,
      })).sort((a, b) => a.t - b.t),
    }));
    await storage.saveSession({ ...session, tracks: validated });
    toast(`已导入 ${validated.length} 路共 ${validated.reduce((n, t) => n + t.observations.length, 0)} 个观测`);
    location.reload();
  } catch (err) {
    toast(err instanceof Error ? err.message : '导入失败', 'error');
  }
}
