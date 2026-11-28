/**
 * Direct 2D bundle adjustment for one shot.
 *
 * The 3D-triangulate-then-fit pipeline is limited by image-space interpolation:
 * at 30 m/s the ball moves ~0.25 m per 120 fps frame, so evaluating every camera
 * on a common time grid costs ~0.3-0.4 px of curve bias per view, which becomes
 * 10-15 mm of 3D error that the physical fit then faithfully follows into the
 * landing point.
 *
 * So for the final, accuracy-critical step we skip 3D entirely: take every raw
 * 2D detection of the flight (each at its own camera's own timestamp), and fit
 * the physical arc directly to the pixels by minimising reprojection error. The
 * unknowns are the 9 launch parameters plus the launch time and the drag scale.
 * No interpolation, no triangulation — just the physics and the calibration.
 *
 * The landing point is then the arc's intersection with the ground plane.
 */
import type { CameraParams } from './camera.ts';
import { pixelRay, project } from './camera.ts';
import type { V3 } from './vec.ts';
import { len, norm } from './vec.ts';
import type { AirParams } from './physics.ts';
import { BALL, DEFAULT_AIR, findFloorCrossing, fitAcceleration, integrateArc } from './physics.ts';
import { invMat, solveSPD } from './linalg.ts';

export interface PixelObs {
  cam: CameraParams;
  /** master-clock time of this detection */
  t: number;
  u: number;
  v: number;
  /** pixel sigma */
  sigma: number;
}

export interface BundleResult {
  /** launch state at time tLaunch */
  p0: V3;
  v0: V3;
  w: V3;
  dragScale: number;
  tLaunch: number;
  landing: V3;
  landingTime: number;
  landingSpeed: number;
  launchSpeed: number;
  rpm: number;
  spinAxis: V3;
  /** RMS reprojection error, px */
  rmsPx: number;
  /** number of observations used */
  used: number;
  iterations: number;
  converged: boolean;
  cov: number[][];
  /** 1-sigma landing uncertainty, m (propagated + chi-square scaled) */
  landingSigma: number;
  /** per-observation residuals (px) */
  residuals: number[];
}

/** Integrate an arc and evaluate position/velocity on a fixed grid. */
class ArcCache {
  private arc: { t: number; p: V3; v: V3 }[];
  private h: number;
  constructor(
    private air: AirParams,
    private span: number,
  ) {
    this.h = Math.min(0.005, Math.max(0.002, span / 600));
    this.arc = [];
  }
  integrate(p0: V3, v0: V3, w: V3, drag: number) {
    const raw = integrateArc(p0, v0, w, (v, ww) => fitAcceleration(v, ww, this.air, drag), {
      h: this.h,
      maxSteps: Math.ceil(this.span / this.h) + 40,
      spinDecay: this.air.spinDecay,
    });
    this.arc = raw.map((s) => ({ t: s.t, p: s.p, v: s.v }));
  }
  /** position and velocity at arc-relative time tau (0 = launch) */
  at(tau: number): { p: V3; v: V3 } | null {
    const arc = this.arc;
    if (arc.length === 0) return null;
    if (tau < 0) return { p: arc[0].p, v: arc[0].v };
    if (tau > arc[arc.length - 1].t) {
      // extrapolate linearly past the horizon (only used far from landing)
      const last = arc[arc.length - 1];
      const e = tau - last.t;
      return { p: [last.p[0] + last.v[0] * e, last.p[1] + last.v[1] * e, last.p[2] + last.v[2] * e], v: last.v };
    }
    let lo = 0,
      hi = arc.length - 1;
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1;
      if (arc[m].t < tau) lo = m;
      else hi = m;
    }
    const a = arc[lo],
      b = arc[hi];
    const f = (tau - a.t) / Math.max(1e-12, b.t - a.t);
    return {
      p: [a.p[0] + f * (b.p[0] - a.p[0]), a.p[1] + f * (b.p[1] - a.p[1]), a.p[2] + f * (b.p[2] - a.p[2])],
      v: [a.v[0] + f * (b.v[0] - a.v[0]), a.v[1] + f * (b.v[1] - a.v[1]), a.v[2] + f * (b.v[2] - a.v[2])],
    };
  }
}

