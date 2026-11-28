/**
 * Camera calibration.
 *
 * Two paths, both feeding the same output:
 *   a) Import a file exported by the cameras (intrinsics, perhaps a full pose).
 *   b) Click a handful of court line landmarks in the image (>=4 non-collinear,
 *      ideally 6) and solve the extrinsics from correspondences, then polish.
 *
 * The refinement minimises pixel reprojection error over all clicked points and
 * reports the residual RMS so the coach can see whether the click set is good.
 */
import type { CameraParams, Intrinsics } from './camera.ts';
import { applyPoseDelta, cameraCenter, project, projectJacobianExtrinsic } from './camera.ts';
import type { V2, V3 } from './vec.ts';
import { dist3, orthonormalize } from './vec.ts';
import { symEigen, weightedNormalEquations } from './linalg.ts';

export interface Correspondence {
  /** world point on the court, metres */
  world: V3;
  /** clicked pixel */
  pixel: V2;
  /** optional label of the landmark clicked */
  landmarkId?: string;
}

export interface CalibrationResult {
  camera: CameraParams;
  rmsPx: number;
  residuals: number[];
  perPoint: { landmarkId?: string; err: number }[];
  iterations: number;
  /** approximate 1-sigma uncertainty in each extrinsic parameter */
  poseSigma: { rotDeg: number; transMm: number };
  warnings: string[];
}

/**
 * Linear DLT: solve for the 3x4 projection matrix, decompose to K, R, t.
 * Requires >= 6 correspondences for a well conditioned result.
 * We keep K fixed (from the import) and only extract the pose: that is more
 * stable for a 4-camera fixed rig than a full DLT decomposition.
 */
export function solvePoseDLT(
  K: Intrinsics,
  corr: Correspondence[],
  opts: { refineIntrinsics?: boolean } = {},
): { R: number[]; t: V3; K: Intrinsics } | null {
  void opts;
  // All court-line landmarks lie on the plane y = 0, so the general 3D DLT is
  // rank deficient. Use the planar variant instead: a homography from court
  // plane coordinates (x, z) to normalised image coordinates, then decompose
  // with the known K.
  return solvePoseHomography(K, corr);
}

/**
 * Planar pose from a homography when the intrinsics are known.
 * Court points are given as (x, 0, z); we fit H mapping (x, z, 1) -> normalised image.
 */
