import type { CameraTrack, Obs2D } from '../types';

export interface PreparedTrack {
  cameraId: string;
  observations: Obs2D[];
  filledCount: number;
  rejectedCount: number;
}

/**
 * 单轨粗野点剔除: 仅拦截检测器产生的粗大跳变(>60px)。
 * 注意反弹/击球处图像轨迹本就弯曲, 线性回归残差会自然变大,
 * 阈值不能过紧, 否则会把真实事件点误删并触发错误补帧。
 */
function rejectOutliers(obs: Obs2D[]): { kept: Obs2D[]; rejected: number } {
  if (obs.length < 5) return { kept: obs, rejected: 0 };
  const kept: Obs2D[] = [];
  let rejected = 0;
  for (let i = 0; i < obs.length; i++) {
    const prev = obs[Math.max(0, i - 1)];
    const next = obs[Math.min(obs.length - 1, i + 1)];
    const jumpIn = Math.hypot(obs[i].u - prev.u, obs[i].v - prev.v);
    const jumpOut = Math.hypot(next.u - obs[i].u, next.v - obs[i].v);
    const normalStep = Math.hypot(next.u - prev.u, next.v - prev.v);
    // 孤立的双向大跳变(远大于正常帧间位移)才是检测野点
    if (jumpIn > 60 && jumpOut > 60 && jumpIn > normalStep * 4) {
      rejected += 1;
      continue;
    }
    kept.push(obs[i]);
  }
  return { kept, rejected };
}

/** 线性补齐短丢帧, 返回补齐后的等周期观测(含 interpolated 标记) */
export function prepareTrack(track: CameraTrack, fps: number, maxFillGap: number): PreparedTrack {
  const { kept, rejected } = rejectOutliers(track.observations.slice().sort((a, b) => a.t - b.t));
  if (kept.length < 4) {
    return { cameraId: track.cameraId, observations: kept, filledCount: 0, rejectedCount: rejected };
  }
  const period = 1 / fps;
  const out: Obs2D[] = [kept[0]];
  let filledCount = 0;
  for (let i = 1; i < kept.length; i++) {
    const prev = kept[i - 1];
    const cur = kept[i];
    const gap = cur.t - prev.t;
    const missing = Math.round(gap / period) - 1;
    if (missing > 0 && gap <= maxFillGap + period) {
      for (let k = 1; k <= missing; k++) {
        const f = k / (missing + 1);
        out.push({
          t: prev.t + (cur.t - prev.t) * f,
          u: prev.u + (cur.u - prev.u) * f,
          v: prev.v + (cur.v - prev.v) * f,
          conf: Math.min(prev.conf, cur.conf) * 0.7,
          interpolated: true,
        });
        filledCount += 1;
      }
    } else if (missing > 0) {
      // 缺口过长: 不补, 留空段交给融合层处理
    }
    out.push(cur);
  }
  return { cameraId: track.cameraId, observations: out, filledCount, rejectedCount: rejected };
}

export function prepareAllTracks(
  tracks: CameraTrack[],
  fps: number,
  maxFillGap: number,
): { prepared: PreparedTrack[]; totalFilled: number; totalRejected: number } {
  const prepared = tracks.map((t) => prepareTrack(t, fps, maxFillGap));
  return {
    prepared,
    totalFilled: prepared.reduce((s, t) => s + t.filledCount, 0),
    totalRejected: prepared.reduce((s, t) => s + t.rejectedCount, 0),
  };
}

/** 构建统一融合时间网格 */
export function fusionGrid(prepared: PreparedTrack[], fps: number): number[] {
  let tMin = Infinity;
  let tMax = -Infinity;
  for (const tr of prepared) {
    if (!tr.observations.length) continue;
    tMin = Math.min(tMin, tr.observations[0].t);
    tMax = Math.max(tMax, tr.observations[tr.observations.length - 1].t);
  }
  if (!isFinite(tMin)) return [];
  const period = 1 / fps;
  const grid: number[] = [];
  for (let t = tMin; t <= tMax + 1e-9; t += period) grid.push(t);
  return grid;
}
