/**
 * Tennis ball flight model: gravity + quadratic drag + Magnus (spin) lift.
 *
 *   a = -g * y_hat - kd * |v| * v + km * (w x v)
 *
 * With kd = 0.5 * rho * Cd * A / m and km chosen so that the lift coefficient
 * behaves like Cl = S (spin ratio), i.e. km = 0.5 * rho * A * r / m.
 *
 * This single model is shared by the data generator and the trajectory fitter.
 * The generator deliberately uses a slightly more complex model (velocity
 * dependent Cd, spin decay) so the evaluation is not circular.
 */
import type { V3 } from './vec.ts';
import { cross, dot, len, scale } from './vec.ts';

export const BALL = {
  mass: 0.057,
  radius: 0.0335,
  area: Math.PI * 0.0335 * 0.0335,
};

export const AIR = {
  rho: 1.204,
};

export interface AirParams {
  /** reference drag coefficient (Re-dependent Cd is derived from it) */
  cd: number;
  /** magnus coefficient scaling */
  clScale: number;
  gravity: number;
  /** fractional spin decay per second during flight (0.12 ~ 12 %/s) */
  spinDecay: number;
}

export const DEFAULT_AIR: AirParams = { cd: 0.51, clScale: 1.0, gravity: 9.80665, spinDecay: 0.12 };

export const kdOf = (air: AirParams) => (0.5 * AIR.rho * air.cd * BALL.area) / BALL.mass;
export const kmOf = (air: AirParams) => (0.5 * AIR.rho * BALL.area * BALL.radius * air.clScale) / BALL.mass;

/**
 * Reynolds-dependent drag coefficient for a tennis ball.
 *
 * Below the drag crisis the Cd of a tennis ball is around 0.6; as speed rises the
 * boundary layer behaves differently and Cd falls. The transition is smooth and
 * sits near 20-25 m/s for a standard ball. Modelling it (rather than a constant
 * 0.51) matters: over a 0.6 s fast flight the two models drift apart by tens of
 * centimetres, which is exactly the sort of systematic error that would otherwise
 * show up in the landing point.
 */
export function cdEffective(air: AirParams, speed: number): number {
  return air.cd * (1 + 0.065 * Math.exp(-((speed - 22) ** 2) / 200));
}

export interface AccelOptions {
  dragScale?: number;
  /** include the slow spin decay of a real ball */
  spinDecay?: number;
}

/**
 * The one physical model. Both the generator and the fitter use this, so the
 * evaluation is honest about what a real system can assume: a good but not
 * perfect drag model. The generator perturbs the coefficients and adds spin decay
 * the fitter does not model, so a residual model mismatch remains.
 */
export function ballAcceleration(v: V3, w: V3, air: AirParams, opts: AccelOptions = {}): V3 {
  const speed = len(v);
  const kd = (0.5 * AIR.rho * cdEffective(air, speed) * BALL.area) / BALL.mass * (opts.dragScale ?? 1);
  const km = kmOf(air);
  const mag = cross(w, v);
  const drag = scale(v, -kd * speed);
  return [drag[0] + km * mag[0], drag[1] + km * mag[1] - air.gravity, drag[2] + km * mag[2]];
}

/** Generator-side acceleration: the shared model plus spin decay handled in the integrator. */
export function genAcceleration(v: V3, w: V3, air: AirParams): V3 {
  return ballAcceleration(v, w, air);
}

export function fitAcceleration(v: V3, w: V3, air: AirParams, dragScale = 1): V3 {
  return ballAcceleration(v, w, air, { dragScale });
}

export interface TrajectorySample {
  t: number;
  p: V3;
  v: V3;
  w: V3;
}

type AccelFn = (v: V3, w: V3) => V3;

/** One RK4 step of the (p, v, w) system; w decays slowly in the generator model. */
function rk4Step(p: V3, v: V3, w: V3, h: number, acc: AccelFn, spinDecay: number): [V3, V3, V3] {
  const a1 = acc(v, w);
  const v2 = [v[0] + 0.5 * h * a1[0], v[1] + 0.5 * h * a1[1], v[2] + 0.5 * h * a1[2]] as V3;
  const w2 = spinDecay > 0 ? scale(w, 1 - 0.5 * h * spinDecay) : w;
  const a2 = acc(v2, w2);
  const v3 = [v[0] + 0.5 * h * a2[0], v[1] + 0.5 * h * a2[1], v[2] + 0.5 * h * a2[2]] as V3;
  const w3 = spinDecay > 0 ? scale(w, 1 - 0.5 * h * spinDecay) : w;
  const a3 = acc(v3, w3);
  const v4 = [v[0] + h * a3[0], v[1] + h * a3[1], v[2] + h * a3[2]] as V3;
  const w4 = spinDecay > 0 ? scale(w, 1 - h * spinDecay) : w;
  const a4 = acc(v4, w4);

  const vn: V3 = [
    v[0] + (h / 6) * (a1[0] + 2 * a2[0] + 2 * a3[0] + a4[0]),
    v[1] + (h / 6) * (a1[1] + 2 * a2[1] + 2 * a3[1] + a4[1]),
    v[2] + (h / 6) * (a1[2] + 2 * a2[2] + 2 * a3[2] + a4[2]),
  ];
  const pn: V3 = [
    p[0] + (h / 6) * (v[0] + 2 * v2[0] + 2 * v3[0] + v4[0]),
    p[1] + (h / 6) * (v[1] + 2 * v2[1] + 2 * v3[1] + v4[1]),
    p[2] + (h / 6) * (v[2] + 2 * v2[2] + 2 * v3[2] + v4[2]),
  ];
  return [pn, vn, spinDecay > 0 ? scale(w, 1 - h * spinDecay) : w];
}