export function solvePoseHomography(
  K: Intrinsics,
  corr: Correspondence[],
): { R: number[]; t: V3; K: Intrinsics } | null {
  if (corr.length < 4) return null;
  const pts = corr.map((c) => {
    return {
      X: c.world[0],
      Z: c.world[2],
      x: (c.pixel[0] - K.cx) / K.fx,
      y: (c.pixel[1] - K.cy) / K.fy,
    };
  });

  // Hartley normalisation of both point sets (essential for conditioning).
  const norm2 = (vals: number[]) => {
    const mx = vals.reduce((a, b) => a + b, 0) / vals.length;
    const md = vals.reduce((a, b) => a + Math.abs(b - mx), 0) / vals.length;
    const s = md > 1e-12 ? Math.SQRT2 / md : 1;
    return { mx, s };
  };
  const wx = norm2(pts.map((p) => p.X));
  const wz = norm2(pts.map((p) => p.Z));
  const ix = norm2(pts.map((p) => p.x));
  const iy = norm2(pts.map((p) => p.y));

  const A: number[][] = [];
  for (const p of pts) {
    const Xn = (p.X - wx.mx) * wx.s;
    const Zn = (p.Z - wz.mx) * wz.s;
    const un = (p.x - ix.mx) * ix.s;
    const vn = (p.y - iy.mx) * iy.s;
    A.push([-Xn, -Zn, -1, 0, 0, 0, un * Xn, un * Zn, un]);
    A.push([0, 0, 0, -Xn, -Zn, -1, vn * Xn, vn * Zn, vn]);
  }
  const AtA = Array.from({ length: 9 }, () => new Array(9).fill(0));
  for (const row of A) for (let i = 0; i < 9; i++) for (let j = 0; j < 9; j++) AtA[i][j] += row[i] * row[j];
  const eigs = symEigen(AtA);
  const h = eigs.vectors.map((r) => r[0]);
  if (h.length !== 9) return null;

  // Undo the normalisation: H = Ti^-1 * Hn * Tw
  const Hn = [[h[0], h[1], h[2]], [h[3], h[4], h[5]], [h[6], h[7], h[8]]];
  const Tw = [
    [wx.s, 0, -wx.s * wx.mx],
    [0, wz.s, -wz.s * wz.mx],
    [0, 0, 1],
  ];
  const Ti = [
    [1 / ix.s, 0, ix.mx],
    [0, 1 / iy.s, iy.mx],
    [0, 0, 1],
  ];
  const mul33 = (a: number[][], b: number[][]) => {
    const o = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) o[i][j] += a[i][k] * b[k][j];
    return o;
  };
  let H = mul33(mul33(Ti, Hn), Tw);

  // H rows correspond to:  row0=[R00,R02,tx]  row1=[R10,R12,ty]  row2=[R20,R22,tz]
  // so the columns of H are:
  //   col0 = first column of R  (image of world +x)
  //   col1 = third column of R  (image of world +z)
  //   col2 = t
  // (image v already matches camera +y because project() uses pc[1]/pc[2].)
  const ca: V3 = [H[0][0], H[1][0], H[2][0]];
  const cb: V3 = [H[0][1], H[1][1], H[2][1]];
  const ct: V3 = [H[0][2], H[1][2], H[2][2]];

  const lam = (Math.hypot(...ca) + Math.hypot(...cb)) / 2;
  if (!Number.isFinite(lam) || lam < 1e-12) return null;

  const tryAssemble = (sgn: number) => {
    const a: V3 = [ca[0] * sgn / lam, ca[1] * sgn / lam, ca[2] * sgn / lam];
    const b: V3 = [cb[0] * sgn / lam, cb[1] * sgn / lam, cb[2] * sgn / lam];
    // third column of R = b x a  (so that c0 x c1 == c2 for columns)
    const c1: V3 = [b[1] * a[2] - b[2] * a[1], b[2] * a[0] - b[0] * a[2], b[0] * a[1] - b[1] * a[0]];
    // rows of R are [a, c1, b] read by component
    const Rrows: number[] = [a[0], c1[0], b[0], a[1], c1[1], b[1], a[2], c1[2], b[2]];
    const R = orthonormalize(Rrows);
    const t: V3 = [(ct[0] * sgn) / lam, (ct[1] * sgn) / lam, (ct[2] * sgn) / lam];
    return { R, t };
  };

  const depthCount = (R: number[], t: V3) => {
    let ok = 0;
    for (const c of corr) {
      const zc = R[6] * c.world[0] + R[7] * c.world[1] + R[8] * c.world[2] + t[2];
      if (zc > 0) ok++;
    }
    return ok;
  };
  const centreHeight = (R: number[], t: V3) => {
    const cy = -(R[1] * t[0] + R[4] * t[1] + R[7] * t[2]);
    return cy;
  };

  let chosen: { R: number[]; t: V3 } | null = null;
  for (const sgn of [1, -1]) {
    const cand = tryAssemble(sgn);
    if (depthCount(cand.R, cand.t) >= Math.ceil(corr.length * 0.8)) {
      const h = centreHeight(cand.R, cand.t);
      if (h > 0.1 && h < 50) {
        chosen = cand;
        break;
      }
    }
  }
  if (!chosen) return null;
  return { R: chosen.R, t: chosen.t, K };
}

/**
 * Nonlinear refinement of the extrinsics (and optionally intrinsics) given
 * correspondences, Levenberg-Marquardt, robust to a couple of bad clicks.
 */
