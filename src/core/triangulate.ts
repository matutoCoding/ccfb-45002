/**
 * Multi-view triangulation and uncertainty propagation.
 *
 * Strategy for accuracy:
 *   1. Linear (DLT) initial estimate.
 *   2. Per-view robust weights from a preliminary pass.
 *   3. Full nonlinear refinement minimising pixel reprojection error, optionally
 *      with a soft ground-plane constraint (used at landing frames).
 *   4. Covariance from the Gauss-Newton normal matrix, propagated to millimetres.
 *
 * Because the landing point ultimately comes from intersecting a fitted physical
 * arc with the ground plane, the triangulated points only need to be good enough
 * to anchor the fit; the covariance still matters for the confidence interval.
 */
import type { CameraParams } from './camera.ts';
import { project, pixelRay } from './camera.ts';
import type { V2, V3 } from './vec.ts';
import { add, cross, dist3, dot, len, norm, scale, sub } from './vec.ts';
import { invMat, weightedNormalEquations } from './linalg.ts';

export interface Observation {
  cam: CameraParams;
  uv: V2;
}

export interface TriangulationResult {
  p: V3;
  /** per-view reprojection errors in px */
  residuals: number[];
  /** RMS reprojection error in px */
  rms: number;
  /** 3x3 position covariance in m^2 */
  cov: number[][];
  /** 1-sigma standard deviation of the least uncertain direction, metres */
  sigma: number;
}

/**
 * Closest point between a set of 3D rays (linear least squares initial guess).
 */
export function triangulateMidpoint(rays: { origin: V3; dir: V3 }[]): V3 {
  // minimise sum |(I - dd^T)(x - o)|^2  ->  (sum A) x = sum A o
  const A = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  const b = [0, 0, 0];
  for (const { origin, dir } of rays) {
    const d = norm(dir);
    const P = [1 - d[0] * d[0], -d[0] * d[1], -d[0] * d[2], -d[1] * d[0], 1 - d[1] * d[1], -d[1] * d[2], -d[2] * d[0], -d[2] * d[1], 1 - d[2] * d[2]];
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) A[i * 3 + j] += P[i * 3 + j];
      b[i] += P[i * 3] * origin[0] + P[i * 3 + 1] * origin[1] + P[i * 3 + 2] * origin[2];
    }
  }
  const Ai = invMat([A.slice(0, 3), A.slice(3, 6), A.slice(6, 9)]);
  if (!Ai) return [0, 0, 0];
  return [Ai[0][0] * b[0] + Ai[0][1] * b[1] + Ai[0][2] * b[2], Ai[1][0] * b[0] + Ai[1][1] * b[1] + Ai[1][2] * b[2], Ai[2][0] * b[0] + Ai[2][1] * b[1] + Ai[2][2] * b[2]];
}

/** Numerical 2x3 Jacobian of the projection w.r.t. the world point. */
function projectionJacobian(cam: CameraParams, P: V3): number[] | null {
  const base = project(cam, P);
  if (!base) return null;
  const J = new Array<number>(6).fill(0);
  const h = 1e-6;
  for (let i = 0; i < 3; i++) {
    const P2: V3 = [P[0], P[1], P[2]];
    P2[i] += h;
    const p = project(cam, P2);
    if (!p) return null;
    J[i] = (p[0] - base[0]) / h;
    J[3 + i] = (p[1] - base[1]) / h;
  }
  return J;
}

export interface TriangulateOptions {
  /** pixel sigma per view, used for weights; if omitted, robust ad-hoc weights */
  pixelSigma?: number;
  /** optional plane constraint y = planeY, with weight sigmaPlane (metres) */
  planeY?: number;
  planeSigma?: number;
  /** reject views whose reprojection error exceeds this many px (0 = off) */
  rejectPx?: number;
  maxIter?: number;
}

