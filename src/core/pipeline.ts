/**
 * The reconstruction pipeline. This is the code the Web Worker runs.
 *
 *   tracks  ->  time alignment  ->  frame sync  ->  triangulate  ->  segment
 *           ->  fit each flight  ->  land on the ground plane  ->  judge in/out
 *
 * Everything here is pure and side effect free so the Node evaluation harness and
 * the browser worker share exactly the same code.
 */
import type { CameraParams } from './camera.ts';
import { project, pixelRay } from './camera.ts';
import type { V3 } from './vec.ts';
import { triangulateRobust, type Observation } from './triangulate.ts';
import { COURT, judgeLanding, judgeServiceBox } from './court.ts';
import { fitTrajectory, type FitSample } from './fit.ts';
import { bundleFit, type PixelObs } from './bundle.ts';
import { BALL } from './physics.ts';
import { quantile } from './linalg.ts';
import type {
  BounceEvent,
  CameraCalibration,
  HitEvent,
  Point3D,
  Rally,
  SessionData,
  Shot,
  ShotType,
  SpinType,
  Track2D,
} from '../app/types.ts';

export interface PipelineOptions {
  verbose?: boolean;
  /** override camera poses (e.g. after manual calibration) */
  cameras?: CameraParams[];
  /** pixel sigma assumed for weighting */
  pixelSigma?: number;
  /** minimum cameras required for a 3D point */
  minViews?: number;
  /** temporal gate to associate detections across cameras (s) */
  syncWindow?: number;
  /** master grid spacing for frame sync (s) */
  frameDt?: number;
  /** override the estimated camera clock offsets (debugging / known calibration) */
  offsetsOverride?: number[];
  /** estimated landing sigma above which a shot is flagged 'low' */
  lowQualityMm?: number;
}

export interface PipelineResult {
  shots: Shot[];
  rallies: Rally[];
  points3d: Point3D[];
  calibrationRmsPx: number[];
  timings: Record<string, number>;
  diagnostics: {
    trackFrames: number[];
    filledFrames: number[];
    triangulated: number;
    dropped: number;
  };
}

// ---------------------------------------------------------------------------
// 1. Time alignment
// ---------------------------------------------------------------------------

/**
 * Estimate each camera's clock offset relative to camera 0 by cross-correlating
 * the per-frame "ball present" signals, then refine using the vertical motion
 * component (the ball's image v velocity is a smooth signal across views).
 *
 * We do not have a physical sync pulse, so we use the empirical observation that
 * in a fixed rig the ball's reconstructed trajectory must be continuous: the
 * offset that minimises the spread of triangulated speeds wins. That is
 * expensive, so in practice we cross-correlate the 2D presence signals and then
 * hand the residual to the frame matcher, which tolerates +-2 frames.
 */
export function estimateOffsets(tracks: Track2D[], searchS = 0.12, stepS = 1 / 240): number[] {
  if (tracks.length === 0) return [];
  // build presence signals on a common grid
  const tMin = Math.min(...tracks.map((t) => (t.points[0]?.t ?? 0)));
  const tMax = Math.max(...tracks.map((t) => (t.points[t.points.length - 1]?.t ?? 0)));
  const n = Math.ceil((tMax - tMin) / stepS) + 1;
  const signals = tracks.map((tr) => {
    const s = new Float32Array(n);
    // presence + vertical velocity magnitude, normalised
    for (let i = 0; i < tr.points.length; i++) {
      const p = tr.points[i];
      const idx = Math.round((p.t - tMin) / stepS);
      if (idx >= 0 && idx < n) s[idx] = p.conf;
    }
    return s;
  });

  const norm0 = normSignal(signals[0]);
  const offsets: number[] = [0];
  const maxLag = Math.round(searchS / stepS);
  for (let ci = 1; ci < signals.length; ci++) {
    const nc = normSignal(signals[ci]);
    let bestLag = 0;
    let bestScore = -Infinity;
    for (let lag = -maxLag; lag <= maxLag; lag++) {
      let dot = 0;
      for (let i = 0; i < n; i++) {
        const j = i + lag;
        if (j < 0 || j >= n) continue;
        dot += norm0[i] * nc[j];
      }
      if (dot > bestScore) {
        bestScore = dot;
        bestLag = lag;
      }
    }
    offsets.push(bestLag * stepS);
  }
  // camera 0 is the reference
  return offsets.map((o) => o - offsets[0]);
}

function normSignal(s: Float32Array): Float32Array {
  let m = 0,
    v = 0,
    c = 0;
  for (let i = 0; i < s.length; i++) {
    m += s[i];
    c++;
  }
  m /= Math.max(1, c);
  for (let i = 0; i < s.length; i++) {
    v += (s[i] - m) * (s[i] - m);
  }
  const sd = Math.sqrt(v / Math.max(1, c)) || 1;
  const out = new Float32Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = (s[i] - m) / sd;
  return out;
}