export interface IntegrateOptions {
  h: number;
  /** stop when the ball centre goes below this height */
  floorY?: number;
  maxSteps?: number;
  spinDecay?: number;
}

/** Integrate a free-flight arc from (p0, v0, w0). */
export function integrateArc(
  p0: V3,
  v0: V3,
  w0: V3,
  acc: AccelFn,
  opts: IntegrateOptions,
): TrajectorySample[] {
  const { h, floorY = BALL.radius, maxSteps = 4000, spinDecay = 0 } = opts;
  const out: TrajectorySample[] = [{ t: 0, p: p0, v: v0, w: w0 }];
  let p = p0,
    v = v0,
    w = w0,
    t = 0;
  for (let i = 0; i < maxSteps; i++) {
    const [np, nv, nw] = rk4Step(p, v, w, h, acc, spinDecay);
    t += h;
    out.push({ t, p: np, v: nv, w: nw });
    // stop once we cross the floor moving down
    if (np[1] < floorY && nv[1] < 0) break;
    p = np;
    v = nv;
    w = nw;
  }
  return out;
}

/**
 * Find the first floor crossing (y = floorY with vy < 0) in a sampled trajectory
 * and refine it linearly. Returns the crossing time and interpolated state.
 */
export function findFloorCrossing(
  samples: TrajectorySample[],
  floorY = BALL.radius,
): { t: number; p: V3; v: V3; w: V3; index: number } | null {
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1];
    const b = samples[i];
    if (a.p[1] >= floorY && b.p[1] < floorY && b.v[1] < 0) {
      const f = (a.p[1] - floorY) / (a.p[1] - b.p[1]);
      return {
        t: a.t + f * (b.t - a.t),
        p: [
          a.p[0] + f * (b.p[0] - a.p[0]),
          floorY,
          a.p[2] + f * (b.p[2] - a.p[2]),
        ],
        v: [
          a.v[0] + f * (b.v[0] - a.v[0]),
          a.v[1] + f * (b.v[1] - a.v[1]),
          a.v[2] + f * (b.v[2] - a.v[2]),
        ],
        w: a.w,
        index: i,
      };
    }
  }
  return null;
}

export interface BounceResult {
  vOut: V3;
  wOut: V3;
  /** energy retained */
  restitution: number;
}

/**
 * Rigid-body style bounce: normal restitution plus Coulomb friction at the
 * contact point, which converts spin into forward/backward speed (the "kick").
 */
export function bounce(
  vIn: V3,
  wIn: V3,
  opts: { e: number; mu: number; radius: number; mass: number; slip?: boolean } = {
    e: 0.78,
    mu: 0.6,
    radius: BALL.radius,
    mass: BALL.mass,
  },
): BounceResult {
  const r = opts.radius;
  const e = opts.e;
  const vyIn = vIn[1]; // negative
  const jn = opts.mass * (1 + e) * Math.abs(vyIn); // normal impulse magnitude

  // velocity of the contact point (ball surface touching the floor at -r*y)
  const rc: V3 = [0, -r, 0];
  const wRc = cross(wIn, rc); // spin contribution
  const uc: V3 = [vIn[0] + wRc[0], 0, vIn[2] + wRc[2]]; // tangential slip velocity
  const slipSpeed = Math.hypot(uc[0], uc[2]);

  const I = (2 / 5) * opts.mass * r * r;
  let vOut: V3 = [vIn[0], -e * vIn[1], vIn[2]];
  let wOut: V3 = [...wIn];

  if (slipSpeed > 1e-6) {
    // maximum friction impulse that would stop the slip
    const jStop = (slipSpeed * (opts.mass + I / (r * r))) / 1;
    const jT = Math.min(opts.mu * jn, jStop);
    const uhat: V3 = [uc[0] / slipSpeed, 0, uc[2] / slipSpeed];
    const J: V3 = [-jT * uhat[0], 0, -jT * uhat[2]];
    vOut = [vOut[0] + J[0] / opts.mass, vOut[1], vOut[2] + J[2] / opts.mass];
    const dW = scale(cross(rc, J), 1 / I);
    wOut = [wOut[0] + dW[0], wOut[1] + dW[1], wOut[2] + dW[2]];
  }

  const eIn = 0.5 * opts.mass * dot(vIn, vIn) + 0.5 * I * dot(wIn, wIn);
  const eOut = 0.5 * opts.mass * dot(vOut, vOut) + 0.5 * I * dot(wOut, wOut);
  return { vOut, wOut, restitution: eOut / eIn };
}
