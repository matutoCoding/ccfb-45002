import type { CameraCalib, FusedPoint, Mat3, Obs2D } from '../types';
import { intersectRays, pixelRay, projectPoint, type Ray } from './camera';
import { v3 } from './math3d';
import type { PreparedTrack } from './tracking';
/**
 * 单相机在时刻 t 的插值射线。
 * 关键: 不插值像素坐标(图像轨迹弯曲时线性插值有系统偏差),
 * 而是把相邻帧各自反投影成射线, 对方向做球面插值(slerp)。
 * 射线在 3D 空间随球的运动平滑转动, slerp 保持单位长度且几何意义明确。
 */
function rayAtTime(
  obs: Obs2D[],
  t: number,
  maxDt: number,
  calib: CameraCalib,
): { ray: Ray; conf: number; interpolated: boolean } | null {
  if (!obs.length) return null;
  if (t < obs[0].t - maxDt || t > obs[obs.length - 1].t + maxDt) return null;
  let lo = 0;
  let hi = obs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (obs[mid].t < t) lo = mid + 1;
    else hi = mid;
  }
  if (hi === 0) {
    return { ray: pixelRay(obs[0].u, obs[0].v, calib), conf: obs[0].conf, interpolated: false };
  }
  if (hi >= obs.length) {
    const last = obs[obs.length - 1];
    return { ray: pixelRay(last.u, last.v, calib), conf: last.conf, interpolated: false };
  }
  const a = obs[hi - 1];
  const b = obs[hi];
  const span = b.t - a.t;
  if (span > maxDt * 2) return null;
  const f = span > 1e-12 ? (t - a.t) / span : 0;
  if (f === 0 || f === 1) {
    const o = f === 0 ? a : b;
    return { ray: pixelRay(o.u, o.v, calib), conf: o.conf, interpolated: false };
  }
  const rA = pixelRay(a.u, a.v, calib);
  const rB = pixelRay(b.u, b.v, calib);
  const dot = Math.min(1, Math.max(-1, v3.dot(rA.dir, rB.dir)));
  const theta = Math.acos(dot);
  let dir: [number, number, number];
  if (theta < 1e-6) {
    dir = v3.normalize(v3.lerp(rA.dir, rB.dir, f));
  } else {
    const s0 = Math.sin((1 - f) * theta) / Math.sin(theta);
    const s1 = Math.sin(f * theta) / Math.sin(theta);
    dir = v3.normalize([
      s0 * rA.dir[0] + s1 * rB.dir[0],
      s0 * rA.dir[1] + s1 * rB.dir[1],
      s0 * rA.dir[2] + s1 * rB.dir[2],
    ]);
  }
  return {
    ray: { origin: rA.origin, dir },
    conf: Math.min(a.conf, b.conf),
    interpolated: true,
  };
}

/**
 * 两路配对的时钟代价: 在基准路稀疏时间样本上,
 * 用给定相对偏移取另一路观测, 两射线交会残差(m)的均值。
 * 只做两射线交会, 与其它路解耦, 单次数百次点积, 成本极低。
 */
function pairClockCost(
  baseTr: PreparedTrack,
  otherTr: PreparedTrack,
  c0: CameraCalib,
  c1: CameraCalib,
  delta: number,
  sampleTimes: number[],
  maxDt: number,
): number {
  let sum = 0;
  let n = 0;
  for (const t of sampleTimes) {
    const r0 = rayAtTime(baseTr.observations, t, maxDt, c0);
    const r1 = rayAtTime(otherTr.observations, t + delta, maxDt, c1);
    if (!r0 || !r1) continue;
    const hit = intersectRays([
      { ray: r0.ray, weight: 1 },
      { ray: r1.ray, weight: 1 },
    ]);
    if (!hit || !Number.isFinite(hit.point[0])) continue;
    sum += hit.rayResidual;
    n += 1;
  }
  return n >= 30 ? sum / n : 1e9;
}