/**
 * Refine the relative camera clocks using pairwise ray consistency.
 *
 * For cameras 0 and i we sweep the relative offset and pick the value that
 * minimises the closest distance between the two rays raised at each master
 * time. Two rays describe the same instant only when they nearly meet, and at
 * 40 m/s a 1 ms offset already separates them by ~4 cm — so this is a sharp,
 * unambiguous objective.
 *
 * A joint four-camera reprojection objective is deliberately avoided: when every
 * camera watches the same flight, a common time shift slides all rays along
 * nearly the same direction, the residual valley is shallow, and the optimiser
 * drifts to a wrong-but-low-residual answer (observed empirically). Pairwise
 * ray distance has no such degeneracy for the *relative* offsets we need.
 */
export function refineOffsets(
  tracks: Track2D[],
  initial: number[],
  cams: CameraParams[],
  opts: { sampleFrames?: number } = {},
): number[] {
  const maxSampleFrames = opts.sampleFrames ?? 320;
  const offsets = initial.slice();
  if (tracks.length < 2) return offsets;

  const makeInterp = (ci: number, off: number) =>
    new TrackInterpolator(tracks[ci].points.map((p) => ({ t: p.t - off, u: p.u, v: p.v, conf: p.conf })));
  const interp0 = makeInterp(0, offsets[0]);

  for (let ci = 1; ci < tracks.length; ci++) {
    const interpI = makeInterp(ci, offsets[ci]);
    const tMin = Math.max(interp0.start, interpI.start);
    const tMax = Math.min(interp0.end, interpI.end);
    if (!(tMax > tMin)) continue;
    const nSamples = Math.min(maxSampleFrames, 500);
    const times: number[] = [];
    for (let i = 0; i < nSamples; i++) times.push(tMin + ((tMax - tMin) * (i + 0.5)) / nSamples);

    const score = (off: number): number => {
      const interpC = makeInterp(ci, off);
      const ds: number[] = [];
      for (const tq of times) {
        const a = interp0.eval(tq);
        const b = interpC.eval(tq);
        if (!a || !b) continue;
        const rayA = pixelRay(cams[0], [a.u, a.v]);
        const rayB = pixelRay(cams[ci], [b.u, b.v]);
        const d = rayDistance(rayA, rayB);
        if (Number.isFinite(d) && d < 1e8) ds.push(d);
      }
      if (ds.length < 10) return Infinity;
      ds.sort((x, y) => x - y);
      // trimmed mean of squared distances: smooth enough to interpolate to a
      // fraction of a millisecond, robust to the occasional bad detection
      const lo = Math.floor(ds.length * 0.1);
      const hi = Math.ceil(ds.length * 0.9);
      let acc = 0;
      for (let k = lo; k < hi; k++) acc += ds[k] * ds[k];
      return acc / Math.max(1, hi - lo);
    };

    let bestOff = offsets[ci];
    let bestScore = score(bestOff);
    for (const stepMs of [8, 4, 2, 1, 0.5, 0.2, 0.1]) {
      const step = stepMs / 1000;
      let improved = true;
      let passes = 0;
      while (improved && passes++ < 12) {
        improved = false;
        for (const s of [-2, -1, 1, 2]) {
          const cand = bestOff + s * step;
          const sc = score(cand);
          if (sc < bestScore - 1e-7) {
            bestScore = sc;
            bestOff = cand;
            improved = true;
          }
        }
      }
    }
    offsets[ci] = bestOff;
  }

  // Pairwise minima are only defined up to a common shift of the whole set: if
  // camera 0's own clock is wrong, every pairwise solution inherits the error.
  // Fix that by sliding ALL cameras together against an absolute reference — the
  // per-camera ray must also agree with the reconstructed trajectory's smoothness.
  // In practice the cheapest absolute anchor is the court: the flight's vertical
  // acceleration must be ~ -g. We estimate the common shift that makes the
  // triangulated points' second difference of y closest to gravity.
  const commonShift = estimateCommonShift(tracks, offsets, cams);
  return offsets.map((o) => o + commonShift);
}

/**
 * Estimate a common clock shift for all cameras by requiring the reconstructed
 * vertical acceleration to match gravity. A time error tau scales the apparent
 * second derivative by (1+tau/dt)^2, so this pins the absolute clock.
 */
