/**
 * Trajectory fitting.
 *
 * Given the triangulated 3D samples of a shot, recover the launch state
 * (p0, v0, w0) of the physical model and, crucially, the exact ground-contact
 * point. The landing point comes from integrating the fitted arc until it
 * crosses y = ball radius, not from the noisy last triangulated sample. That is
 * what gets us from centimetre triangulation noise down to millimetre landing
 * accuracy: the whole arc (dozens of samples) constrains six launch parameters.
 *
 * Parameterisation: 9 params [p0(3), v0(3), w(3)] plus a drag scale, fitted with
 * Levenberg-Marquardt, robust weights, and an optional bounce-segment split.
 */
import type { V3 } from './vec.ts';
import { add, dist3, len, norm, scale, sub } from './vec.ts';
import type { AirParams } from './physics.ts';
import { BALL, DEFAULT_AIR, findFloorCrossing, fitAcceleration, integrateArc } from './physics.ts';
import { solveSPD, invMat } from './linalg.ts';

export interface FitSample {
  t: number;
  p: V3;
  /** 1-sigma position uncertainty (m); used for weighting */
  sigma: number;
  /** optional per-sample weight multiplier (e.g. low-conf detections) */
  conf?: number;
}

export interface FitResult {
  p0: V3;
  v0: V3;
  w: V3;
  dragScale: number;
  /** landing point: centre of the ball at ground contact */
  landing: V3;
  /** time of landing relative to the first sample's t */
  landingTime: number;
  rmsM: number;
  maxM: number;
  /** speed at launch, m/s */
  launchSpeed: number;
  /** speed at ground contact, m/s */
  landingSpeed: number;
  /** spin magnitude, rpm */
  rpm: number;
  spinAxis: V3;
  /** per-sample residuals at the fitted arc (m) */
  residuals: number[];
  converged: boolean;
  iterations: number;
  /** covariance of the 9 launch parameters (3x3 blocks not split out) */
  cov: number[][];
  /** 1-sigma of the landing point (m), propagated */
  landingSigma: number;
}

/** Integrate and interpolate the arc at an absolute sample time. */
function arcAt(
  p0: V3,
  v0: V3,
  w0: V3,
  dragScale: number,
  air: AirParams,
  t0: number,
  tQuery: number,
): { p: V3; v: V3 } | null {
  const dt = tQuery - t0;
  if (dt < 0) return null;
  const arc = integrateArc(p0, v0, w0, (v, w) => fitAcceleration(v, w, air, dragScale), {
    h: 0.002,
    maxSteps: 2000,
    spinDecay: air.spinDecay,
  });
  // find bracketing samples
  const n = arc.length;
  if (dt > arc[n - 1].t) {
    // extrapolate with constant velocity from the end
    const last = arc[n - 1];
    const extra = dt - last.t;
    return { p: add(last.p, scale(last.v, extra)), v: last.v };
  }
  let lo = 0,
    hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (arc[mid].t < dt) lo = mid;
    else hi = mid;
  }
  const a = arc[lo],
    b = arc[hi];
  const f = (dt - a.t) / Math.max(1e-9, b.t - a.t);
  return {
    p: [a.p[0] + f * (b.p[0] - a.p[0]), a.p[1] + f * (b.p[1] - a.p[1]), a.p[2] + f * (b.p[2] - a.p[2])],
    v: [a.v[0] + f * (b.v[0] - a.v[0]), a.v[1] + f * (b.v[1] - a.v[1]), a.v[2] + f * (b.v[2] - a.v[2])],
  };
}

