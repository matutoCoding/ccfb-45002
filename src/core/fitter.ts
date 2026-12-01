import type {
  BounceEvent, CourtDef, FittedFlight, FusedPoint, SolverSettings, Vec3,
} from '../types';
import { levenbergMarquardt, v3 } from './math3d';
import { integrateFlight, propagate, propagateAtTimes, type FlightState } from './physics';
import { judgePoint } from './court';
import { detectEvents, smoothPoints, type DetectedEvent } from './events';

/**
 * 基于局部速度一致性的坏点清洗:
 * 瞬时速度超过邻域稳健尺度(中位数 + 6×MAD)且大于 80 m/s 的点剔除,
 * 主要针对相机覆盖切换产生的瞬移点。
 */
function cleanFusedPoints(points: FusedPoint[]): FusedPoint[] {
  if (points.length < 9) return points;
  const dt = points[1].t - points[0].t;
  const speeds = points.map((_p, i) => {
    const a = points[Math.max(0, i - 1)];
    const b = points[Math.min(points.length - 1, i + 1)];
    return v3.norm(v3.scale(v3.sub(b.pos, a.pos), 1 / ((b.t - a.t) || dt)));
  });
  const sorted = speeds.slice().sort((a, b) => a - b);
  const med = sorted[sorted.length >> 1];
  const mad = speeds.map((s) => Math.abs(s - med)).sort((a, b) => a - b)[speeds.length >> 1] || 1;
  const limit = Math.max(med + 6 * mad, 80);
  return points.filter((p, i) => {
    if (speeds[i] > limit) return false;
    if (i === 0) return true;
    const prev = points[i - 1];
    const gapT = p.t - prev.t;
    const gapD = v3.norm(v3.sub(p.pos, prev.pos));
    // 跨 >25ms 空档且跳变 >1.5m, 视为相机切换坏点
    if (gapT > 0.025 && gapD > 1.5) return false;
    return true;
  });
}
export interface FlightSegment {
  i0: number;
  i1: number;
  /** 窗口内的原始融合点(带协方差, 用于加权拟合) */
  points: FusedPoint[];
  /** 终止该段的事件 */
  endEvent?: DetectedEvent;
}

/**
 * 自由飞行分段:
 * - 平滑点仅用于事件检测, 拟合仍用原始融合点(保留正确的噪声权重)
 * - 在反弹/击球事件处切开, 事件帧从拟合窗口剔除
 */
export function segmentFlights(points: FusedPoint[], settings: SolverSettings): FlightSegment[] {
  if (points.length < 8) return [];
  const smoothed = smoothPoints(points, 3);
  const events = detectEvents(smoothed, settings);
  const byIndex = new Map(events.map((e) => [e.index, e]));
  const cleanSet = new Set(cleanFusedPoints(points));

  const segments: FlightSegment[] = [];
  let start = 0;
  for (let i = 0; i < points.length; i++) {
    const ev = byIndex.get(i);
    if (!ev) continue;
    const window = points.slice(start, i).filter((p) => cleanSet.has(p));
    if (window.length >= 6) {
      segments.push({ i0: start, i1: i, points: window, endEvent: ev });
    }
    start = i + 1;
  }
  const tail = points.slice(start).filter((p) => cleanSet.has(p));
  if (tail.length >= 6) {
    segments.push({ i0: start, i1: points.length, points: tail });
  }
  return segments;
}

/** 有限差分初速度(跨 5 帧降低噪声放大) */
function initialParams(seg: FlightSegment): number[] {
  const p = seg.points;
  const p0 = p[0].pos;
  const k = Math.min(5, p.length - 1);
  const dt = p[k].t - p[0].t;
  const v0 = v3.scale(v3.sub(p[k].pos, p[0].pos), 1 / dt);
  return [p0[0], p0[1], p0[2], v0[0], v0[1], v0[2], 0, 0, 0];
}

interface FitOpts {
  withSpin: boolean;
  weights: number[];
  maxIter: number;
  lambda0: number;
}