function estimateCommonShift(tracks: Track2D[], offsets: number[], cams: CameraParams[]): number {
  const interps = tracks.map(
    (tr, ci) =>
      new TrackInterpolator(tr.points.map((p) => ({ t: p.t - (offsets[ci] ?? 0), u: p.u, v: p.v, conf: p.conf }))),
  );
  const tMin = Math.max(...interps.map((i) => i.start));
  const tMax = Math.min(...interps.map((i) => i.end));
  if (!(tMax > tMin)) return 0;
  const dt = 1 / 240;
  const n = Math.floor((tMax - tMin) / dt);
  // triangulate a dense sample of points
  const ys: number[] = [];
  const valid: boolean[] = [];
  for (let i = 0; i < n; i++) {
    const tq = tMin + i * dt;
    const obs: Observation[] = [];
    for (let ci = 0; ci < interps.length; ci++) {
      const r = interps[ci].eval(tq);
      if (r) obs.push({ cam: cams[ci], uv: [r.u, r.v] });
    }
    if (obs.length < 2) {
      ys.push(NaN);
      valid.push(false);
      continue;
    }
    const tri = triangulateRobust(obs, { pixelSigma: 1.3, rejectPx: 25 });
    ys.push(tri ? tri.p[1] : NaN);
    valid.push(!!tri);
  }
  // mean vertical acceleration over consecutive valid triples, only during free
  // flight (away from the bounce spike)
  const accels: number[] = [];
  for (let i = 1; i < ys.length - 1; i++) {
    if (!valid[i] || !valid[i - 1] || !valid[i + 1]) continue;
    const a = (ys[i + 1] - 2 * ys[i] + ys[i - 1]) / (dt * dt);
    if (Number.isFinite(a) && a > -20 && a < 0) accels.push(a);
  }
  if (accels.length < 20) return 0;
  accels.sort((x, y) => x - y);
  const medianAccel = accels[accels.length >> 1];
  // a = -g * (1+tau/dt)^2  => tau = dt*(sqrt(g/-a) - 1)
  const ratio = Math.sqrt(Math.max(1e-6, 9.80665 / Math.max(1e-6, -medianAccel)));
  const tau = dt * (ratio - 1);
  // only trust small corrections
  return Math.max(-0.02, Math.min(0.02, tau));
}

/** Closest distance between two rays (lines), or 1e9 if they diverge. */
function rayDistance(a: { origin: V3; dir: V3 }, b: { origin: V3; dir: V3 }): number {
  const d1 = a.dir,
    d2 = b.dir;
  const r = [a.origin[0] - b.origin[0], a.origin[1] - b.origin[1], a.origin[2] - b.origin[2]];
  const aa = d1[0] * d1[0] + d1[1] * d1[1] + d1[2] * d1[2];
  const bb = d1[0] * d2[0] + d1[1] * d2[1] + d1[2] * d2[2];
  const cc = d2[0] * d2[0] + d2[1] * d2[1] + d2[2] * d2[2];
  const dd = d1[0] * r[0] + d1[1] * r[1] + d1[2] * r[2];
  const ee = d2[0] * r[0] + d2[1] * r[1] + d2[2] * r[2];
  const denom = aa * cc - bb * bb;
  if (Math.abs(denom) < 1e-12) return 1e9;
  const t1 = (bb * ee - cc * dd) / denom;
  const t2 = (aa * ee - bb * dd) / denom;
  if (t1 <= 0 || t2 <= 0) return 1e9;
  const p1 = [a.origin[0] + t1 * d1[0], a.origin[1] + t1 * d1[1], a.origin[2] + t1 * d1[2]];
  const p2 = [b.origin[0] + t2 * d2[0], b.origin[1] + t2 * d2[1], b.origin[2] + t2 * d2[2]];
  return Math.hypot(p1[0] - p2[0], p1[1] - p2[1], p1[2] - p2[2]);
}

// ---------------------------------------------------------------------------
// Robust per-camera track interpolation (sub-frame sync + gap bridging)
// ---------------------------------------------------------------------------

/**
 * Robust local-quadratic interpolator for one camera's track.
 *
 * Pairing each camera's nearest frame is not good enough: the ball moves
 * ~0.25 m between 120 fps frames, so snapping expends a quarter-metre of error
 * per view and the errors do not cancel. Instead we smooth each camera's (t,u,v)
 * with a local quadratic weighted least-squares fit (Huber-reweighted, so false
 * detections drop out) and evaluate it at a common master time. Sub-frame
 * alignment then comes for free and short gaps are bridged by the same fit.
 */
export class TrackInterpolator {
  private ts: number[];
  private us: number[];
  private vs: number[];
  private cs: number[];

  constructor(points: { t: number; u: number; v: number; conf: number }[]) {
    const sorted = [...points].sort((a, b) => a.t - b.t);
    this.ts = sorted.map((p) => p.t);
    this.us = sorted.map((p) => p.u);
    this.vs = sorted.map((p) => p.v);
    this.cs = sorted.map((p) => Math.max(0.05, p.conf));
  }

  get start() {
    return this.ts[0] ?? Infinity;
  }
  get end() {
    return this.ts[this.ts.length - 1] ?? -Infinity;
  }

