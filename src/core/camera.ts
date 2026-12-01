import type { CameraCalib, CameraIntrinsics, Mat3, Vec3 } from '../types';
import { m3, v3 } from './math3d';

export interface Projected {
  u: number;
  v: number;
  /** 相机系坐标 z(深度) */
  depth: number;
}

export function distortPoint(xn: number, yn: number, K: CameraIntrinsics): [number, number] {
  const r2 = xn * xn + yn * yn;
  const radial = 1 + K.k1 * r2 + K.k2 * r2 * r2;
  const xd =
    xn * radial + 2 * K.p1 * xn * yn + K.p2 * (r2 + 2 * xn * xn);
  const yd =
    yn * radial + K.p1 * (r2 + 2 * yn * yn) + 2 * K.p2 * xn * yn;
  return [xd, yd];
}

export function projectPoint(world: Vec3, calib: CameraCalib): Projected {
  const xc = m3.mulV(calib.extrinsics.R, world);
  const c = v3.add(xc, calib.extrinsics.t);
  const K = calib.intrinsics;
  const [xd, yd] = distortPoint(c[0] / c[2], c[1] / c[2], K);
  return { u: K.fx * xd + K.cx, v: K.fy * yd + K.cy, depth: c[2] };
}

/** 迭代去畸变, 返回归一化相机坐标 */
export function undistortPixel(u: number, v: number, K: CameraIntrinsics): [number, number] {
  let xn = (u - K.cx) / K.fx;
  let yn = (v - K.cy) / K.fy;
  for (let i = 0; i < 12; i++) {
    const [xd, yd] = distortPoint(xn, yn, K);
    const dx = (u - K.cx) / K.fx - xd;
    const dy = (v - K.cy) / K.fy - yd;
    xn += dx;
    yn += dy;
    if (Math.hypot(dx, dy) < 1e-9) break;
  }
  return [xn, yn];
}

export interface Ray {
  origin: Vec3;
  dir: Vec3;
}

/** 像素 -> 世界系射线 */
export function pixelRay(u: number, v: number, calib: CameraCalib): Ray {
  const [xn, yn] = undistortPixel(u, v, calib.intrinsics);
  const R = calib.extrinsics.R;
  const Rt = m3.transpose(R);
  const dirCam: Vec3 = [xn, yn, 1];
  const dir = v3.normalize(m3.mulV(Rt, dirCam));
  // 相机光心: C = -Rᵀt
  const origin = v3.scale(m3.mulV(Rt, calib.extrinsics.t), -1);
  return { origin, dir };
}

export function cameraCenter(calib: CameraCalib): Vec3 {
  return v3.scale(m3.mulV(m3.transpose(calib.extrinsics.R), calib.extrinsics.t), -1);
}

export interface RayHit {
  point: Vec3;
  cov: Mat3;
  /** 点到各射线的垂直距离 RMS(m) */
  rayResidual: number;
  camCount: number;
}

/**
 * 多射线加权最小二乘交会:
 * 最小化 Σ w_i ||(I - d dᵀ)(X - C_i)||²
 */
export function intersectRays(rays: { ray: Ray; weight: number }[]): RayHit | null {
  if (rays.length < 2) return null;
  const A = new Array(9).fill(0);
  const b: Vec3 = [0, 0, 0];
  for (const { ray, weight } of rays) {
    const d = ray.dir;
    const P = [
      1 - d[0] * d[0], -d[0] * d[1], -d[0] * d[2],
      -d[1] * d[0], 1 - d[1] * d[1], -d[1] * d[2],
      -d[2] * d[0], -d[2] * d[1], 1 - d[2] * d[2],
    ];
    const Pc = m3.mulV(P, ray.origin);
    for (let i = 0; i < 3; i++) {
      b[i] += weight * Pc[i];
      for (let j = 0; j < 3; j++) A[i * 3 + j] += weight * P[i * 3 + j];
    }
  }
  const point = solve3(A, b);
  if (!point) return null;

  let residSum = 0;
  for (const { ray } of rays) {
    const rel = v3.sub(point, ray.origin);
    const proj = v3.scale(ray.dir, v3.dot(rel, ray.dir));
    residSum += v3.norm(v3.sub(rel, proj)) ** 2;
  }
  const rayResidual = Math.sqrt(residSum / rays.length);
  // 协方差: 残差方差 × (Σ wP)^-1, 自由度 2N-3
  const dof = Math.max(1, rays.length * 2 - 3);
  const sigma2 = residSum / dof;
  const inv = invert3(A);
  const cov: Mat3 = inv ? inv.map((v) => v * sigma2) : new Array(9).fill(1e-6);
  return { point, cov, rayResidual, camCount: rays.length };
}

function solve3(A: number[], b: Vec3): Vec3 | null {
  const a00 = A[0], a01 = A[1], a02 = A[2];
  const a10 = A[3], a11 = A[4], a12 = A[5];
  const a20 = A[6], a21 = A[7], a22 = A[8];
  const det =
    a00 * (a11 * a22 - a12 * a21) -
    a01 * (a10 * a22 - a12 * a20) +
    a02 * (a10 * a21 - a11 * a20);
  if (Math.abs(det) < 1e-16) return null;
  const idet = 1 / det;
  return [
    ((a11 * a22 - a12 * a21) * b[0] - (a01 * a22 - a02 * a21) * b[1] + (a01 * a12 - a02 * a11) * b[2]) * idet,
    (-(a10 * a22 - a12 * a20) * b[0] + (a00 * a22 - a02 * a20) * b[1] - (a00 * a12 - a02 * a10) * b[2]) * idet,
    ((a10 * a21 - a11 * a20) * b[0] - (a00 * a21 - a01 * a20) * b[1] + (a00 * a11 - a01 * a10) * b[2]) * idet,
  ];
}

function invert3(A: number[]): Mat3 | null {
  const a00 = A[0], a01 = A[1], a02 = A[2];
  const a10 = A[3], a11 = A[4], a12 = A[5];
  const a20 = A[6], a21 = A[7], a22 = A[8];
  const det =
    a00 * (a11 * a22 - a12 * a21) -
    a01 * (a10 * a22 - a12 * a20) +
    a02 * (a10 * a21 - a11 * a20);
  if (Math.abs(det) < 1e-16) return null;
  const id = 1 / det;
  return [
    (a11 * a22 - a12 * a21) * id, (a02 * a21 - a01 * a22) * id, (a01 * a12 - a02 * a11) * id,
    (a12 * a20 - a10 * a22) * id, (a00 * a22 - a02 * a20) * id, (a02 * a10 - a00 * a12) * id,
    (a10 * a21 - a11 * a20) * id, (a01 * a20 - a00 * a21) * id, (a00 * a11 - a01 * a10) * id,
  ];
}

/** 重投影误差 RMS(像素) */
export function reprojectionError(world: Vec3, observations: { calib: CameraCalib; u: number; v: number }[]): number {
  let s = 0;
  for (const o of observations) {
    const p = projectPoint(world, o.calib);
    s += (p.u - o.u) ** 2 + (p.v - o.v) ** 2;
  }
  return Math.sqrt(s / observations.length);
}