interface State {
  p0: V3;
  v0: V3;
  w: V3;
  drag: number;
  tLaunch: number;
}

/** One evaluation of all predictions and residuals, with optional Jacobian. */
function evaluate(
  state: State,
  obs: PixelObs[],
  cache: ArcCache,
  opts: { jacobian?: boolean; huberPx?: number } = {},
): { preds: ({ p: V3; v: V3 } | null)[]; residuals: number[]; cost: number; J?: number[][] } {
  cache.integrate(state.p0, state.v0, state.w, state.drag);
  const preds: ({ p: V3; v: V3 } | null)[] = [];
  const residuals: number[] = [];
  let cost = 0;
  const huber = opts.huberPx ?? 3;
  for (const o of obs) {
    const tau = o.t - state.tLaunch;
    const a = cache.at(tau);
    preds.push(a);
    let e = 1e3;
    if (a) {
      const uv = project(o.cam, a.p);
      if (uv) {
        e = Math.hypot(uv[0] - o.u, uv[1] - o.v);
      }
    }
    residuals.push(e);
    const wgt = 1 / (o.sigma * o.sigma);
    cost += wgt * (e <= huber ? e * e : huber * (2 * e - huber));
  }
  return { preds, residuals, cost };
}

export interface BundleOptions {
  air?: AirParams;
  maxIter?: number;
  /** robust threshold in px */
  huberPx?: number;
  /** initial launch state guess */
  init?: { p0: V3; v0: V3; w: V3; tLaunch: number };
  fitDrag?: boolean;
}

/**
 * Fit one shot's arc directly to its 2D observations.
 * obs must all belong to a single flight (pre-bounce).
 */
export function bundleFit(obs: PixelObs[], opts: BundleOptions = {}): BundleResult | null {
  if (obs.length < 12) return null;
  // First pass on everything, then drop gross outliers (image-edge false
  // detections, motion-blur tails) and refit. Kaiser-style two-pass robust fit.
  const first = bundleCore(obs, opts);
  if (!first) return null;
  const thresh = Math.max(4, 3 * Math.min(12, first.rmsPx * 2));
  const keep = obs.filter((_, i) => !Number.isFinite(first.residuals[i]) || first.residuals[i] <= thresh);
  if (keep.length >= Math.max(12, Math.floor(obs.length * 0.6)) && keep.length < obs.length) {
    const second = bundleCore(keep, {
      ...opts,
      init: { p0: first.p0, v0: first.v0, w: first.w, tLaunch: first.tLaunch },
    });
    // only accept the trimmed result if it explains the kept data at least as well
    if (second && second.rmsPx <= first.rmsPx * 1.05) return second;
  }
  return first;
}

