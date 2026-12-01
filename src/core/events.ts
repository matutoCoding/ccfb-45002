import type { FusedPoint, SolverSettings, Vec3 } from '../types';
import { v3 } from './math3d';

/** Savitzky-Golay 风格的滑动加权平滑(位置), 边缘截断窗口 */
export function smoothPoints(points: FusedPoint[], halfWindow = 3): FusedPoint[] {
  if (points.length < halfWindow * 2 + 1) return points;
  // 三角权重
  const weights: number[] = [];
  let wsum = 0;
  for (let k = -halfWindow; k <= halfWindow; k++) {
    const w = halfWindow + 1 - Math.abs(k);
    weights.push(w);
    wsum += w;
  }
  return points.map((p, i) => {
    const acc: Vec3 = [0, 0, 0];
    for (let k = -halfWindow; k <= halfWindow; k++) {
      const j = Math.min(points.length - 1, Math.max(0, i + k));
      const w = weights[k + halfWindow];
      acc[0] += points[j].pos[0] * w;
      acc[1] += points[j].pos[1] * w;
      acc[2] += points[j].pos[2] * w;
    }
    return { ...p, pos: [acc[0] / wsum, acc[1] / wsum, acc[2] / wsum] };
  });
}

export interface DetectedEvent {
  index: number;
  t: number;
  kind: 'bounce' | 'hit';
  /** 速度变化幅度 m/s */
  deltaV: number;
}

/**
 * 事件检测(对噪声稳健的物理特征):
 * - 反弹: 近地处垂直速度由负转正, 且垂直翻转量显著
 * - 击球: 水平速度矢量突变(球员主动加力), 用平滑速度的帧间差检测
 * 两类事件都做非极大值抑制, 最小间隔 120ms。
 */
export function detectEvents(points: FusedPoint[], settings: SolverSettings): DetectedEvent[] {
  const n = points.length;
  if (n < 8) return [];
  const dt = points[1].t - points[0].t;
  const vel: Vec3[] = new Array(n);
  vel[0] = v3.scale(v3.sub(points[1].pos, points[0].pos), 1 / dt);
  vel[n - 1] = v3.scale(v3.sub(points[n - 1].pos, points[n - 2].pos), 1 / dt);
  for (let i = 1; i < n - 1; i++) {
    vel[i] = v3.scale(v3.sub(points[i + 1].pos, points[i - 1].pos), 1 / (2 * dt));
  }
  // 速度平滑(窗 7, 抑制三角化抖动)
  const sm: Vec3[] = vel.map((_, i) => {
    const lo = Math.max(0, i - 3);
    const hi = Math.min(n, i + 4);
    const acc: Vec3 = [0, 0, 0];
    for (let j = lo; j < hi; j++) {
      acc[0] += vel[j][0]; acc[1] += vel[j][1]; acc[2] += vel[j][2];
    }
    const k = hi - lo;
    return [acc[0] / k, acc[1] / k, acc[2] / k];
  });

  const candidates: DetectedEvent[] = [];
  for (let i = 4; i < n - 4; i++) {
    const before = sm[i - 2];
    const after = sm[i + 2];

    // 反弹: 近地 + 垂直速度反向 + 垂直变化量 ≥ 3 m/s
    const flipVz = after[2] - before[2];
    const nearGround = points[i].pos[2] < settings.bounceMaxHeight;
    if (nearGround && before[2] < -1.2 && after[2] > before[2] && flipVz >= 3) {
      candidates.push({ index: i, t: points[i].t, kind: 'bounce', deltaV: flipVz });
      continue;
    }

    // 击球: 相持中球必然沿场地长度方向(Y)在球员间往返,
    // 击球瞬间 Y 向速度反向。用跨度 6 帧(~50ms)的平滑速度,
    // 要求两侧速度均显著(>5 m/s), 避免零速附近的噪声误判。
    const vyBefore = sm[Math.max(0, i - 3)][1];
    const vyAfter = sm[Math.min(n - 1, i + 3)][1];
    const yReversal =
      vyBefore * vyAfter < 0 &&
      Math.abs(vyBefore) > 5 &&
      Math.abs(vyAfter) > 5 &&
      points[i].pos[2] < 2.8;
    if (yReversal) {
      candidates.push({
        index: i,
        t: points[i].t,
        kind: 'hit',
        deltaV: Math.abs(vyAfter - vyBefore),
      });
      continue;
    }

    // 备用判据: 水平速度显著加速(球拍主动加力)
    const vbh = Math.hypot(before[0], before[1]);
    const vah = Math.hypot(after[0], after[1]);
    const accelerated = vah > vbh * 1.3 && vah > 8;
    if (points[i].pos[2] < 2.6 && accelerated) {
      candidates.push({
        index: i,
        t: points[i].t,
        kind: 'hit',
        deltaV: Math.hypot(after[0] - before[0], after[1] - before[1]),
      });
    }
  }

  // 非极大值抑制; 击球与反弹在 150ms 内重合时优先反弹
  const minGap = Math.round(0.12 / dt);
  const bounceTimes = candidates.filter((c) => c.kind === 'bounce').map((c) => c.t);
  const filtered = candidates.filter(
    (c) => c.kind === 'bounce' ||
      !bounceTimes.some((bt) => Math.abs(bt - c.t) < 0.15),
  );
  const events: DetectedEvent[] = [];
  for (const ev of filtered) {
    const last = events[events.length - 1];
    if (last && ev.index - last.index < minGap) {
      if (ev.deltaV > last.deltaV) events[events.length - 1] = ev;
      continue;
    }
    events.push(ev);
  }
  return events;
}