/** Cheap arc evaluation used inside the optimiser: shorter horizon, coarser step. */
function arcBatch(
  p0: V3,
  v0: V3,
  w0: V3,
  dragScale: number,
  air: AirParams,
  times: number[],
): { p: V3; v: V3 }[] {
  const tMax = times.length ? Math.max(...times) : 0;
  const h = Math.min(0.004, Math.max(0.001, tMax / 600));
  const arc = integrateArc(p0, v0, w0, (v, w) => fitAcceleration(v, w, air, dragScale), {
    h,
    maxSteps: Math.ceil(tMax / h) + 20,
    spinDecay: air.spinDecay,
  });
  const out: { p: V3; v: V3 }[] = [];
  let j = 0;
  for (const tq of times) {
    while (j < arc.length - 2 && arc[j + 1].t < tq) j++;
    const a = arc[j],
      b = arc[Math.min(j + 1, arc.length - 1)];
    if (tq > arc[arc.length - 1].t) {
      const last = arc[arc.length - 1];
      const extra = tq - last.t;
      out.push({ p: add(last.p, scale(last.v, extra)), v: last.v });
      continue;
    }
    const f = (tq - a.t) / Math.max(1e-12, b.t - a.t);
    out.push({
      p: [a.p[0] + f * (b.p[0] - a.p[0]), a.p[1] + f * (b.p[1] - a.p[1]), a.p[2] + f * (b.p[2] - a.p[2])],
      v: [a.v[0] + f * (b.v[0] - a.v[0]), a.v[1] + f * (b.v[1] - a.v[1]), a.v[2] + f * (b.v[2] - a.v[2])],
    });
  }
  return out;
}

/** Land the arc on the ground plane (y = ball radius). */
function landArc(
  p0: V3,
  v0: V3,
  w0: V3,
  dragScale: number,
  air: AirParams,
): { p: V3; t: number; v: V3 } | null {
  const arc = integrateArc(p0, v0, w0, (v, w) => fitAcceleration(v, w, air, dragScale), {
    h: 0.001,
    maxSteps: 6000,
    floorY: BALL.radius,
    spinDecay: air.spinDecay,
  });
  const cross = findFloorCrossing(arc, BALL.radius);
  if (!cross) return null;
  return { p: cross.p, t: cross.t, v: cross.v };
}

function costOf(samples: FitSample[], preds: { p: V3 }[], sigma: number, huber: number): number {
  let c = 0;
  for (let i = 0; i < samples.length; i++) {
    const d = dist3(samples[i].p, preds[i].p);
    const w = 1 / Math.max(1e-6, samples[i].sigma * samples[i].sigma + sigma * sigma);
    // Proper Huber loss: quadratic inside the threshold, linear outside. It must
    // stay monotone in d — clamping to a constant (which made the cost flat and
    // zeroed the gradient once every residual exceeded the threshold) is wrong.
    const loss = d <= huber ? d * d : huber * (2 * d - huber);
    c += w * loss * (samples[i].conf ?? 1);
  }
  return c;
}

export interface FitOptions {
  air?: AirParams;
  /** process noise added to the sample sigmas (m) */
  sigma?: number;
  huberM?: number;
  maxIter?: number;
  /** search the drag scale on a small grid; default true */
  fitDrag?: boolean;
  /** initial guess; if absent, derived from the first two samples */
  init?: { p0: V3; v0: V3; w: V3 };
}

/**
 * Estimate the spin vector from the discrepancy between the observed vertical
 * curvature and what gravity + drag alone would produce.
 *
 * Magnus acceleration is a_m = km (w x v). For a tennis shot the spin axis is
 * perpendicular to the direction of travel (topspin / backspin), so we only need
 * one scalar. Taking the horizontal travel direction t̂ = (vx,vz)/|vxz| and the
 * axis a = up x t̂ (so that positive omega is topspin, i.e. downward force):
 *
 *   a_m.y = -km * omega * |v_horizontal|
 *
 * We regress the measured vertical acceleration excess onto -km|v_h| and clamp to
 * a plausible spin. Estimating a full 3-vector here is ill-conditioned — over a
 * single flight the two horizontal components of the Magnus force are almost
 * collinear, so the 2x2 normal matrix is numerically singular and the solve is
 * meaningless. The scalar form is both stable and physically correct.
 *
 * Acceleration is measured by a local quadratic fit over a 5-sample window, not
 * raw second differences, to keep 4 ms sampling noise from swamping the signal.
 */