  eval(t: number, halfWindow = 0.045, maxGap = 0.09): { u: number; v: number } | null {
    const n = this.ts.length;
    if (n === 0) return null;
    // Never EXTRAPOLATE: outside the observed span the ball's position is unknown
    // and a quadratic will happily fly off-screen. Only interpolate between
    // samples that actually bracket the query time.
    if (t < this.ts[0] || t > this.ts[n - 1]) return null;
    let lo = 0,
      hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (this.ts[mid] < t) lo = mid;
      else hi = mid;
    }
    // require a sample reasonably close on BOTH sides: a wide gap cannot be
    // bridged by a local fit, no matter how many samples sit further away.
    if (t - this.ts[lo] > maxGap || this.ts[hi] - t > maxGap) return null;

    let a = lo;
    while (a > 0 && this.ts[a - 1] >= t - halfWindow) a--;
    let b = hi;
    while (b < n - 1 && this.ts[b + 1] <= t + halfWindow) b++;
    if (b - a < 2) return null;

    const w = new Array(b - a + 1).fill(1);
    let cu = 0,
      cv = 0;
    for (let pass = 0; pass < 2; pass++) {
      const A = [
        [0, 0, 0],
        [0, 0, 0],
        [0, 0, 0],
      ];
      const bu = [0, 0, 0];
      const bv = [0, 0, 0];
      let wsum = 0;
      for (let i = a; i <= b; i++) {
        const s = this.ts[i] - t;
        const wi = w[i - a] * this.cs[i];
        const p = [1, s, s * s];
        for (let r = 0; r < 3; r++) {
          for (let c = 0; c < 3; c++) A[r][c] += wi * p[r] * p[c];
          bu[r] += wi * p[r] * this.us[i];
          bv[r] += wi * p[r] * this.vs[i];
        }
        wsum += wi;
      }
      if (wsum < 1e-9) return null;
      const su = solve3(A, bu);
      const sv = solve3(A, bv);
      if (!su || !sv) return null;
      cu = su[0];
      cv = sv[0];
      if (pass === 0) {
        const resU: number[] = [];
        const resV: number[] = [];
        for (let i = a; i <= b; i++) {
          const s = this.ts[i] - t;
          resU.push(Math.abs(this.us[i] - (su[0] + su[1] * s + su[2] * s * s)));
          resV.push(Math.abs(this.vs[i] - (sv[0] + sv[1] * s + sv[2] * s * s)));
        }
        const medU = median(resU);
        const medV = median(resV);
        const k = 3.0;
        for (let i = a; i <= b; i++) {
          const ru = resU[i - a] / Math.max(1e-3, k * medU);
          const rv = resV[i - a] / Math.max(1e-3, k * medV);
          w[i - a] = ru <= 1 && rv <= 1 ? 1 : 1 / Math.max(ru, rv) ** 2;
        }
      }
    }
    return { u: cu, v: cv };
  }
}