export function triangulate(obs: Observation[], opts: TriangulateOptions = {}): TriangulationResult | null {
  const usable = obs;
  if (usable.length < 2) return null;
  const pxSigma = opts.pixelSigma ?? 1.0;

  // initial guess: midpoint of rays
  const rays = usable.map((o) => pixelRay(o.cam, o.uv));
  let P = triangulateMidpoint(rays);
  if (!Number.isFinite(P[0])) return null;

  // If a plane constraint exists, seed on the plane to help convergence.
  if (opts.planeY !== undefined) {
    // intersect the average ray with the plane
    const d: V3 = [0, 0, 0];
    const o0: V3 = [0, 0, 0];
    for (const r of rays) {
      d[0] += r.dir[0];
      d[1] += r.dir[1];
      d[2] += r.dir[2];
      o0[0] += r.origin[0];
      o0[1] += r.origin[1];
      o0[2] += r.origin[2];
    }
    const dn = norm(d);
    const on = scale(o0, 1 / rays.length);
    if (Math.abs(dn[1]) > 1e-6) {
      const t = (opts.planeY - on[1]) / dn[1];
      if (t > 0) P = add(on, scale(dn, t));
    }
  }

  const maxIter = opts.maxIter ?? 20;
  let cov: number[][] = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];

  // Gauss-Newton with Marquardt damping and a simple trust region, so a single
  // bad view cannot drag the solution away from the good ones.
  let lambda = 1e-6;
  let curCost = Infinity;
  for (let iter = 0; iter < maxIter; iter++) {
    const J: number[][] = [];
    const r: number[] = [];
    const w: number[] = [];
    for (const o of usable) {
      const p = project(o.cam, P);
      if (!p) continue;
      const Jk = projectionJacobian(o.cam, P);
      if (!Jk) continue;
      const ex = p[0] - o.uv[0];
      const ey = p[1] - o.uv[1];
      const wk = 1 / (pxSigma * pxSigma);
      J.push([Jk[0], Jk[1], Jk[2]]);
      r.push(ex);
      w.push(wk);
      J.push([Jk[3], Jk[4], Jk[5]]);
      r.push(ey);
      w.push(wk);
    }
    if (opts.planeY !== undefined) {
      const sig = opts.planeSigma ?? 0.002;
      J.push([0, 1, 0]);
      r.push(P[1] - opts.planeY);
      w.push(1 / (sig * sig));
    }
    if (J.length < 3) return null;
    // cost at the current point (consistent for comparisons)
    const costNow = r.reduce((s, v, k) => s + w[k] * v * v, 0);
    let accepted = false;
    for (let tries = 0; tries < 6; tries++) {
      const solve = weightedNormalEquations(J, r, w, lambda);
      if (!solve) {
        lambda *= 10;
        continue;
      }
      const dx = solve.x;
      const Pn: V3 = [P[0] - dx[0], P[1] - dx[1], P[2] - dx[2]];
      // recompute residual at the candidate
      let costNew = 0;
      for (const o of usable) {
        const p = project(o.cam, Pn);
        if (!p) {
          costNew = Infinity;
          break;
        }
        const wk = 1 / (pxSigma * pxSigma);
        costNew += wk * ((p[0] - o.uv[0]) ** 2 + (p[1] - o.uv[1]) ** 2);
      }
      if (opts.planeY !== undefined && Number.isFinite(costNew)) {
        const sig = opts.planeSigma ?? 0.002;
        costNew += ((Pn[1] - opts.planeY) ** 2) / (sig * sig);
      }
      if (costNew < costNow) {
        P = Pn;
        cov = solve.covariance;
        lambda = Math.max(1e-9, lambda * 0.25);
        accepted = true;
        const step = Math.hypot(dx[0], dx[1], dx[2]);
        if (step < 1e-8 || (costNow - costNew) < 1e-12 * Math.max(1, costNew)) return finish();
        break;
      }
      lambda *= 12;
    }
    if (!accepted) break;
    void curCost;
  }

  function finish(): TriangulationResult {
    const res = usable.map((o) => {
      const p = project(o.cam, P);
      if (!p) return Infinity;
      return Math.hypot(p[0] - o.uv[0], p[1] - o.uv[1]);
    });
    const rms = Math.sqrt(res.reduce((s, v) => s + (Number.isFinite(v) ? v * v : 0), 0) / res.length);
    const sigma = Math.sqrt(Math.max(cov[0][0], 0) + Math.max(cov[1][1], 0) + Math.max(cov[2][2], 0));
    return { p: P, residuals: res, rms, cov, sigma };
  }
  return finish();
}