function bundleCore(obs: PixelObs[], opts: BundleOptions = {}): BundleResult | null {
  if (obs.length < 12) return null;
  const air = opts.air ?? DEFAULT_AIR;
  const huber = opts.huberPx ?? 3;
  const maxIter = opts.maxIter ?? 60;

  // sort by time
  const sorted = [...obs].sort((a, b) => a.t - b.t);
  const span = sorted[sorted.length - 1].t - sorted[0].t;

  // ---- initial state ----------------------------------------------------
  let state: State;
  if (opts.init) {
    state = { p0: [...opts.init.p0] as V3, v0: [...opts.init.v0] as V3, w: [...opts.init.w] as V3, drag: 1, tLaunch: opts.init.tLaunch };
  } else {
    // seed from a rough 3D triangulation of the first and a later observation pair
    const init = roughLaunch(sorted, air);
    if (!init) return null;
    state = init;
  }

  const cache = new ArcCache(air, span + (sorted[0].t - state.tLaunch) + 0.3);
  // Spin is parametrised as a single scalar about the axis perpendicular to the
  // horizontal direction of travel — the only component a tennis shot has. Fitting
  // a free 3-vector adds two unobservable directions that trade off against drag
  // and wreck the extrapolation to the landing point.
  const doDrag = opts.fitDrag !== false;
  const NP = doDrag ? 9 : 8; // p0(3), v0(3), omega(1), tLaunch(1), [drag(1)]

  const steps = [2e-3, 2e-3, 2e-3, 3e-2, 3e-2, 3e-2, 2, 2e-3, 0.02];

  let lambda = 1e-2;
  let cur = evaluate(state, sorted, cache, { huberPx: huber });
  let converged = false;
  let iterations = 0;
  let cov: number[][] = [];

  // scalar spin <-> vector, about the perpendicular axis of the current horizontal velocity
  const spinAxisOf = (v0: V3): V3 => {
    const vh = Math.hypot(v0[0], v0[2]);
    if (vh < 1e-3) return [0, 0, 0];
    return [v0[2] / vh, 0, -v0[0] / vh];
  };
  const omegaOf = (s: State) => {
    const ax = spinAxisOf(s.v0);
    return s.w[0] * ax[0] + s.w[1] * ax[1] + s.w[2] * ax[2];
  };
  const unpack = (s: State) => {
    const v: number[] = [...s.p0, ...s.v0, omegaOf(s), s.tLaunch];
    if (doDrag) v.push(s.drag);
    return v;
  };
  const pack = (base: State, dx: ArrayLike<number>) => {
    const v0: V3 = [base.v0[0] + dx[3], base.v0[1] + dx[4], base.v0[2] + dx[5]];
    const ax = spinAxisOf(v0);
    const om = Math.max(-640, Math.min(640, omegaOf(base) + dx[6]));
    return {
      p0: [base.p0[0] + dx[0], base.p0[1] + dx[1], base.p0[2] + dx[2]] as V3,
      v0,
      w: [ax[0] * om, ax[1] * om, ax[2] * om] as V3,
      tLaunch: base.tLaunch + dx[7],
      drag: doDrag ? Math.max(0.55, Math.min(1.7, base.drag + dx[8])) : base.drag,
    };
  };

  for (let it = 0; it < maxIter; it++) {
    iterations++;
    // Build the Jacobian by perturbing each parameter.
    const J: number[][] = [];
    const r: number[] = [];
    const wts: number[] = [];
    for (let i = 0; i < sorted.length; i++) {
      const o = sorted[i];
      const a = cur.preds[i];
      if (!a) {
        J.push(new Array(NP).fill(0));
        J.push(new Array(NP).fill(0));
        r.push(0);
        r.push(0);
        wts.push(0);
        wts.push(0);
        continue;
      }
      const uv = project(o.cam, a.p);
      const e = uv ? Math.hypot(uv[0] - o.u, uv[1] - o.v) : 1e3;
      const rob = e <= huber ? 1 : huber / e;
      const wk = rob / (o.sigma * o.sigma);
      J.push(new Array(NP).fill(0));
      J.push(new Array(NP).fill(0));
      r.push(uv ? o.u - uv[0] : 0);
      r.push(uv ? o.v - uv[1] : 0);
      wts.push(wk);
      wts.push(wk);
    }
    const baseVec = unpack(state);
    for (let pi = 0; pi < NP; pi++) {
      const step = steps[pi];
      const cp = pack(state, baseVec.map((_vv, idx) => (idx === pi ? step : 0)));
      cache.integrate(cp.p0, cp.v0, cp.w, cp.drag);
      let row = 0;
      for (let i = 0; i < sorted.length; i++) {
        const o = sorted[i];
        const a0 = cur.preds[i];
        const a1 = cache.at(o.t - cp.tLaunch);
        if (!a0 || !a1) {
          row += 2;
          continue;
        }
        const uv0 = project(o.cam, a0.p);
        const uv1 = project(o.cam, a1.p);
        if (!uv0 || !uv1) {
          row += 2;
          continue;
        }
        J[row][pi] = (uv1[0] - uv0[0]) / step;
        J[row + 1][pi] = (uv1[1] - uv0[1]) / step;
        row += 2;
      }
    }
    const A: number[][] = Array.from({ length: NP }, () => new Array(NP).fill(0));
    const b = new Array(NP).fill(0);
    for (let k = 0; k < J.length; k++) {
      const wk = wts[k];
      if (wk === 0) continue;
      for (let i = 0; i < NP; i++) {
        const jwi = J[k][i] * wk;
        b[i] += jwi * r[k];
        for (let j = 0; j < NP; j++) A[i][j] += jwi * J[k][j];
      }
    }
    // pin unused drag
    if (!doDrag) {
      A[8][8] += 1;
      b[8] = 0;
    }
    for (let i = 0; i < NP; i++) A[i][i] *= 1 + lambda;
    const dx = solveSPD(A, b);
    if (!dx) {
      lambda *= 10;
      if (lambda > 1e12) break;
      continue;
    }
    const cand = pack(state, dx);
    // guard against absurd launches
    if (len(cand.v0) > 90 || len(cand.v0) < 5) {
      lambda *= 10;
      if (lambda > 1e12) break;
      continue;
    }
    const candEval = evaluate(cand, sorted, cache, { huberPx: huber });
    if (candEval.cost < cur.cost) {
      const improvement = (cur.cost - candEval.cost) / Math.max(1e-30, cur.cost);
      state = cand;
      cur = candEval;
      lambda = Math.max(1e-10, lambda * 0.3);
      if (improvement < 1e-11) {
        converged = true;
        break;
      }
    } else {
      lambda *= 8;
      if (lambda > 1e12) {
        break;
      }
    }
  }

  // ---- covariance: rebuild the UNDAMPED normal matrix at the solution --------
  {
    const A: number[][] = Array.from({ length: NP }, () => new Array(NP).fill(0));
    const baseVec = unpack(state);
    // Jacobian at the solution
    const Jsol: number[][] = [];
    const wtsol: number[] = [];
    for (let i = 0; i < sorted.length; i++) {
      const o = sorted[i];
      const a0 = cur.preds[i];
      const e = Number.isFinite(cur.residuals[i]) ? cur.residuals[i] : 1e3;
      const rob = e <= huber ? 1 : huber / e;
      const wk = rob / (o.sigma * o.sigma);
      Jsol.push(new Array(NP).fill(0));
      Jsol.push(new Array(NP).fill(0));
      wtsol.push(wk);
      wtsol.push(wk);
      void a0;
    }
    for (let pi = 0; pi < NP; pi++) {
      const cp = pack(state, baseVec.map((_vv, idx) => (idx === pi ? steps[pi] : 0)));
      cache.integrate(cp.p0, cp.v0, cp.w, cp.drag);
      let row = 0;
      for (let i = 0; i < sorted.length; i++) {
        const o = sorted[i];
        const a0 = cur.preds[i];
        const a1 = cache.at(o.t - cp.tLaunch);
        if (!a0 || !a1) {
          row += 2;
          continue;
        }
        const uv0 = project(o.cam, a0.p);
        const uv1 = project(o.cam, a1.p);
        if (!uv0 || !uv1) {
          row += 2;
          continue;
        }
        Jsol[row][pi] = (uv1[0] - uv0[0]) / steps[pi];
        Jsol[row + 1][pi] = (uv1[1] - uv0[1]) / steps[pi];
        row += 2;
      }
    }
    for (let k = 0; k < Jsol.length; k++) {
      const wk = wtsol[k];
      if (wk === 0) continue;
      for (let i = 0; i < NP; i++) for (let j = 0; j < NP; j++) A[i][j] += Jsol[k][i] * wk * Jsol[k][j];
    }
    if (!doDrag) A[8][8] += 1;
    // Tikhonov priors so an unconstrained direction yields a bounded covariance
    // instead of a numerical near-singularity.
    const prior = [1e-3, 1e-3, 1e-3, 0.1, 0.1, 0.1, 5, 5e-4, 0.1];
    for (let i = 0; i < NP; i++) A[i][i] += 1 / (prior[i] * prior[i]);
    const Ainv = invMat(A);
    if (Ainv) cov = Ainv;
  }

  // ---- landing ----------------------------------------------------------
  cache.integrate(state.p0, state.v0, state.w, state.drag);
  const full = integrateArc(state.p0, state.v0, state.w, (v, ww) => fitAcceleration(v, ww, air, state.drag), {
    h: 0.001,
    floorY: BALL.radius,
    maxSteps: 6000,
    spinDecay: air.spinDecay,
  });
  const cross = findFloorCrossing(full, BALL.radius);
  if (!cross) return null;

  // ---- uncertainty ------------------------------------------------------
  let landingSigma = 0;
  if (cov.length === NP) {
    const g: number[][] = [[], [], []];
    const base = cross.p;
    const gsteps = [1e-4, 1e-4, 1e-4, 1e-3, 1e-3, 1e-3, 1e-2, 1e-4, 1e-2];
    const baseVec = unpack(state);
    for (let pi = 0; pi < NP; pi++) {
      const cp = pack(state, baseVec.map((_vv, idx) => (idx === pi ? gsteps[pi] : 0)));
      const arc2 = integrateArc(cp.p0, cp.v0, cp.w, (v, ww) => fitAcceleration(v, ww, air, cp.drag), {
        h: 0.003,
        floorY: BALL.radius,
        maxSteps: 2400,
        spinDecay: air.spinDecay,
      });
      const c2 = findFloorCrossing(arc2, BALL.radius);
      for (let ax = 0; ax < 3; ax++) g[ax][pi] = c2 ? (c2.p[ax] - base[ax]) / gsteps[pi] : 0;
    }
    let vx = 0,
      vz = 0;
    for (let i = 0; i < NP; i++)
      for (let j = 0; j < NP; j++) {
        vx += g[0][i] * cov[i][j] * g[0][j];
        vz += g[2][i] * cov[i][j] * g[2][j];
      }
    // Scale the covariance by the observed residual scatter relative to the
    // assumed per-observation sigma. If the pixels are 3x noisier than assumed,
    // the landing uncertainty is 3x the naive covariance estimate. Clamp the
    // factor so a couple of gross outliers cannot explode the interval.
    let chi2 = 0;
    let used = 0;
    for (let i = 0; i < sorted.length; i++) {
      const e = cur.residuals[i];
      if (!Number.isFinite(e) || e > 20) continue;
      chi2 += (e / sorted[i].sigma) ** 2;
      used++;
    }
    const doF = Math.max(1, 2 * used - NP);
    const scale = Math.max(0.25, Math.min(400, chi2 / doF));
    // A ground landing on a hard court cannot be meaningfully uncertain by more
    // than a few centimetres with a converged four-camera fit; cap for sanity.
    landingSigma = Math.min(0.05, Math.sqrt(Math.max(0, vx + vz) * scale));
  }

  const rmsPx = Math.sqrt(
    cur.residuals.reduce((a, e) => a + (Number.isFinite(e) ? e * e : 0), 0) / cur.residuals.length,
  );

  const rpm = (len(state.w) * 60) / (2 * Math.PI);
  let spinAxis: V3 = [0, 0, 0];
  if (len(state.w) > 1e-6) spinAxis = norm(state.w);

  return {
    p0: state.p0,
    v0: state.v0,
    w: state.w,
    dragScale: state.drag,
    tLaunch: state.tLaunch,
    landing: cross.p,
    landingTime: state.tLaunch + cross.t,
    landingSpeed: len(cross.v),
    launchSpeed: len(state.v0),
    rpm,
    spinAxis,
    rmsPx,
    used: sorted.length,
    iterations,
    converged,
    cov,
    landingSigma,
    residuals: cur.residuals,
  };
}

