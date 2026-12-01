import type { CameraCalib, Mat3, Vec3 } from '../types';
import { levenbergMarquardt, m3, v3 } from './math3d';
import { projectPoint } from './camera';

export interface CalibCorrespondence {
  /** 球场已知世界点 */
  world: Vec3;
  /** 图像上点击的像素 */
  u: number;
  v: number;
}

export interface CalibRefineResult {
  calib: CameraCalib;
  rpe: number;
  iterations: number;
}

/**
 * 基于线点对应关系精修外参(内参保持不变)。
 * 参数化: 3 维旋转向量 + 3 维平移, 残差为重投影像素差。
 */
export function refineExtrinsics(
  calib: CameraCalib,
  corr: CalibCorrespondence[],
): CalibRefineResult {
  if (corr.length < 4) {
    return { calib, rpe: rpeOf(calib, corr), iterations: 0 };
  }
  const r0 = m3.toRodrigues(calib.extrinsics.R);
  const x0 = [...r0, ...calib.extrinsics.t];

  const residuals = (x: number[]): number[] => {
    const trial: CameraCalib = {
      ...calib,
      extrinsics: {
        R: m3.fromRodrigues([x[0], x[1], x[2]]),
        t: [x[3], x[4], x[5]],
      },
    };
    const rs: number[] = [];
    for (const c of corr) {
      const p = projectPoint(c.world, trial);
      rs.push(p.u - c.u, p.v - c.v);
    }
    return rs;
  };

  const lm = levenbergMarquardt(residuals, x0, { maxIter: 40, lambda0: 1e-2 });
  const result: CameraCalib = {
    ...calib,
    extrinsics: {
      R: m3.fromRodrigues([lm.x[0], lm.x[1], lm.x[2]]),
      t: [lm.x[3], lm.x[4], lm.x[5]],
    },
    rpe: lm.rms,
    pointCount: corr.length,
  };
  return { calib: result, rpe: lm.rms, iterations: lm.iterations };
}

function rpeOf(calib: CameraCalib, corr: CalibCorrespondence[]): number {
  let s = 0;
  for (const c of corr) {
    const p = projectPoint(c.world, calib);
    s += (p.u - c.u) ** 2 + (p.v - c.v) ** 2;
  }
  return Math.sqrt(s / Math.max(corr.length, 1));
}

/**
 * DLT 线性初值(无任何先验位姿时兜底):
 * 由 ≥6 组对应求 3x4 投影矩阵, 再 RQ 分解得 K,R,t。
 */
export function dltPose(
  intrinsics: CameraCalib['intrinsics'],
  corr: CalibCorrespondence[],
): { R: Mat3; t: Vec3 } | null {
  if (corr.length < 6) return null;
  const A: number[][] = [];
  for (const c of corr) {
    const [X, Y, Z] = c.world;
    A.push(
      [X, Y, Z, 1, 0, 0, 0, 0, -c.u * X, -c.u * Y, -c.u * Z, -c.u],
      [0, 0, 0, 0, X, Y, Z, 1, -c.v * X, -c.v * Y, -c.v * Z, -c.v],
    );
  }
  // 正规方程 (AᵀA) v = λv 的最小特征向量
  const M = new Array(12 * 12).fill(0);
  for (const row of A) {
    for (let i = 0; i < 12; i++) {
      for (let j = 0; j < 12; j++) M[i * 12 + j] += row[i] * row[j];
    }
  }
  const p = smallestEigenvector12(M);
  if (!p) return null;
  // 用已知内参反解 [R|t]: P = K[R|t] => K^-1 P = [R|t]·s
  const K = [
    [intrinsics.fx, 0, intrinsics.cx],
    [0, intrinsics.fy, intrinsics.cy],
    [0, 0, 1],
  ];
  const Kinv = inv3(K);
  if (!Kinv) return null;
  const P = [p.slice(0, 4), p.slice(4, 8), p.slice(8, 12)];
  const RT = Kinv.map((row) => row.map((_, j) => row[0] * P[0][j] + row[1] * P[1][j] + row[2] * P[2][j]));
  // 正交化前 3 列
  const r0 = v3.normalize([RT[0][0], RT[1][0], RT[2][0]]);
  const r1raw = [RT[0][1], RT[1][1], RT[2][1]] as Vec3;
  const r1 = v3.normalize(v3.sub(r1raw, v3.scale(r0, v3.dot(r1raw, r0))));
  const r2 = v3.cross(r0, r1);
  const scale = Math.hypot(RT[0][0], RT[1][0], RT[2][0]);
  const R: Mat3 = [
    r0[0], r1[0], r2[0],
    r0[1], r1[1], r2[1],
    r0[2], r1[2], r2[2],
  ];
  const t: Vec3 = [RT[0][3] * scale, RT[1][3] * scale, RT[2][3] * scale];
  // 保证相机在球前方(depth 为正): 检查场地中心点
  const c = v3.add(m3.mulV(R, [0, 0, 0]), t);
  if (c[2] <= 0) {
    for (let i = 0; i < 9; i++) R[i] = -R[i];
    t[0] = -t[0]; t[1] = -t[1]; t[2] = -t[2];
  }
  return { R, t };
}

function inv3(A: number[][]): number[][] | null {
  const flat = A.flat();
  const det =
    flat[0] * (flat[4] * flat[8] - flat[5] * flat[7]) -
    flat[1] * (flat[3] * flat[8] - flat[5] * flat[6]) +
    flat[2] * (flat[3] * flat[7] - flat[4] * flat[6]);
  if (Math.abs(det) < 1e-15) return null;
  const id = 1 / det;
  const inv = [
    (flat[4] * flat[8] - flat[5] * flat[7]) * id,
    (flat[2] * flat[7] - flat[1] * flat[8]) * id,
    (flat[1] * flat[5] - flat[2] * flat[4]) * id,
    (flat[5] * flat[6] - flat[3] * flat[8]) * id,
    (flat[0] * flat[8] - flat[2] * flat[6]) * id,
    (flat[2] * flat[3] - flat[0] * flat[5]) * id,
    (flat[3] * flat[7] - flat[4] * flat[6]) * id,
    (flat[1] * flat[6] - flat[0] * flat[7]) * id,
    (flat[0] * flat[4] - flat[1] * flat[3]) * id,
  ];
  return [inv.slice(0, 3), inv.slice(3, 6), inv.slice(6, 9)];
}

/** 12 维幂迭代求最小特征向量(带平移防奇异) */
function smallestEigenvector12(M: number[]): number[] | null {
  let tr = 0;
  for (let i = 0; i < 12; i++) tr += M[i * 12 + i];
  const shift = tr / 12 + 1;
  const N = M.map((v, i) => (i % 13 === 0 ? v - shift : v));
  // 求 N 的最大特征向量 = M 最小特征向量
  let v = new Array(12).fill(1 / Math.sqrt(12));
  for (let iter = 0; iter < 400; iter++) {
    const nv = new Array(12).fill(0);
    for (let i = 0; i < 12; i++) {
      for (let j = 0; j < 12; j++) nv[i] += N[i * 12 + j] * v[j];
    }
    const n = Math.hypot(...nv);
    if (n < 1e-18) return null;
    const un = nv.map((x) => x / n);
    if (Math.hypot(...un.map((x, i) => x - v[i])) < 1e-10) return un;
    v = un;
  }
  return v;
}