/** 长段均匀抽稀到最多 60 个点, 保持首尾 */
function subsample(seg: FlightSegment, maxN = 60): { index: number; w: number }[] {
  const n = seg.points.length;
  if (n <= maxN) return seg.points.map((_, i) => ({ index: i, w: 1 }));
  const pick = new Set<number>();
  for (let k = 0; k < maxN; k++) pick.add(Math.round((k * (n - 1)) / (maxN - 1)));
  pick.add(0);
  pick.add(n - 1);
  return [...pick].sort((a, b) => a - b).map((index) => ({ index, w: n / maxN }));
}

function runLm(seg: FlightSegment, settings: SolverSettings, x0: number[], opts: FitOpts) {
  const t0 = seg.points[0].t;
  const nParam = opts.withSpin ? 9 : 6;
  const sampleIdx = subsample(seg);
  const relTimes = sampleIdx.map((s) => seg.points[s.index].t - t0);
  const target = sampleIdx.map((s) => seg.points[s.index].pos);
  const subW = sampleIdx.map((s) => opts.weights[s.index * 3] * s.w);
  const weights: number[] = subW.flatMap((w) => [w, w, w]);

  const residuals = (x: number[]): number[] => {
    const st0: FlightState = {
      p: [x[0], x[1], x[2]],
      v: [x[3], x[4], x[5]],
      omega: opts.withSpin ? [x[6], x[7], x[8]] : [0, 0, 0],
    };
    const traj = propagateAtTimes(st0, relTimes, settings);
    const rs: number[] = [];
    for (let i = 0; i < traj.length; i++) {
      rs.push(
        traj[i].p[0] - target[i][0],
        traj[i].p[1] - target[i][1],
        traj[i].p[2] - target[i][2],
      );
    }
    return rs;
  };
  return levenbergMarquardt(residuals, x0.slice(0, nParam), {
    maxIter: opts.maxIter,
    lambda0: opts.lambda0,
    weights,
  });
}

/**
 * 两阶段稳健物理拟合:
 * 1) 6 参数 (p0,v0), ω=0 — 良态, 先收敛出主轨迹
 * 2) 以其为初值做 9 参数 (p0,v0,ω), 小阻尼起步
 * 残差按融合点协方差倒数加权(归一化到均值 1), 插值帧降权;
 * 2.5σ 外的点做稳健降权后重拟合一次。
 */
export function fitFlight(
  seg: FlightSegment,
  settings: SolverSettings,
  court: CourtDef,
): { fit: FittedFlight; samples: { t: number; pos: Vec3 }[]; rpe: number } {
  const t0 = seg.points[0].t;
  const rawWeights = seg.points.map((p) => {
    const tr = Math.max(p.cov[0] + p.cov[4] + p.cov[8], 1e-8);
    return (p.interpolated ? 0.5 : 1) * Math.min(1, p.camCount / 3) / tr;
  });
  const wMean = rawWeights.reduce((s, v) => s + v, 0) / rawWeights.length;
  let pointW = rawWeights.map((w) => w / wMean);
  const weightsOf = (): number[] => pointW.flatMap((w) => [w, w, w]);

  const x0 = initialParams(seg);
  let stage1 = runLm(seg, settings, x0, { withSpin: false, weights: weightsOf(), maxIter: 20, lambda0: 1e-2 });

  // 迭代修剪(两轮): 以中位绝对偏差估计稳健 σ, >3.5σ 的点权重直接置 0
  const allTimes = seg.points.map((fp) => fp.t - t0);
  for (let round = 0; round < 2; round++) {
    const st0v: FlightState = {
      p: [stage1.x[0], stage1.x[1], stage1.x[2]],
      v: [stage1.x[3], stage1.x[4], stage1.x[5]],
      omega: [0, 0, 0],
    };
    const devTraj = propagateAtTimes(st0v, allTimes, settings);
    const devs = seg.points.map((fp, i) => v3.norm(v3.sub(devTraj[i].p, fp.pos)));
    const sortedDev = devs.slice().sort((a, b) => a - b);
    const medDev = sortedDev[sortedDev.length >> 1] || 1e-4;
    const mad = devs.map((d) => Math.abs(d - medDev)).sort((a, b) => a - b)[devs.length >> 1] || 1e-4;
    const robustSigma = 1.4826 * mad;
    const keepFlags = devs.map((d) => d <= medDev + 3.5 * robustSigma);
    // 至少保留 60% 点, 防止过度修剪
    if (keepFlags.filter(Boolean).length < seg.points.length * 0.6) break;
    pointW = pointW.map((w, i) => (keepFlags[i] ? w : 0));
    stage1 = runLm(seg, settings, stage1.x, { withSpin: false, weights: weightsOf(), maxIter: 15, lambda0: 1e-3 });
  }

  // 阶段 2: 加入旋转
  const x9 = [...stage1.x, 0, 0, 0];
  const stage2 = runLm(seg, settings, x9, { withSpin: true, weights: weightsOf(), maxIter: 15, lambda0: 1e-4 });
  const useSecond = stage2.rms < stage1.rms * 1.05;
  const best = useSecond
    ? { x: stage2.x, rms: stage2.rms, cov: stage2.cov }
    : { x: stage1.x, rms: stage1.rms, cov: stage1.cov };

  const fit: FittedFlight = {
    t0,
    p0: [best.x[0], best.x[1], best.x[2]],
    v0: [best.x[3], best.x[4], best.x[5]],
    omega: useSecond ? [best.x[6], best.x[7], best.x[8]] : [0, 0, 0],
    rpe: best.rms,
    covParam: best.cov.length === 81 ? best.cov : padCov9(best.cov),
  };

  // 稠密采样(~20ms, 供回放)
  const st0: FlightState = { p: fit.p0, v: fit.v0, omega: fit.omega };
  const duration = seg.points[seg.points.length - 1].t - t0;
  const result = integrateFlight(st0, court.ballRadius, settings, Math.min(duration + 0.05, 5));
  const samples: { t: number; pos: Vec3 }[] = [];
  for (const st of result.states) {
    if (st.t > duration + 0.02) break;
    if (samples.length === 0 || st.t - (samples[samples.length - 1]?.t ?? -1) >= 0.018) {
      samples.push({ t: t0 + st.t, pos: st.p });
    }
  }
  return { fit, samples, rpe: best.rms };
}