function estimateSpinFromCurvature(samples: FitSample[], air: AirParams): V3 {
  const n = samples.length;
  if (n < 8) return [0, 0, 0];
  const km = (0.5 * 1.204 * BALL.area * BALL.radius * air.clScale) / BALL.mass;
  const kd = (0.5 * 1.204 * air.cd * BALL.area) / BALL.mass;

  // mean horizontal travel direction
  const dv = sub(samples[n - 1].p, samples[0].p);
  const hmag = Math.hypot(dv[0], dv[2]);
  if (hmag < 1e-6) return [0, 0, 0];
  const tHat: V3 = [dv[0] / hmag, 0, dv[2] / hmag];
  // axis = up x tHat  => positive spin about it points the top of the ball forward
  const axis: V3 = [tHat[2], 0, -tHat[0]];

  let sbb = 0;
  let sby = 0;
  let count = 0;
  const halfW = 2;
  for (let i = halfW; i < n - halfW; i++) {
    // local quadratic fit of y(t) over the window
    const A = [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ];
    const by = [0, 0, 0];
    const bx = [0, 0, 0];
    const bz = [0, 0, 0];
    for (let k = -halfW; k <= halfW; k++) {
      const s = samples[i + k].t - samples[i].t;
      const p = [1, s, s * s];
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 3; c++) A[r][c] += p[r] * p[c];
        by[r] += p[r] * samples[i + k].p[1];
        bx[r] += p[r] * samples[i + k].p[0];
        bz[r] += p[r] * samples[i + k].p[2];
      }
    }
    const sy = solveSmall3(A, by);
    const sx = solveSmall3(A, bx);
    const sz = solveSmall3(A, bz);
    if (!sy || !sx || !sz) continue;
    // second derivative = 2*c2
    const ay = 2 * sy[2];
    const v: V3 = [sx[1], sy[1], sz[1]];
    const speed = Math.hypot(v[0], v[1], v[2]);
    const vh = Math.hypot(v[0], v[2]);
    if (vh < 1) continue;
    const aModelY = -kd * speed * v[1] - air.gravity;
    const excess = ay - aModelY;
    const b = -km * vh; // d(a_m.y)/d(omega)
    sbb += b * b;
    sby += b * excess;
    count++;
  }
  if (count < 4 || sbb < 1e-12) return [0, 0, 0];
  let omega = sby / sbb;
  const maxOmega = (6000 * 2 * Math.PI) / 60;
  if (Math.abs(omega) > maxOmega) omega = Math.sign(omega) * maxOmega;
  if (!Number.isFinite(omega)) return [0, 0, 0];
  return scale(axis, omega);
}

/** Solve a 3x3 SP D system (small local quadratic fit). */
function solveSmall3(A: number[][], b: number[]): number[] | null {
  const sol = solveSPD(A, b);
  return sol;
}

/**
 * Fit one flight segment (from contact/hit to the bounce).
 */