function solve3(A: number[][], b: number[]): number[] | null {
  const M = [0, 1, 2].map((i) => [...A[i], b[i]]);
  for (let c = 0; c < 3; c++) {
    let piv = c;
    for (let r = c + 1; r < 3; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    if (Math.abs(M[piv][c]) < 1e-14) return null;
    [M[c], M[piv]] = [M[piv], M[c]];
    for (let r = 0; r < 3; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      if (f === 0) continue;
      for (let j = c; j < 4; j++) M[r][j] -= f * M[c][j];
    }
  }
  return [M[0][3] / M[0][0], M[1][3] / M[1][1], M[2][3] / M[2][2]];
}

function median(a: number[]): number {
  if (a.length === 0) return 0;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export interface SyncedFrame {
  t: number;
  det: ({ t: number; u: number; v: number; conf: number; frame: number } | null)[];
  point?: Point3D | null;
  realViews?: number;
}

/** Evaluate every camera's interpolator on a common time grid. */
export function syncFrames(
  tracks: Track2D[],
  offsets: number[],
  opts: { frameDt?: number } = {},
): { frames: SyncedFrame[]; total: number; filledByCamera: number[] } {
  const dt = opts.frameDt ?? 1 / 240;
  const interps = tracks.map(
    (tr, ci) =>
      new TrackInterpolator(tr.points.map((p) => ({ t: p.t - (offsets[ci] ?? 0), u: p.u, v: p.v, conf: p.conf }))),
  );
  const tMin = Math.max(...interps.map((i) => i.start));
  const tMax = Math.min(...interps.map((i) => i.end));
  const nFrames = Math.max(0, Math.ceil((tMax - tMin) / dt) + 1);

  const frames: SyncedFrame[] = [];
  const filledByCamera = tracks.map(() => 0);
  for (let fi = 0; fi < nFrames; fi++) {
    const t = tMin + fi * dt;
    const det: SyncedFrame['det'] = [];
    for (let ci = 0; ci < interps.length; ci++) {
      const r = interps[ci].eval(t);
      if (!r) {
        det.push(null);
        continue;
      }
      const tr = tracks[ci];
      const nearestIdx = nearestSampleIndex(tr.points, t + (offsets[ci] ?? 0));
      const nearest = nearestIdx >= 0 ? tr.points[nearestIdx] : null;
      const isReal = nearest ? Math.abs(nearest.t - (t + (offsets[ci] ?? 0))) <= 0.6 / tr.fps : false;
      if (!isReal) filledByCamera[ci]++;
      det.push({ t, u: r.u, v: r.v, conf: isReal ? (nearest?.conf ?? 0.5) : 0.45, frame: nearest?.frame ?? -1 });
    }
    frames.push({ t, det });
  }
  return { frames, total: nFrames, filledByCamera };
}

function nearestSampleIndex(points: { t: number }[], t: number): number {
  if (points.length === 0) return -1;
  let lo = 0,
    hi = points.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (points[mid].t < t) lo = mid;
    else hi = mid;
  }
  return Math.abs(points[lo].t - t) <= Math.abs(points[hi].t - t) ? lo : hi;
}

// ---------------------------------------------------------------------------
// 3. Triangulation over all frames
// ---------------------------------------------------------------------------

export function buildPoints3D(
  frames: SyncedFrame[],
  cameras: CameraParams[],
  opts: { pixelSigma?: number; minViews?: number } = {},
): Point3D[] {
  const pixelSigma = opts.pixelSigma ?? 0.35;
  const minViews = opts.minViews ?? 2;
  const out: Point3D[] = [];
  for (const f of frames) {
    const obs: Observation[] = [];
    const usedFrames: Record<string, number> = {};
    for (let ci = 0; ci < cameras.length; ci++) {
      const d = f.det[ci];
      if (!d) continue;
      obs.push({ cam: cameras[ci], uv: [d.u, d.v] });
      usedFrames[cameras[ci].id] = d.frame;
    }
    if (obs.length < minViews) {
      f.point = null;
      continue;
    }
    const tri = triangulateRobust(obs, { pixelSigma, rejectPx: 18 });
    if (!tri) {
      f.point = null;
      continue;
    }
    // reject wild points: off the plausible play volume
    if (Math.abs(tri.p[0]) > 14 || tri.p[1] < -0.2 || tri.p[1] > 8 || Math.abs(tri.p[2]) > 24) {
      f.point = null;
      continue;
    }
    const p: Point3D = {
      t: f.t,
      p: tri.p,
      sigma: tri.sigma,
      views: obs.length,
      rms: tri.rms,
      usedFrames,
    };
    f.point = p;
    out.push(p);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 4. Segmentation into flights
// ---------------------------------------------------------------------------

export interface Segment {
  samples: Point3D[];
  startT: number;
  endT: number;
}

/**
 * Split the continuous 3D track into individual flights.
 *
 * Primary split: temporal gaps. Between two shots the ball is not detected for a
 * while (it is being re-hit, or the arcs simply do not touch), so a hole longer
 * than `gapS` almost always separates two flights.
 *
 * Secondary split: real ground contacts within one continuous span. A contact is
 * a *deep* local minimum of height (ball centre within a ball radius or two of
 * the floor) followed by a clear rise. The threshold is deliberately conservative
 * — a noisy ascending arc must never be mistaken for a bounce.
 */
export function segmentFlights(points: Point3D[], gapS = 0.18): Segment[] {
  if (points.length === 0) return [];
  const sorted = [...points].sort((a, b) => a.t - b.t);

  const blocks: Point3D[][] = [];
  let cur: Point3D[] = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].t - sorted[i - 1].t > gapS) {
      blocks.push(cur);
      cur = [sorted[i]];
    } else {
      cur.push(sorted[i]);
    }
  }
  blocks.push(cur);

  const out: Segment[] = [];
  for (const block of blocks) {
    // Cut the block at every ground contact: the last descending sample before
    // the ball starts rising again. The flight ENDS there (we fit the free arc up
    // to the bounce; the post-bounce flight is a separate shot).
    const cuts: number[] = [];
    let descending = false;
    for (let i = 1; i < block.length; i++) {
      const y = block[i].p[1];
      const yPrev = block[i - 1].p[1];
      if (y < yPrev) descending = true;
      // a contact: was descending, now rising, and close to the floor
      if (descending && y > yPrev && yPrev < 0.25) {
        // walk back to the lowest sample
        let k = i - 1;
        while (k > 0 && block[k - 1].p[1] <= block[k].p[1]) k--;
        cuts.push(k);
        descending = false;
      }
      if (y > 0.6) descending = y < yPrev;
    }
    // build sub-segments between cuts. The segment BEFORE a cut is the incoming
    // free flight; the samples AFTER the contact are the start of the NEXT ball's
    // flight and are only useful if long enough to stand alone.
    const boundaries = [0, ...cuts, block.length - 1];
    for (let bi = 0; bi < boundaries.length - 1; bi++) {
      const a = boundaries[bi];
      const b = boundaries[bi + 1];
      const seg = block.slice(a, b + 1);
      // A flight needs enough samples to constrain a 9-parameter arc. Short
      // post-bounce stubs are discarded rather than fitted into nonsense.
      if (seg.length >= 12) out.push(toSeg(seg));
    }
  }
  return out;
}