export function refineCalibration(
  cam: CameraParams,
  corr: Correspondence[],
  opts: { refineIntrinsics?: boolean; huberPx?: number; maxIter?: number } = {},
): CalibrationResult {
  const huber = opts.huberPx ?? 3.0;
  const maxIter = opts.maxIter ?? 60;
  let current = clone(cam);
  const nPose = 6;
  const nIntr = opts.refineIntrinsics ? 2 : 0; // fx, fy (cx,cy less reliable from line clicks)
  const total = nPose + nIntr;

  const cost = (c: CameraParams) => {
    let s = 0;
    for (const k of corr) {
      const p = project(c, k.world);
      if (!p) return Infinity;
      const e = Math.hypot(p[0] - k.pixel[0], p[1] - k.pixel[1]);
      s += e <= huber ? e * e : huber * (2 * e - huber);
    }
    return s;
  };

  let lambda = 1e-3;
  let curCost = cost(current);
  let iterations = 0;

  for (let it = 0; it < maxIter; it++) {
    iterations++;
    const J: number[][] = [];
    const r: number[] = [];
    const w: number[] = [];
    for (const k of corr) {
      const p = project(current, k.world);
      if (!p) continue;
      const Jp = projectJacobianExtrinsic(current, k.world);
      const ex = p[0] - k.pixel[0];
      const ey = p[1] - k.pixel[1];
      const e = Math.hypot(ex, ey);
      const wk = e <= huber ? 1 : huber / e;
      const rowX = new Array(total).fill(0);
      const rowY = new Array(total).fill(0);
      for (let i = 0; i < 6; i++) {
        rowX[i] = Jp[i];
        rowY[i] = Jp[6 + i];
      }
      if (nIntr === 2) {
        // d(u)/d(fx) = (u - cx)/fx ; d(v)/d(fy) = (v - cy)/fy
        rowX[6] = (p[0] - current.intrinsics.cx) / current.intrinsics.fx;
        rowY[7] = (p[1] - current.intrinsics.cy) / current.intrinsics.fy;
      }
      J.push(rowX);
      r.push(ex);
      w.push(wk);
      J.push(rowY);
      r.push(ey);
      w.push(wk);
    }
    if (J.length < 8) break;
    const solve = weightedNormalEquations(J, r, w, lambda);
    if (!solve) {
      lambda *= 10;
      continue;
    }
    // residual is (predicted - observed) and the Jacobian is d(predicted)/dp, so
    // the Gauss-Newton step is SUBTRACTED (the opposite of the fitter, which uses
    // observed - predicted). Getting this backwards makes every step worse.
    const d = solve.x.map((v) => -v);
    let trial = applyPoseDelta(current, d);
    if (nIntr === 2) {
      trial = {
        ...trial,
        intrinsics: { ...trial.intrinsics, fx: trial.intrinsics.fx + d[6], fy: trial.intrinsics.fy + d[7] },
      };
    }
    const trialCost = cost(trial);
    if (trialCost < curCost) {
      current = trial;
      const improvement = curCost - trialCost;
      curCost = trialCost;
      lambda = Math.max(1e-7, lambda * 0.3);
      if (improvement < 1e-10 * Math.max(1, curCost)) break;
    } else {
      lambda *= 10;
      if (lambda > 1e7) break;
    }
  }

  const residuals = corr.map((k) => {
    const p = project(current, k.world);
    return p ? Math.hypot(p[0] - k.pixel[0], p[1] - k.pixel[1]) : Infinity;
  });
  const rmsPx = Math.sqrt(residuals.reduce((s, v) => s + (Number.isFinite(v) ? v * v : 0), 0) / Math.max(1, residuals.length));

  // crude parameter uncertainty from the final normal matrix
  let rotDeg = 0,
    transMm = 0;
  {
    const J: number[][] = [];
    const w: number[] = [];
    for (const k of corr) {
      const Jp = projectJacobianExtrinsic(current, k.world);
      J.push([Jp[0], Jp[1], Jp[2], Jp[3], Jp[4], Jp[5]]);
      w.push(1);
      J.push([Jp[6], Jp[7], Jp[8], Jp[9], Jp[10], Jp[11]]);
      w.push(1);
    }
    const s = weightedNormalEquations(J, new Array(J.length).fill(0), w, 0);
    if (s) {
      const sig = s.covariance.map((row, i) => Math.sqrt(Math.max(0, row[i])));
      const rot = Math.hypot(sig[0], sig[1], sig[2]);
      const tr = Math.hypot(sig[3], sig[4], sig[5]);
      rotDeg = (rot * 180) / Math.PI;
      transMm = tr * 1000;
    }
  }

  const warnings: string[] = [];
  if (corr.length < 6) warnings.push('标定点少于 6 个，外参可能不稳定');
  if (rmsPx > 4) warnings.push(`重投影误差较大 (${rmsPx.toFixed(1)} px)，建议重新点击球员身后的边线`);
  const center = cameraCenter(current);
  if (center[1] < 0) warnings.push('解算出的相机位于地面以下，请检查标定点顺序');
  if (dist3(center, [0, 0, 0]) > 60) warnings.push('相机距离场地中心超过 60 m，请检查点击是否错配');

  return {
    camera: current,
    rmsPx,
    residuals,
    perPoint: corr.map((k, i) => ({ landmarkId: k.landmarkId, err: residuals[i] })),
    iterations,
    poseSigma: { rotDeg, transMm },
    warnings,
  };
}

/** Full pipeline: DLT seed then LM refinement. */
export function calibrateFromClicks(cam: CameraParams, corr: Correspondence[]): CalibrationResult {
  let seed = cam;
  if (corr.length >= 6) {
    const dlt = solvePoseDLT(cam.intrinsics, corr);
    if (dlt) {
      // sanity check: the DLT solution should roughly agree in camera height
      const candidate: CameraParams = { ...cam, R: dlt.R, t: dlt.t };
      const c = cameraCenter(candidate);
      if (Number.isFinite(c[0]) && c[1] > 0.2 && c[1] < 40) seed = candidate;
    }
  }
  return refineCalibration(seed, corr);
}

function clone(c: CameraParams): CameraParams {
  return { ...c, intrinsics: { ...c.intrinsics }, R: [...c.R], t: [...c.t] };
}