export function fitTrajectory(samples: FitSample[], opts: FitOptions = {}): FitResult | null {
  if (samples.length < 3) return null;
  const air = opts.air ?? DEFAULT_AIR;
  const sigma = opts.sigma ?? 0.003;
  const huber = opts.huberM ?? 0.02;
  const maxIter = opts.maxIter ?? 40;

  const t0 = samples[0].t;
  const times = samples.map((s) => s.t - t0);

  // --- initial guess ------------------------------------------------------
  let p0: V3;
  let v0: V3;
  let w0: V3;
  if (opts.init) {
    ({ p0, v0, w: w0 } = opts.init);
  } else {
    // finite differences over the first few samples, robust to a noisy first point
    const k = Math.min(samples.length - 1, 4);
    const a = samples[0],
      b = samples[k];
    const dt = Math.max(1e-3, b.t - a.t);
    p0 = [...a.p];
    v0 = scale(sub(b.p, a.p), 1 / dt);
    // gravity correction: the chord averages out gravity, so add g*dt/2 to vy
    v0 = [v0[0], v0[1] + 0.5 * air.gravity * dt, v0[2]];
    // A flat (no-spin) fit leaves a systematic vertical bow that the optimiser
    // cannot escape: the spin Jacobian is near-orthogonal to the velocity one and
    // the LM step keeps choosing velocity. Seed the spin from the observed
    // curvature instead.
    w0 = estimateSpinFromCurvature(samples, air);
  }

  let dragScale = 1;

  // Joint Levenberg-Marquardt over 10 parameters: p0(3), v0(3), w(3), dragScale(1).
  // Fitting the drag scale continuously (rather than a 4-point line search) removes
  // the systematic bias from the generator's velocity-dependent Cd.
  const N = 10;
  const optimise = (init: { p0: V3; v0: V3; w: V3 }, initDrag: number, doDrag: boolean) => {
    let cur = { p0: [...init.p0] as V3, v0: [...init.v0] as V3, w: [...init.w] as V3, drag: initDrag };
    let preds = arcBatch(cur.p0, cur.v0, cur.w, cur.drag, air, times);
    let curCost = costOf(samples, preds, sigma, huber);
    let lambda = 1e-3;
    let iterations = 0;
    let converged = false;
    let cov: number[][] = [];
    // step sizes for numerical differentiation
    const baseStep = [0.002, 0.002, 0.002, 0.02, 0.02, 0.02, 1, 1, 1, 0.02];

    const applyDelta = (c: typeof cur, d: ArrayLike<number>) => ({
      p0: [c.p0[0] + d[0], c.p0[1] + d[1], c.p0[2] + d[2]] as V3,
      v0: [c.v0[0] + d[3], c.v0[1] + d[4], c.v0[2] + d[5]] as V3,
      w: [c.w[0] + (doDrag ? d[6] : 0), c.w[1] + (doDrag ? d[7] : 0), c.w[2] + (doDrag ? d[8] : 0)] as V3,
      drag: doDrag ? Math.max(0.6, Math.min(1.6, c.drag + d[9])) : c.drag,
    });
    const perturber = (c: typeof cur, pi: number) => {
      const step = baseStep[pi];
      const cp = { p0: [...c.p0] as V3, v0: [...c.v0] as V3, w: [...c.w] as V3, drag: c.drag };
      if (pi < 3) cp.p0[pi] += step;
      else if (pi < 6) cp.v0[pi - 3] += step;
      else if (pi < 9) cp.w[pi - 6] += step;
      else cp.drag = c.drag + step;
      return cp;
    };

    for (let it = 0; it < maxIter; it++) {
      iterations++;
      const J: number[][] = [];
      const r: number[] = [];
      const wts: number[] = [];
      for (let si = 0; si < samples.length; si++) {
        const sample = samples[si];
        const wgt = 1 / Math.max(1e-6, sample.sigma * sample.sigma + sigma * sigma);
        const res = sub(sample.p, preds[si].p);
        const d = len(res);
        const rob = d <= huber ? 1 : huber / d;
        for (let ax = 0; ax < 3; ax++) {
          J.push(new Array(N).fill(0));
          r.push(res[ax]);
          wts.push(wgt * rob * (sample.conf ?? 1));
        }
      }
      for (let pi = 0; pi < N; pi++) {
        if (pi >= 6 && pi < 9 && !doDrag) continue;
        if (pi === 9 && !doDrag) continue;
        const step = baseStep[pi];
        const cp = perturber(cur, pi);
        const pert = arcBatch(cp.p0, cp.v0, cp.w, cp.drag, air, times);
        let row = 0;
        for (let si = 0; si < samples.length; si++) {
          for (let ax = 0; ax < 3; ax++) {
            J[row + ax][pi] = (pert[si].p[ax] - preds[si].p[ax]) / step;
          }
          row += 3;
        }
      }
      const A: number[][] = Array.from({ length: N }, () => new Array(N).fill(0));
      const b = new Array(N).fill(0);
      for (let k = 0; k < J.length; k++) {
        const wk = wts[k];
        for (let i = 0; i < N; i++) {
          const jwi = J[k][i] * wk;
          if (jwi === 0) continue;
          b[i] += jwi * r[k];
          for (let j = 0; j < N; j++) A[i][j] += jwi * J[k][j];
        }
      }
      // pin unused params to zero step
      if (!doDrag) {
        for (let i = 6; i < 9; i++) {
          A[i][i] += 1;
          b[i] = 0;
        }
        A[9][9] += 1;
        b[9] = 0;
      }
      for (let i = 0; i < N; i++) A[i][i] *= 1 + lambda;
      const dx = solveSPD(A, b);
      if (!dx) {
        lambda *= 10;
        continue;
      }
      const trial = applyDelta(cur, dx);
      const trialPreds = arcBatch(trial.p0, trial.v0, trial.w, trial.drag, air, times);
      const trialCost = costOf(samples, trialPreds, sigma, huber);
      if (trialCost < curCost) {
        const improvement = (curCost - trialCost) / Math.max(1e-30, curCost);
        cur = trial;
        preds = trialPreds;
        curCost = trialCost;
        lambda = Math.max(1e-9, lambda * 0.3);
        const Ainv = invMat(A);
        if (Ainv) cov = Ainv;
        if (improvement < 1e-10) {
          converged = true;
          break;
        }
      } else {
        lambda *= 8;
        if (lambda > 1e9) {
          converged = true;
          break;
        }
      }
    }
    return { ...cur, preds, curCost, iterations, converged, cov };
  };

  const doDrag = opts.fitDrag !== false;
  let best = optimise({ p0, v0, w: w0 }, dragScale, doDrag);
  // If the joint fit left the drag scale at its clamp, retry with drag fixed.
  if (best.drag <= 0.601 || best.drag >= 1.599) {
    const fixed = optimise({ p0: best.p0, v0: best.v0, w: best.w }, Math.min(1.6, Math.max(0.6, best.drag)), false);
    if (fixed.curCost <= best.curCost * 1.001) best = { ...fixed, drag: best.drag };
  }
  dragScale = best.drag;
  const cur = { p0: best.p0, v0: best.v0, w: best.w };
  const { preds, cov } = best;

  // --- landing ------------------------------------------------------------
  const land = landArc(cur.p0, cur.v0, cur.w, dragScale, air);
  if (!land) return null;

  const residuals = samples.map((s, i) => dist3(s.p, preds[i].p));
  const rmsM = Math.sqrt(residuals.reduce((a, b) => a + b * b, 0) / residuals.length);
  const maxM = Math.max(...residuals);

  // Propagate the landing covariance numerically from the 10-parameter covariance
  // (p0, v0, w, dragScale). Also divide the result by the reduced chi-square when
  // the reported sigmas are inconsistent with the residuals, so the predicted
  // uncertainty stays honest when the per-sample sigmas are misestimated.
  let landingSigma = 0;
  const NP = cov.length;
  if (NP === 10) {
    const g: number[][] = [[], [], []]; // [axis][param]
    const base = land.p;
    const steps = [1e-4, 1e-4, 1e-4, 1e-3, 1e-3, 1e-3, 1e-2, 1e-2, 1e-2, 1e-2];
    for (let pi = 0; pi < 10; pi++) {
      const cp = { p0: [...cur.p0] as V3, v0: [...cur.v0] as V3, w: [...cur.w] as V3, drag: dragScale };
      const step = steps[pi];
      if (pi < 3) cp.p0[pi] += step;
      else if (pi < 6) cp.v0[pi - 3] += step;
      else if (pi < 9) cp.w[pi - 6] += step;
      else cp.drag += step;
      const l2 = landArc(cp.p0, cp.v0, cp.w, cp.drag, air);
      for (let ax = 0; ax < 3; ax++) g[ax][pi] = l2 ? (l2.p[ax] - base[ax]) / step : 0;
    }
    let vx = 0;
    let vz = 0;
    for (let i = 0; i < 10; i++)
      for (let j = 0; j < 10; j++) {
        vx += g[0][i] * cov[i][j] * g[0][j];
        vz += g[2][i] * cov[i][j] * g[2][j];
      }
    // scale by the reduced chi-square (doF = 3*N - solved params)
    const doF = Math.max(1, samples.length * 3 - (opts.fitDrag === false ? 9 : 10));
    const chi2 = samples.reduce((acc, s, i) => {
      const wgt = 1 / Math.max(1e-6, s.sigma * s.sigma + sigma * sigma);
      return acc + wgt * residuals[i] * residuals[i];
    }, 0);
    const scale = Math.max(1e-6, chi2 / doF);
    landingSigma = Math.sqrt(Math.max(0, vx + vz) * scale);
  }

  const rpm = (len(cur.w) * 60) / (2 * Math.PI);
  let spinAxis: V3 = [0, 0, 0];
  if (len(cur.w) > 1e-6) spinAxis = norm(cur.w);

  return {
    p0: cur.p0,
    v0: cur.v0,
    w: cur.w,
    dragScale,
    landing: land.p,
    landingTime: land.t,
    rmsM,
    maxM,
    launchSpeed: len(cur.v0),
    landingSpeed: len(land.v),
    rpm,
    spinAxis,
    residuals,
    converged: best.converged,
    iterations: best.iterations,
    cov,
    landingSigma,
  };
}

export { arcAt, landArc };