function toSeg(samples: Point3D[]): Segment {
  return { samples, startT: samples[0].t, endT: samples[samples.length - 1].t };
}

// ---------------------------------------------------------------------------
// 5. Pipeline
// ---------------------------------------------------------------------------

export function reconstructSession(session: SessionData, opts: PipelineOptions = {}): PipelineResult {
  const timings: Record<string, number> = {};
  const cameras = opts.cameras ?? session.cameras.map((c) => c.camera);
  const pixelSigma = opts.pixelSigma ?? 0.35;
  const lowQualityMm = opts.lowQualityMm ?? 6;

  const tA = Date.now();
  const coarse = opts.offsetsOverride ?? estimateOffsets(session.tracks);
  const offsets = opts.offsetsOverride ?? refineOffsets(session.tracks, coarse, cameras);
  timings.align = Date.now() - tA;

  const tS = Date.now();
  const { frames, total, filledByCamera } = syncFrames(session.tracks, offsets, {
    frameDt: opts.frameDt ?? 1 / 240,
  });
  timings.sync = Date.now() - tS;

  const tT = Date.now();
  const points3d = buildPoints3D(frames, cameras, { pixelSigma, minViews: opts.minViews ?? 2 });
  timings.triangulate = Date.now() - tT;

  const tSeg = Date.now();
  const segments = segmentFlights(points3d);
  timings.segment = Date.now() - tSeg;

  const tF = Date.now();
  const shots: Shot[] = [];
  let shotIndex = 0;
  for (const seg of segments) {
    const fit = fitShot(seg, cameras, session.tracks, offsets, { pixelSigma, lowQualityMm });
    if (!fit) continue;
    fit.index = shotIndex++;
    // attach generated ground truth (for accuracy reporting) by matching the
    // launch time, when the session carries truths
    if (session.truths && session.truths.length) {
      const truth = matchTruth(fit, session.truths);
      if (truth) fit.truth = truth;
    }
    shots.push(fit);
  }
  timings.fit = Date.now() - tF;

  // group into rallies: consecutive shots until a shot lands out, roughly.
  const rallies = groupRallies(shots);

  // per-camera calibration rms from the session
  const calibrationRmsPx = session.cameras.map((c: CameraCalibration) => c.rmsPx);

  return {
    shots,
    rallies,
    points3d,
    calibrationRmsPx,
    timings,
    diagnostics: {
      trackFrames: session.tracks.map((t) => t.points.length),
      filledFrames: filledByCamera,
      triangulated: points3d.length,
      dropped: total - points3d.length,
    },
  };
}