function minPairAngle(rays: Ray[]): number {
  let min = Math.PI;
  for (let i = 0; i < rays.length; i++) {
    for (let j = i + 1; j < rays.length; j++) {
      min = Math.min(min, Math.acos(Math.min(1, Math.abs(v3.dot(rays[i].dir, rays[j].dir)))));
    }
  }
  return (min * 180) / Math.PI;
}

export interface FusionOutput {
  points: FusedPoint[];
  avgCamCount: number;
  triangulatedRate: number;
  rpePx: number;
  rejectedFrames: number;
  /** 估计出的各路时钟偏移(秒) */
  clockOffsets: Record<string, number>;
}

/** 把世界系射线方向投影像素化(用于 RPE 统计) */
function rayToPixel(ray: Ray, calib: CameraCalib): { u: number; v: number } {
  const c = calib.extrinsics;
  const dc = m3mul(c.R, ray.dir);
  const xn = dc[0] / dc[2];
  const yn = dc[1] / dc[2];
  const [xd, yd] = distortLocal(xn, yn, calib);
  return {
    u: calib.intrinsics.fx * xd + calib.intrinsics.cx,
    v: calib.intrinsics.fy * yd + calib.intrinsics.cy,
  };
}

function m3mul(R: number[], v: [number, number, number]): [number, number, number] {
  return [
    R[0] * v[0] + R[1] * v[1] + R[2] * v[2],
    R[3] * v[0] + R[4] * v[1] + R[5] * v[2],
    R[6] * v[0] + R[7] * v[1] + R[8] * v[2],
  ];
}
function distortLocal(xn: number, yn: number, calib: CameraCalib): [number, number] {
  const K = calib.intrinsics;
  const r2 = xn * xn + yn * yn;
  const radial = 1 + K.k1 * r2 + K.k2 * r2 * r2;
  return [
    xn * radial + 2 * K.p1 * xn * yn + K.p2 * (r2 + 2 * xn * xn),
    yn * radial + K.p1 * (r2 + 2 * yn * yn) + 2 * K.p2 * xn * yn,
  ];
}

/** 评估一组时钟偏移下的平均射线交会残差(m), 供时钟搜索使用 */
function evalOffsets(
  prepared: PreparedTrack[],
  calibMap: Map<string, CameraCalib>,
  grid: number[],
  offsets: Record<string, number>,
  maxDt: number,
  fps: number,
): { meanResid: number; rpe: number; points: FusedPoint[] } {
  let residSum = 0;
  let residN = 0;
  let rpeSum = 0;
  let rpeN = 0;
  const points: FusedPoint[] = [];
  let prevCams = '';

  for (const t of grid) {
    const rays: { ray: Ray; weight: number; calib: CameraCalib; interpolated: boolean }[] = [];
    for (const tr of prepared) {
      const calib = calibMap.get(tr.cameraId);
      if (!calib) continue;
      // 观测时间戳 = 真实时刻 + 偏移_i, 故真实时刻 t 对应时间戳 t + 偏移_i
      const got = rayAtTime(tr.observations, t + (offsets[tr.cameraId] ?? 0), maxDt, calib);
      if (!got) continue;
      rays.push({ ray: got.ray, weight: got.conf, calib, interpolated: got.interpolated });
    }
    if (rays.length < 2 || minPairAngle(rays.map((r) => r.ray)) < 4) continue;
    const hit = intersectRays(rays.map((r) => ({ ray: r.ray, weight: r.weight })));
    if (!hit || !Number.isFinite(hit.point[0])) continue;
    const camId = rays.map((r) => r.calib.id).sort().join(',');
    // 相机组合切换的首帧收紧: 等效速度超过 60 m/s 视为坏点
    if (points.length) {
      const prev = points[points.length - 1];
      const gapT = t - prev.t;
      const gapD = Math.hypot(
        hit.point[0] - prev.pos[0],
        hit.point[1] - prev.pos[1],
        hit.point[2] - prev.pos[2],
      );
      const limit = camId !== prevCams ? 60 : 110;
      if (gapT <= (3 / fps) && gapD > limit * gapT) continue;
    }
    prevCams = camId;
    residSum += hit.rayResidual;
    residN += 1;
    for (const r of rays) {
      const pr = projectPoint(hit.point, r.calib);
      const rp = rayToPixel(r.ray, r.calib);
      rpeSum += (pr.u - rp.u) ** 2 + (pr.v - rp.v) ** 2;
      rpeN += 1;
    }
    points.push({
      t,
      pos: hit.point,
      cov: hit.cov as Mat3,
      camCount: hit.camCount,
      interpolated: rays.some((r) => r.interpolated),
    });
  }
  return {
    meanResid: residN ? residSum / residN : 1e9,
    rpe: rpeN ? Math.sqrt(rpeSum / rpeN) : 1e9,
    points,
  };
}