function padCov9(cov6: number[]): number[] {
  // 6 参数协方差扩到 9×9, 旋转分量给保守大值
  const cov = new Array(81).fill(0);
  for (let i = 0; i < 6; i++) {
    for (let j = 0; j < 6; j++) cov[i * 9 + j] = cov6[i * 6 + j];
  }
  for (let i = 6; i < 9; i++) cov[i * 9 + i] = 1e4;
  return cov;
}

/** 求拟合轨迹的触地时刻与位置(二分细化) */
export function groundCrossing(
  fit: FittedFlight,
  settings: SolverSettings,
  ballRadius: number,
): { t: number; center: Vec3; v: Vec3 } | null {
  const st0 = FlightState0(fit);
  const flight = integrateFlight(st0, ballRadius, settings, 5);
  if (!flight.groundHit) return null;
  return { t: fit.t0 + flight.groundHit.t, center: flight.groundHit.p, v: flight.groundHit.v };
}

function FlightState0(fit: FittedFlight): FlightState {
  return { p: fit.p0, v: fit.v0, omega: fit.omega };
}

/**
 * 落地前局部精拟合: 只取反弹事件前 0.15s 内、z < 1.5m 的点做 6 参数拟合。
 * 短窗口有三重好处: 对前段坏点免疫、物理模型局部线性化误差小、
 * 且网球落地前 150ms 内通常仍有 15+ 个 120fps 观测, 参数充分可观测。
 * 用于全段拟合质量不佳时的兜底, 直接服务于落点精度。
 */