/** Build the FitSample list with robust per-sample sigmas, then fit and judge. */
function fitShot(
  seg: Segment,
  cameras: CameraParams[],
  tracks: Track2D[],
  offsets: number[],
  opts: { pixelSigma: number; lowQualityMm: number },
): (Shot & { index: number }) | null {
  // --- Stage 1: a cheap 3D fit to locate the bounce so we can truncate the 2D
  // observations to the free flight (post-bounce ball is a different arc). ------
  const good = seg.samples.filter((p) => p.views >= 3 && p.rms < 8 && p.sigma < 0.12);
  const fallback = good.length >= 8 ? good : seg.samples.filter((p) => p.rms < 15);
  if (fallback.length < 8) return null;
  const preSamples: FitSample[] = fallback.map((p) => ({
    t: p.t,
    p: p.p,
    sigma: Math.max(0.004, p.sigma) * 1.2,
    conf: p.views >= 4 ? 1 : 0.9,
  }));
  const pre = fitTrajectory(preSamples, { sigma: 0.004, huberM: 0.03, maxIter: 25, fitDrag: true });
  if (!pre) return null;

  // the bounce as seen by the preliminary fit
  const tBounce = seg.startT + pre.landingTime;

  // --- Stage 2: direct 2D bundle on every raw detection in [start, bounce) ------
  // The 3D-based segment can be cut short (a camera loses the ball near a far
  // baseline), which makes the preliminary tBounce an extrapolation. So we gather
  // observations over the *whole* visible window, fit, and if the fitted bounce
  // lands earlier (or later) than assumed, re-truncate and refit. Two iterations
  // converge cleanly and fix the shots where the 3D track ended prematurely.
  const collect = (tEnd: number): PixelObs[] => {
    const out: PixelObs[] = [];
    for (let ci = 0; ci < tracks.length; ci++) {
      const off = offsets[ci] ?? 0;
      for (const pt of tracks[ci].points) {
        const tm = pt.t - off;
        if (tm < seg.startT - 0.01 || tm > tEnd) continue;
        if (pt.conf < 0.25) continue;
        out.push({ cam: cameras[ci], t: tm, u: pt.u, v: pt.v, sigma: Math.max(0.12, opts.pixelSigma) });
      }
    }
    return out;
  };

  let bundle = null as ReturnType<typeof bundleFit>;
  let fitP0: V3, fitV0: V3, fitW: V3, dragScale: number, landing: V3, landingTime: number;
  let landingSpeed: number, launchSpeed: number, rpm: number, spinAxis: V3;
  let rmsUse: number, maxUse: number, landingSigma: number;

  // A generous initial window: a little past the 3D segment end, in case the 3D
  // tail was lost. We do not go past the next 60 ms, to avoid the next flight.
  let obs = collect(tBounce + 0.05);
  // Seed the spin from the 3D prefit, but only its component about the axis
  // perpendicular to travel (the only physically meaningful one), clamped: a
  // truncated segment can give a wild prefit spin, and the clamp keeps the seed
  // sane while still giving slow shots a non-zero starting point.
  const vh = Math.hypot(pre.v0[0], pre.v0[2]);
  const ax: V3 = vh > 1e-3 ? [pre.v0[2] / vh, 0, -pre.v0[0] / vh] : [0, 0, 0];
  let om = pre.w[0] * ax[0] + pre.w[2] * ax[2];
  if (!Number.isFinite(om)) om = 0;
  om = Math.max(-500, Math.min(500, om));
  let init = { p0: pre.p0, v0: pre.v0, w: [ax[0] * om, 0, ax[2] * om] as V3, tLaunch: seg.startT };
  for (let iter = 0; iter < 2; iter++) {
    if (obs.length < 24) break;
    const b = bundleFit(obs, { huberPx: 2.5, maxIter: 25, init });
    if (!b) break;
    bundle = b;
    // re-truncate just before the fitted bounce and refit once more
    const tLand = b.landingTime;
    const newObs = collect(tLand - 0.01);
    if (newObs.length < 24) break;
    // stop if the window barely changed
    if (Math.abs(newObs.length - obs.length) <= 2) break;
    obs = newObs;
    init = { p0: b.p0, v0: b.v0, w: b.w, tLaunch: b.tLaunch };
  }

  if (bundle) {
    fitP0 = bundle.p0;
    fitV0 = bundle.v0;
    fitW = bundle.w;
    dragScale = bundle.dragScale;
    landing = bundle.landing;
    landingTime = bundle.landingTime - seg.startT;
    landingSpeed = bundle.landingSpeed;
    launchSpeed = bundle.launchSpeed;
    rpm = bundle.rpm;
    spinAxis = bundle.spinAxis;
    landingSigma = bundle.landingSigma;
    // A pixel-space rms is not directly comparable to the metric one; convert by a
    // nominal m/px near the landing for the quality floor.
    rmsUse = pre.rmsM;
    maxUse = pre.maxM;
    if (bundle.landingSigma > 0) landingSigma = bundle.landingSigma;
    else landingSigma = Math.max(0.0006, 1.96 * 0 + 0.0008);
  } else {
    // fall back to the 3D physical fit
    fitP0 = pre.p0;
    fitV0 = pre.v0;
    fitW = pre.w;
    dragScale = pre.dragScale;
    landing = pre.landing;
    landingTime = pre.landingTime;
    landingSpeed = pre.landingSpeed;
    launchSpeed = pre.launchSpeed;
    rpm = pre.rpm;
    spinAxis = pre.spinAxis;
    landingSigma = Math.max(pre.landingSigma, 0.002);
    rmsUse = pre.rmsM;
    maxUse = pre.maxM;
  }

  // sanity: a plausible tennis shot
  if (launchSpeed < 8 || launchSpeed > 80) return null;
  if (landingSpeed < 3) return null;
  if (!Number.isFinite(landing[0]) || Math.abs(landing[0]) > 16 || Math.abs(landing[2]) > 26) return null;
  // A real contact happens at racket height (>= ~0.3 m). A fitted launch point on
  // the floor means the segment was a fragment of a bounce arc, not a shot.
  if (fitP0[1] < 0.3) return null;

  const judge = judgeLanding(landing);
  // A serve is struck from above ~2.2 m (well over head height) near a baseline and
  // travels toward the opposite half. Landing position does NOT decide it — a
  // faulted serve lands outside the box but is still a serve.
  const isServe = fitP0[1] > 2.15 && Math.abs(fitP0[2]) > 9.0 && fitV0[2] * fitP0[2] < 0;
  const svc = isServe ? judgeServiceBox(landing) : null;

  const sigma = Math.max(landingSigma, 0.0006);
  const ci95 = 1.96 * sigma;
  const z = judge.margin / Math.max(sigma, 1e-4);
  const inProb = normalCdf(z);
  const inFinal = svc ? svc.in : judge.in;

  const quality: BounceEvent['quality'] =
    sigma * 1000 > opts.lowQualityMm * 2 ? 'bad' : sigma * 1000 > opts.lowQualityMm ? 'low' : 'ok';

  const bounce: BounceEvent = {
    t: seg.startT + landingTime,
    p: landing,
    printCenter: [landing[0], landing[2]],
    printRadius: [COURT.contactPrintRadius, COURT.contactPrintRadius],
    speedIn: landingSpeed,
    speedOut: 0,
    in: inFinal,
    margin: svc ? svc.margin : judge.margin,
    sigma,
    inProbability: svc ? normalCdf(svc.margin / Math.max(sigma, 1e-4)) : inProb,
    ci95,
    boundary: judge.boundary === 'sideline' ? 'sideline' : 'baseline',
    quality,
  };

  const hit: HitEvent = {
    t: seg.startT,
    p: fitP0,
    speedOut: launchSpeed,
    type: classifyShot({ p0: fitP0, v0: fitV0 }, isServe),
    player: fitP0[2] < 0 ? 'A·近端' : 'B·远端',
  };

  const spin: SpinType =
    rpm < 400 ? 'flat' : spinAxis[1] > 0.25 ? 'slice' : spinAxis[1] < -0.25 ? 'kick' : 'topspin';

  const shot: Shot & { index: number } = {
    id: `shot-${seg.startT.toFixed(3)}`,
    index: -1,
    player: hit.player,
    type: hit.type,
    spin,
    startT: seg.startT,
    endT: seg.endT,
    hit,
    bounce,
    launch: { p: fitP0, v: fitV0, w: fitW, dragScale },
    speedAtBounceKmh: landingSpeed * 3.6,
    speedAtHitKmh: launchSpeed * 3.6,
    rpm,
    spinAxis,
    quality: {
      rmsM: rmsUse,
      maxM: maxUse,
      rmsPx: 0,
      accepted: quality !== 'bad',
      note: quality === 'bad' ? '落点误差较大，仅供参考' : undefined,
    },
  };
  return shot;
}

