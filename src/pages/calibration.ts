import type { CameraCalib } from '../types';
import { refineExtrinsics, type CalibCorrespondence } from '../core/calibration';
import { courtReferencePoints, STANDARD_COURT } from '../core/court';
import { projectPoint } from '../core/camera';
import { Rng } from '../core/math3d';
import { storage } from '../db';
import { readFile, toast } from '../app-state';

export async function renderCalibration(): Promise<string> {
  const calibrations = await storage.listCalibrations();
  const cards = calibrations.length
    ? calibrations.map(camCard).join('')
    : '<div class="empty">暂无标定数据。可从训练记录生成数据, 或导入标定 JSON。</div>';

  return `
    <h2 class="page-title">相机标定</h2>
    <p class="page-sub">导入四路相机标定文件后, 在球场线交点上选点校正外参; 罗德里格斯 6DOF 非线性优化, 实时显示重投影误差。</p>
    <div class="card">
      <div class="pill-row">
        <button id="cal-import">导入标定 JSON</button>
        <button class="secondary" id="cal-demo">模拟校正演示(亚像素选点)</button>
      </div>
    </div>
    <div id="cal-cards" class="grid grid-2">${cards}</div>`;
}

function camCard(cam: CameraCalib): string {
  const K = cam.intrinsics;
  return `<div class="card" data-cam="${cam.id}">
    <h3>${cam.name} <span class="muted mono" style="font-size:11px">(${cam.id})</span></h3>
    <div class="metric-inline muted" style="margin-bottom:12px">
      <span>分辨率 <b>${K.width}×${K.height}</b></span>
      <span>fx/fy <b>${K.fx.toFixed(0)}/${K.fy.toFixed(0)}</b></span>
      <span>重投影 RMS <b>${cam.rpe ? cam.rpe.toFixed(2) + 'px' : '—'}</b></span>
      <span>校正点数 <b>${cam.pointCount ?? '—'}</b></span>
    </div>
    <div class="field">
      <label>外参校正: 选择球场参考点(至少 4 个, 推荐 8-12 个)</label>
      <div class="calib-points" data-cam="${cam.id}"></div>
    </div>
    <button class="sm" data-act="refine" data-cam="${cam.id}">优化外参</button>
    <button class="sm secondary" data-act="reset" data-cam="${cam.id}">清除选点</button>
  </div>`;
}

export async function bindCalibration(): Promise<void> {
  await renderPointPickers();

  document.getElementById('cal-import')?.addEventListener('click', async () => {
    try {
      const file = await readFile('.json');
      const data = JSON.parse(file.text) as CameraCalib[] | { cameras: CameraCalib[] };
      const cams = Array.isArray(data) ? data : data.cameras;
      if (!Array.isArray(cams)) throw new Error('标定文件结构无效');
      await storage.saveCalibrations(cams);
      toast(`已导入 ${cams.length} 路相机标定`);
      location.reload();
    } catch (err) {
      toast(err instanceof Error ? err.message : '导入失败', 'error');
    }
  });

  document.getElementById('cal-demo')?.addEventListener('click', demoRefine);

  document.getElementById('cal-cards')?.addEventListener('click', async (e) => {
    const btn = (e.target as HTMLElement).closest('button');
    if (!btn) return;
    const camId = btn.dataset.cam!;
    const cams = await storage.listCalibrations();
    const cam = cams.find((c) => c.id === camId);
    if (!cam) return;
    if (btn.dataset.act === 'reset') {
      selections.delete(camId);
      await renderPointPickers();
      return;
    }
    const corr = selections.get(camId) ?? [];
    if (corr.length < 4) {
      toast('至少选择 4 个参考点', 'error');
      return;
    }
    const result = refineExtrinsics(cam, corr);
    await storage.saveCalibration(result.calib);
    toast(`${cam.name} 外参已优化, RPE=${result.rpe.toFixed(2)}px`);
    location.reload();
  });
}

// 每路相机选中的对应关系(内存态)
const selections = new Map<string, CalibCorrespondence[]>();

async function renderPointPickers(): Promise<void> {
  const refs = courtReferencePoints(STANDARD_COURT);
  const cams = await storage.listCalibrations();
  for (const host of document.querySelectorAll<HTMLElement>('.calib-points')) {
    const camId = host.dataset.cam!;
    const cam = cams.find((c) => c.id === camId);
    if (!cam) continue;
    host.innerHTML = refs.map((r, i) => {
      const pr = projectPoint(r.pos, cam);
      const inFrame = pr.u >= 0 && pr.u < cam.intrinsics.width && pr.v >= 0 && pr.v < cam.intrinsics.height;
      return `<label style="display:flex;align-items:center;gap:7px;margin:3px 0;color:var(--text);font-size:12px">
        <input type="checkbox" data-idx="${i}" style="width:auto" ${inFrame ? '' : 'disabled'}>
        ${r.name} <span class="muted mono">(${pr.u.toFixed(0)}, ${pr.v.toFixed(0)})</span>
        ${inFrame ? '' : '<span class="badge warn">画面外</span>'}
      </label>`;
    }).join('');
    host.querySelectorAll<HTMLInputElement>('input[type=checkbox]').forEach((cb) => {
      cb.addEventListener('change', () => {
        const idx = Number(cb.dataset.idx);
        const r = refs[idx];
        const pr = projectPoint(r.pos, cam);
        const list = selections.get(camId) ?? [];
        if (cb.checked) {
          list.push({ world: r.pos, u: pr.u, v: pr.v });
        } else {
          const j = list.findIndex((c) => c.world[0] === r.pos[0] && c.world[1] === r.pos[1]);
          if (j >= 0) list.splice(j, 1);
        }
        selections.set(camId, list);
      });
    });
  }
}

/** 模拟真实校正流程: 在投影点上加 0.4px 亚像素噪声后优化 */
async function demoRefine(): Promise<void> {
  const cams = await storage.listCalibrations();
  const refs = courtReferencePoints(STANDARD_COURT);
  const rng = new Rng(424242);
  const updated = cams.map((cam) => {
    const corr: CalibCorrespondence[] = refs.map((r) => {
      const pr = projectPoint(r.pos, cam);
      return { world: r.pos, u: pr.u + rng.gaussian(0.4), v: pr.v + rng.gaussian(0.4) };
    });
    return refineExtrinsics(cam, corr).calib;
  });
  await storage.saveCalibrations(updated);
  toast(`已对 ${updated.length} 路相机完成模拟校正`);
  location.reload();
}