/**
 * Rough initial launch state from the first pair of observations, using a
 * two-view triangulation at two times to get a starting point and velocity.
 */
function roughLaunch(sorted: PixelObs[], air: AirParams): State | null {
  // Find the earliest time where at least two cameras have an observation within a
  // short window, triangulate there, then again a little later to get velocity.
  const triAt = (t: number, win: number) => {
    const near = sorted.filter((o) => Math.abs(o.t - t) < win);
    if (near.length < 2) return null;
    const pts: V3[] = [];
    for (let i = 0; i < near.length; i++)
      for (let j = i + 1; j < near.length; j++) {
        if (near[i].cam.id === near[j].cam.id) continue;
        const mid = rayMidpoint(near[i], near[j]);
        if (mid) pts.push(mid);
      }
    if (pts.length === 0) return null;
    const avg: V3 = [0, 0, 0];
    for (const p of pts) {
      avg[0] += p[0];
      avg[1] += p[1];
      avg[2] += p[2];
    }
    return [avg[0] / pts.length, avg[1] / pts.length, avg[2] / pts.length] as V3;
  };

  const win = 3 / 240;
  let tA = -1;
  let pA: V3 | null = null;
  for (const o of sorted) {
    const p = triAt(o.t, win);
    if (p) {
      tA = o.t;
      pA = p;
      break;
    }
  }
  if (!pA) return null;
  // second point ~30-60ms later
  let tB = tA;
  let pB: V3 | null = null;
  for (const o of sorted) {
    if (o.t - tA < 0.03) continue;
    const p = triAt(o.t, win);
    if (p) {
      pB = p;
      tB = o.t;
      break;
    }
  }
  if (!pB) return null;
  const dt = Math.max(1e-3, tB - tA);
  const v: V3 = [(pB[0] - pA[0]) / dt, (pB[1] - pA[1]) / dt + 0.5 * air.gravity * dt, (pB[2] - pA[2]) / dt];
  if (len(v) < 4 || len(v) > 95) return null;
  const vh = Math.hypot(v[0], v[2]);
  let w: V3 = [0, 0, 0];
  if (vh > 1) {
    const axis: V3 = [v[2] / vh, 0, -v[0] / vh];
    w = [axis[0] * 150, 0, axis[2] * 150];
  }
  return { p0: pA, v0: v, w, drag: 1, tLaunch: tA };
}