function classifyShot(fit: { p0: V3; v0: V3 }, isServe: boolean): ShotType {
  if (isServe) return 'serve';
  const lateral = fit.v0[0];
  const playerNear = fit.p0[2] < 0;
  // crude but stable: for a right-hander near the baseline a forehand goes across
  if (fit.p0[1] > 1.4) return 'smash';
  const sign = playerNear ? 1 : -1;
  return lateral * sign > 0 ? 'forehand' : 'backhand';
}

function groupRallies(shots: Shot[]): Rally[] {
  const rallies: Rally[] = [];
  let cur: Shot[] = [];
  for (const s of shots) {
    // a new rally when the previous shot ended out
    if (cur.length > 0 && !cur[cur.length - 1].bounce.in) {
      rallies.push({ id: `rally-${rallies.length}`, index: rallies.length, shots: cur, endedWithOut: true });
      cur = [];
    }
    cur.push(s);
  }
  if (cur.length) {
    rallies.push({
      id: `rally-${rallies.length}`,
      index: rallies.length,
      shots: cur,
      endedWithOut: !cur[cur.length - 1].bounce.in,
    });
  }
  return rallies;
}

/** Match a reconstructed shot to the nearest generated truth by landing position. */
function matchTruth(shot: Shot, truths: SessionData['truths']): Shot['truth'] | undefined {
  if (!truths) return undefined;
  // Landings are the reliable quantity; match the closest truth landing within a
  // generous gate. A shot that lands more than 3 m from every truth is unmatchable
  // (usually a spurious segment) and gets no truth.
  let best: Shot['truth'] | undefined;
  let bestD = Infinity;
  const lp = shot.bounce.p;
  for (const t of truths) {
    const d = Math.hypot(t.bounce[0] - lp[0], t.bounce[2] - lp[2]);
    if (d < bestD) {
      bestD = d;
      best = t;
    }
  }
  return bestD < 3 ? best : undefined;
}

function normalCdf(z: number): number {
  // Abramowitz-Stegun
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp((-z * z) / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return z > 0 ? 1 - p : p;
}

export { project, BALL, quantile };