/**
 * 多视角时序融合:
 * 1) 每路相对基准路做两两时钟偏移搜索(射线交会残差, 独立快速)
 * 2) 用估计偏移在统一时刻线性插值各路观测, 多射线加权交会
 * 3) 几何门控 + 时间连续性门控
 */
export function fuseTracks(
  prepared: PreparedTrack[],
  calibs: CameraCalib[],
  grid: number[],
  fps: number,
  minCameras: number,
): FusionOutput {
  void minCameras;
  const calibMap = new Map(calibs.map((c) => [c.id, c]));
  const maxDt = 0.75 / fps;
  const searchStep = Math.max(1, Math.floor(grid.length / 180));
  const sampleTimes = grid.filter((_, i) => i % searchStep === 0);
  const baseTr = prepared[0];
  const c0 = calibMap.get(baseTr.cameraId)!;
  const offsets: Record<string, number> = { [baseTr.cameraId]: 0 };

  for (let ci = 1; ci < prepared.length; ci++) {
    const tr = prepared[ci];
    const c1 = calibMap.get(tr.cameraId)!;
    const costAt0 = pairClockCost(baseTr, tr, c0, c1, 0, sampleTimes, maxDt);
    let bestD = 0;
    let bestScore = costAt0;
    const probe = (step: number, center: number, halfWidth: number) => {
      for (let d = center - halfWidth; d <= center + halfWidth + 1e-12; d += step) {
        const dd = Math.min(0.02, Math.max(-0.02, d));
        const score = pairClockCost(baseTr, tr, c0, c1, dd, sampleTimes, maxDt);
        if (score < bestScore) {
          bestScore = score;
          bestD = dd;
        }
      }
    };
    probe(0.001, 0, 0.02);
    probe(0.00025, bestD, 0.0012);
    // 代价改善不足 2% 说明偏移不可辨识(数据本身已同步), 归零避免引入伪偏移
    const improvement = (costAt0 - bestScore) / Math.max(costAt0, 1e-12);
    offsets[tr.cameraId] = improvement > 0.02 ? bestD : 0;
  }

  // 全分辨率正式融合
  const rough = evalOffsets(prepared, calibMap, grid, offsets, maxDt, fps);
  const dt = 1 / fps;
  const maxSpeed = 80;
  const points: FusedPoint[] = [];
  let camSum = 0;
  let rejectedFrames = grid.length - rough.points.length;

  for (const fp of rough.points) {
    const prev = points[points.length - 1];
    if (prev) {
      const gapT = fp.t - prev.t;
      const gapD = v3.norm(v3.sub(fp.pos, prev.pos));
      if (gapT <= dt * 3 && gapD > maxSpeed * gapT * 1.5) {
        rejectedFrames += 1;
        continue;
      }
    }
    points.push(fp);
    camSum += fp.camCount;
  }

  return {
    points,
    avgCamCount: points.length ? camSum / points.length : 0,
    triangulatedRate: grid.length ? points.length / grid.length : 0,
    rpePx: rough.rpe,
    rejectedFrames,
    clockOffsets: offsets,
  };
}