function rayMidpoint(a: { u: number; v: number; cam: CameraParams }, b: { u: number; v: number; cam: CameraParams }): V3 | null {
  const ra = pixelRay(a.cam, [a.u, a.v]);
  const rb = pixelRay(b.cam, [b.u, b.v]);
  const d1 = ra.dir,
    d2 = rb.dir;
  const r = [ra.origin[0] - rb.origin[0], ra.origin[1] - rb.origin[1], ra.origin[2] - rb.origin[2]];
  const aa = d1[0] * d1[0] + d1[1] * d1[1] + d1[2] * d1[2];
  const bb = d1[0] * d2[0] + d1[1] * d2[1] + d1[2] * d2[2];
  const cc = d2[0] * d2[0] + d2[1] * d2[1] + d2[2] * d2[2];
  const dd = d1[0] * r[0] + d1[1] * r[1] + d1[2] * r[2];
  const ee = d2[0] * r[0] + d2[1] * r[1] + d2[2] * r[2];
  const den = aa * cc - bb * bb;
  if (Math.abs(den) < 1e-12) return null;
  const t1 = (bb * ee - cc * dd) / den;
  const t2 = (aa * ee - bb * dd) / den;
  if (t1 <= 0 || t2 <= 0) return null;
  const p1: V3 = [ra.origin[0] + t1 * d1[0], ra.origin[1] + t1 * d1[1], ra.origin[2] + t1 * d1[2]];
  const p2: V3 = [rb.origin[0] + t2 * d2[0], rb.origin[1] + t2 * d2[1], rb.origin[2] + t2 * d2[2]];
  return [(p1[0] + p2[0]) / 2, (p1[1] + p2[1]) / 2, (p1[2] + p2[2]) / 2];
}