export function fitApproachWindow(
  seg: FlightSegment,
  settings: SolverSettings,
  court: CourtDef,
): { fit: FittedFlight; samples: { t: number; pos: Vec3 }[]; rpe: number } | null {
  const tEnd = seg.endEvent?.t ?? seg.points[seg.points.length - 1].t;
  const candidates = seg.points.filter(
    (p) => tEnd - p.t <= 0.15 && tEnd - p.t >= 0 && p.pos[2] < 1.5,
  );
  if (candidates.length < 8) return null;
  // 硬速度门控 + 跨空档检测: 等效速度 >75 m/s, 或时间间隔 >25ms 的大跳变, 均判坏点
  const windowPts: FusedPoint[] = [];
  for (let i = 0; i < candidates.length; i++) {
    if (i === 0) { windowPts.push(candidates[i]); continue; }
    const prev = windowPts[windowPts.length - 1];
    const dt = candidates[i].t - prev.t;
    const d = v3.norm(v3.sub(candidates[i].pos, prev.pos));
    const speed = dt > 0 ? d / dt : Infinity;
    const jumpOverGap = dt > 0.025 && d > 1.5;
    if (speed > 75 || jumpOverGap) continue;
    windowPts.push(candidates[i]);
  }
  if (windowPts.length < 8) return null;
  const local: FlightSegment = { ...seg, points: windowPts };
  const rawWeights = windowPts.map((p) => {
    const tr = Math.max(p.cov[0] + p.cov[4] + p.cov[8], 1e-8);
    return (p.interpolated ? 0.6 : 1) * Math.min(1, p.camCount / 3) / tr;
  });
  const wMean = rawWeights.reduce((s, v) => s + v, 0) / rawWeights.length;
  let pointW = rawWeights.map((w) => w / wMean);
  let lm = runLm(local, settings, initialParams(local), {
    withSpin: false,
    weights: pointW.flatMap((w) => [w, w, w]),
    maxIter: 20,
    lambda0: 1e-2,
  });
  // 一轮稳健修剪: 残差 > 中位 + 3.5·MAD 的点置零权重后重拟合
  {
    const st0v: FlightState = {
      p: [lm.x[0], lm.x[1], lm.x[2]],
      v: [lm.x[3], lm.x[4], lm.x[5]],
      omega: [0, 0, 0],
    };
    const times = windowPts.map((p) => p.t - windowPts[0].t);
    const traj = propagateAtTimes(st0v, times, settings);
    const devs = windowPts.map((p, i) => v3.norm(v3.sub(traj[i].p, p.pos)));
    const med = devs.slice().sort((a, b) => a - b)[devs.length >> 1] || 1e-4;
    const mad = devs.map((d) => Math.abs(d - med)).sort((a, b) => a - b)[devs.length >> 1] || 1e-4;
    const keep = devs.map((d) => d <= med + 3.5 * 1.4826 * mad);
    if (keep.filter(Boolean).length >= windowPts.length * 0.6) {
      pointW = pointW.map((w, i) => (keep[i] ? w : 0));
      lm = runLm(local, settings, lm.x, {
        withSpin: false,
        weights: pointW.flatMap((w) => [w, w, w]),
        maxIter: 15,
        lambda0: 1e-3,
      });
    }
  }
  const fit: FittedFlight = {
    t0: windowPts[0].t,
    p0: [lm.x[0], lm.x[1], lm.x[2]],
    v0: [lm.x[3], lm.x[4], lm.x[5]],
    omega: [0, 0, 0],
    rpe: lm.rms,
    covParam: padCov9(lm.cov),
  };
  const st0 = FlightState0(fit);
  const duration = windowPts[windowPts.length - 1].t - fit.t0;
  const result = integrateFlight(st0, court.ballRadius, settings, Math.min(duration + 0.2, 5));
  const samples: { t: number; pos: Vec3 }[] = [];
  for (const st of result.states) {
    if (st.t > duration + 0.1) break;
    samples.push({ t: fit.t0 + st.t, pos: st.p });
  }
  return { fit, samples, rpe: lm.rms };
}

/**
 * 反弹点不确定性(解析协方差传播):
 * 数值求 tg 时刻状态对 9 个拟合参数的偏导,
 * 经触地约束线性化得到水平接触点 2×2 协方差,
 * 95% 置信圆 = 最大特征根开方 × χ²(2)=5.991。
 */