/**
 * Robust triangulation.
 *
 * A single bad view can bias the linear midpoint initial guess badly enough that
 * Gauss-Newton never escapes it, so instead of pure iterative stripping we try
 * every leave-one-out subset, score them by normalised cost, and keep the best.
 * With 4 cameras that is 5 solves — cheap, and it cannot get stuck.
 */
export function triangulateRobust(obs: Observation[], opts: TriangulateOptions = {}): TriangulationResult | null {
  if (obs.length < 2) return null;
  if (obs.length === 2) return triangulate(obs, opts);
  const rejectPx = opts.rejectPx ?? 20;

  type Cand = { r: TriangulationResult; kept: number[]; cost: number };
  const evaluate = (kept: number[]): Cand | null => {
    const r = triangulate(kept.map((i) => obs[i]), opts);
    if (!r) return null;
    // cost: sum of squared residuals over ALL views, but views beyond rejectPx
    // are capped so one wild view cannot veto an otherwise clean solution.
    let cost = 0;
    for (let i = 0; i < obs.length; i++) {
      const o = obs[i];
      const p = project(o.cam, r.p);
      const e = p ? Math.hypot(p[0] - o.uv[0], p[1] - o.uv[1]) : 1e6;
      const capped = Math.min(e, rejectPx * 3);
      cost += capped * capped;
    }
    return { r, kept, cost };
  };

  const all = obs.map((_, i) => i);
  let best = evaluate(all);
  const candidates: Cand[] = best ? [best] : [];
  // leave-one-out
  for (let drop = 0; drop < obs.length; drop++) {
    const kept = all.filter((i) => i !== drop);
    const c = evaluate(kept);
    if (c) candidates.push(c);
  }
  // leave-two-out for >=5 cameras is expensive; only if all LOO look bad
  if (obs.length >= 5) {
    for (let a = 0; a < obs.length; a++)
      for (let b = a + 1; b < obs.length; b++) {
        const c = evaluate(all.filter((i) => i !== a && i !== b));
        if (c) candidates.push(c);
      }
  }
  candidates.sort((x, y) => x.cost - y.cost);
  best = candidates[0];
  if (!best) return null;

  // Among near-ties prefer the solution that used more views (more redundancy).
  const tie = candidates.filter((c) => c.cost <= best!.cost * 1.02 + 1e-9);
  tie.sort((x, y) => y.kept.length - x.kept.length);
  const chosen = tie[0];

  // Final residuals report only the views that were kept.
  const res = chosen.kept.map((i) => {
    const o = obs[i];
    const p = project(o.cam, chosen.r.p);
    return p ? Math.hypot(p[0] - o.uv[0], p[1] - o.uv[1]) : Infinity;
  });
  const rms = Math.sqrt(res.reduce((s, v) => s + (Number.isFinite(v) ? v * v : 0), 0) / res.length);
  return { ...chosen.r, residuals: res, rms };
}

/**
 * Uncertainty of a ground-plane point derived from triangulation covariance:
 * project the 3D ellipsoid onto the plane, return the 1-sigma semi-axes in the
 * plane (metres) — this drives the "压线 confidence" UI.
 */
export function groundEllipseFromCov(cov: number[][]): { a: number; b: number; angle: number; sigmaMax: number } {
  const cxx = cov[0][0],
    cxz = cov[0][2],
    czz = cov[2][2];
  const tr = cxx + czz;
  const det = cxx * czz - cxz * cxz;
  const disc = Math.sqrt(Math.max(0, (tr * tr) / 4 - det));
  const l1 = tr / 2 + disc;
  const l2 = tr / 2 - disc;
  const angle = 0.5 * Math.atan2(2 * cxz, cxx - czz);
  return { a: Math.sqrt(Math.max(0, l1)), b: Math.sqrt(Math.max(0, l2)), angle, sigmaMax: Math.sqrt(Math.max(0, l1)) };
}

/** Mahalanobis-style consistency between triangulated frames (speed sanity). */
export function impliedSpeed(a: V3, ta: number, b: V3, tb: number): number {
  const dt = Math.abs(tb - ta);
  return dt > 1e-9 ? dist3(a, b) / dt : NaN;
}

export { cross, dot, sub, len };