export function estimateBounce(
  fit: FittedFlight,
  settings: SolverSettings,
  court: CourtDef,
): BounceEvent | null {
  const nominal = groundCrossing(fit, settings, court.ballRadius);
  if (!nominal) return null;

  const st0: FlightState = { p: fit.p0, v: fit.v0, omega: fit.omega };
  const tg = nominal.t - fit.t0;
  const base = propagate(st0, tg, settings);

  // 数值偏导 9×6
  const eps = 1e-5;
  const params = fit.p0.concat(fit.v0, fit.omega);
  const dState: number[][] = [];
  for (let j = 0; j < 9; j++) {
    const h = Math.max(eps, Math.abs(params[j]) * eps);
    const xp = params.map((v, i) => v + (i === j ? h : 0));
    const sj = propagate(
      { p: [xp[0], xp[1], xp[2]], v: [xp[3], xp[4], xp[5]], omega: [xp[6], xp[7], xp[8]] },
      tg, settings,
    );
    dState.push([
      (sj.p[0] - base.p[0]) / h, (sj.p[1] - base.p[1]) / h, (sj.p[2] - base.p[2]) / h,
      (sj.v[0] - base.v[0]) / h, (sj.v[1] - base.v[1]) / h, (sj.v[2] - base.v[2]) / h,
    ]);
  }
  const dp: number[][] = [[], [], []];
  const dv: number[][] = [[], [], []];
  for (let j = 0; j < 9; j++) {
    dp[0][j] = dState[j][0]; dp[1][j] = dState[j][1]; dp[2][j] = dState[j][2];
    dv[0][j] = dState[j][3]; dv[1][j] = dState[j][4]; dv[2][j] = dState[j][5];
  }

  // g(θ) ≈ p_xy - v_xy/v_z·(p_z - r)
  const contact: Vec3 = [nominal.center[0], nominal.center[1], 0];
  const gJac: number[][] = [[], []];
  const vz = base.v[2];
  const dz = base.p[2] - court.ballRadius;
  for (let j = 0; j < 9; j++) {
    gJac[0][j] = dp[0][j] - (dv[0][j] * dz + base.v[0] * dp[2][j]) / vz
      + (base.v[0] * dz * dv[2][j]) / (vz * vz);
    gJac[1][j] = dp[1][j] - (dv[1][j] * dz + base.v[1] * dp[2][j]) / vz
      + (base.v[1] * dz * dv[2][j]) / (vz * vz);
  }
  const covP: number[][] = [];
  for (let i = 0; i < 9; i++) covP.push(fit.covParam.slice(i * 9, (i + 1) * 9));
  const cov2m = gmm(gmm(gJac, covP), transpose(gJac));
  const cov2 = [cov2m[0][0], cov2m[0][1], cov2m[1][0], cov2m[1][1]];
  // 噪声地板: 3mm 标准差方差, 覆盖亚像素检测 + 标定残差的综合不确定性
  const floor = 9e-6;
  cov2[0] = cov2[0] * 1.2 + floor;
  cov2[1] *= 1.2;
  cov2[2] *= 1.2;
  cov2[3] = cov2[3] * 1.2 + floor;

  const tr = cov2[0] + cov2[3];
  const det = cov2[0] * cov2[3] - cov2[1] * cov2[2];
  const disc = Math.sqrt(Math.max(0, (tr * tr) / 4 - det));
  const ci95Radius = Math.sqrt(5.991 * (tr / 2 + disc));

  const judge = judgePoint(contact, court);
  const ciConf = Math.exp(-(ci95Radius * 1000) / 8);
  const marginFactor = Math.min(1, Math.abs(judge.lineMargin) / Math.max(ci95Radius, 1e-6));
  const confidence = Math.min(0.99, Math.max(0.2, 0.55 * ciConf + 0.45 * (0.5 + 0.5 * marginFactor)));

  return {
    t: nominal.t,
    center: nominal.center,
    contact,
    cov: [cov2[0], cov2[1], 0, cov2[2], cov2[3], 0, 0, 0, (court.ballRadius / 2) ** 2],
    ci95Radius,
    inCourt: judge.inCourt,
    lineMargin: judge.lineMargin,
    confidence,
    closeCall: Math.abs(judge.lineMargin) <= Math.max(0.05, ci95Radius * 1.5),
  };
}

function transpose(A: number[][]): number[][] {
  const out: number[][] = Array.from({ length: A[0].length }, () => new Array(A.length).fill(0));
  for (let i = 0; i < A.length; i++) {
    for (let j = 0; j < A[0].length; j++) out[j][i] = A[i][j];
  }
  return out;
}

function gmm(A: number[][], B: number[][]): number[][] {
  const C: number[][] = Array.from({ length: A.length }, () => new Array(B[0].length).fill(0));
  for (let i = 0; i < A.length; i++) {
    for (let j = 0; j < B[0].length; j++) {
      let s = 0;
      for (let k = 0; k < B.length; k++) s += A[i][k] * B[k][j];
      C[i][j] = s;
    }
  }
  return C;
}
