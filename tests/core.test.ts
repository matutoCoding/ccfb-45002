import { describe, expect, it } from 'vitest';
import {
  applyPoseDelta,
  cameraCenter,
  distort,
  lookAtCamera,
  pixelRay,
  project,
  undistort,
} from '../src/core/camera.ts';
import { triangulate, triangulateRobust } from '../src/core/triangulate.ts';
import { calibrateFromClicks, refineCalibration } from '../src/core/calibration.ts';
import { orthonormalize } from '../src/core/vec.ts';
import { COURT_LANDMARKS } from '../src/core/court.ts';
import { add, dot, len, mat3MulMat, mat3Transpose, norm, rodrigues, scale } from '../src/core/vec.ts';
import { bounce, integrateArc, findFloorCrossing, genAcceleration, BALL } from '../src/core/physics.ts';
import { DEFAULT_AIR } from '../src/core/physics.ts';

/** deterministic RNG for tests */
function mulberry32(a: number) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rng: () => number): number {
  let u = 0,
    v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

describe('projection', () => {
  it('round-trips project -> pixelRay', () => {
    const cam = lookAtCamera('c0', 1920, 1080, [12, 6, -14], [0, 0.9, 0], 1400);
    for (const lm of COURT_LANDMARKS) {
      const uv = project(cam, lm.p)!;
      const ray = pixelRay(cam, uv);
      const to = cam.t;
      void to;
      const center = cameraCenter(cam);
      const dirToPoint = norm([lm.p[0] - center[0], lm.p[1] - center[1], lm.p[2] - center[2]]);
      expect(Math.abs(dot(ray.dir, dirToPoint))).toBeGreaterThan(0.999999);
    }
  });

  it('distortion round-trips', () => {
    const k = { fx: 1, fy: 1, cx: 0, cy: 0, k1: -0.28, k2: 0.09, k3: -0.01, p1: 0.001, p2: -0.0012 };
    for (let i = 0; i < 50; i++) {
      const x = (i % 10) * 0.09 - 0.45;
      const y = Math.floor(i / 10) * 0.07 - 0.2;
      const [xd, yd] = distort(x, y, k);
      const [xr, yr] = undistort(xd, yd, k);
      expect(Math.abs(xr - x)).toBeLessThan(1e-9);
      expect(Math.abs(yr - y)).toBeLessThan(1e-9);
    }
  });

  it('pose delta respects rotation composition', () => {
    const cam = lookAtCamera('c0', 1920, 1080, [12, 6, -14], [0, 0.9, 0], 1400);
    const moved = applyPoseDelta(cam, [0.01, -0.02, 0.005, 0.1, 0.2, -0.05]);
    expect(Math.abs(moved.R.reduce((s, v) => s + v * v, 0) ** 0.5 - Math.sqrt(3))).toBeLessThan(1e-6);
    const RtR = mat3MulMat(mat3Transpose(moved.R), moved.R);
    for (let i = 0; i < 3; i++) expect(Math.abs(RtR[i * 3 + i] - 1)).toBeLessThan(1e-9);
    void rodrigues;
    void scale;
    void add;
    void len;
  });
});

describe('triangulation', () => {
  const trueCameras = [
    lookAtCamera('c0', 1920, 1080, [-11, 5.5, -16], [0, 1, 0], 1450),
    lookAtCamera('c1', 1920, 1080, [11, 5.5, -16], [0, 1, 0], 1450),
    lookAtCamera('c2', 1920, 1080, [-11, 5.5, 16], [0, 1, 0], 1450),
    lookAtCamera('c3', 1920, 1080, [11, 5.5, 16], [0, 1, 0], 1450),
  ];

  it('recovers a point from 4 clean views to sub-millimetre', () => {
    const P: [number, number, number] = [1.3, 1.1, -7.2];
    const obs = trueCameras.map((cam) => ({ cam, uv: project(cam, P)! }));
    const r = triangulate(obs)!;
    expect(Math.hypot(r.p[0] - P[0], r.p[1] - P[1], r.p[2] - P[2])).toBeLessThan(1e-5);
    expect(r.rms).toBeLessThan(1e-4);
  });

  it('sigma grows with pixel noise and stays sane', () => {
    const rng = mulberry32(42);
    const P: [number, number, number] = [0, 1.2, -6];
    const obs = trueCameras.map((cam) => {
      const uv = project(cam, P)!;
      return { cam, uv: [uv[0] + gaussian(rng) * 1.0, uv[1] + gaussian(rng) * 1.0] as [number, number] };
    });
    const r = triangulate(obs, { pixelSigma: 1.0 })!;
    const err = Math.hypot(r.p[0] - P[0], r.p[1] - P[1], r.p[2] - P[2]);
    expect(err).toBeLessThan(0.02);
    expect(r.sigma).toBeGreaterThan(0);
    expect(r.sigma).toBeLessThan(0.05);
  });

  it('robust triangulation rejects an outlier view', () => {
    const P: [number, number, number] = [-2.2, 1.0, 9.5];
    const obs = trueCameras.map((cam) => ({ cam, uv: project(cam, P)! }));
    obs[2] = { cam: obs[2].cam, uv: [obs[2].uv[0] + 90, obs[2].uv[1] - 55] };
    const r = triangulateRobust(obs, { rejectPx: 12 })!;
    expect(Math.hypot(r.p[0] - P[0], r.p[1] - P[1], r.p[2] - P[2])).toBeLessThan(0.01);
  });

  it('plane constraint pins y', () => {
    const P: [number, number, number] = [0.4, 0.0335, 5.1];
    const rng = mulberry32(7);
    const obs = trueCameras.map((cam) => {
      const uv = project(cam, P)!;
      return { cam, uv: [uv[0] + gaussian(rng) * 1.5, uv[1] + gaussian(rng) * 1.5] as [number, number] };
    });
    const r = triangulate(obs, { planeY: 0.0335, planeSigma: 0.0005, pixelSigma: 1.5 })!;
    expect(Math.abs(r.p[1] - 0.0335)).toBeLessThan(2e-3);
  });
});

describe('calibration', () => {
  it('recovers extrinsics from 6 clicked line points with 1px click noise', () => {
    const truth = lookAtCamera('c0', 1920, 1080, [10.5, 4.8, -15.5], [0, 0.9, 0], 1500);
    const rng = mulberry32(11);
    const picks = ['bl_nl', 'bl_nr', 'bl_fr', 'sv_nl', 'sv_fr', 'dl_fr', 'net_l'];
    const corr = picks.map((id) => {
      const lm = COURT_LANDMARKS.find((l) => l.id === id)!;
      const uv = project(truth, lm.p)!;
      return {
        world: lm.p,
        pixel: [uv[0] + gaussian(rng) * 1.0, uv[1] + gaussian(rng) * 1.0] as [number, number],
        landmarkId: id,
      };
    });
    const seed = lookAtCamera('c0', 1920, 1080, [0, 2, 0], [0, 0, 0], 1500);
    const res = calibrateFromClicks(seed, corr);
    const cTrue = cameraCenter(truth);
    const cGot = cameraCenter(res.camera);
    const posErr = Math.hypot(cGot[0] - cTrue[0], cGot[1] - cTrue[1], cGot[2] - cTrue[2]);
    // the LM must actually converge from this rough seed (not stall as it did when
    // the step sign was wrong)
    expect(posErr).toBeLessThan(0.12);
    const holdout = COURT_LANDMARKS.find((l) => l.id === 'bl_fl')!;
    const uvTruth = project(truth, holdout.p)!;
    const uvGot = project(res.camera, holdout.p)!;
    expect(Math.hypot(uvTruth[0] - uvGot[0], uvTruth[1] - uvGot[1])).toBeLessThan(3);
    expect(res.rmsPx).toBeLessThan(1.5);
  });

  it('recovers a distorted camera from a bad seed (LM step-sign regression)', () => {
    // A camera with real lens distortion, calibrated from clicks, starting from a
    // pose that is 0.5 m and a few degrees off. A wrong GN step sign silently
    // fails to move; this asserts it converges.
    const truth = lookAtCamera('c0', 1920, 1080, [-9.5, 5.2, -17.5], [0, 0.6, 2], 1500);
    truth.intrinsics = { ...truth.intrinsics, k1: -0.08, k2: 0.02 };
    const picks = COURT_LANDMARKS.map((l) => l.id);
    const corr = picks
      .map((id) => {
        const lm = COURT_LANDMARKS.find((l) => l.id === id)!;
        const uv = project(truth, lm.p);
        if (!uv || uv[0] < 0 || uv[0] >= truth.width || uv[1] < 0 || uv[1] >= truth.height) return null;
        return { world: lm.p, pixel: uv, landmarkId: id };
      })
      .filter((c): c is NonNullable<typeof c> => c !== null);
    expect(corr.length).toBeGreaterThanOrEqual(8);
    const badSeed = { ...truth, R: orthonormalize([1, 0, 0, 0, 1, 0, 0, 0, 1]), t: [0, 0, 30] as [number, number, number] };
    const res = calibrateFromClicks(badSeed, corr);
    expect(res.rmsPx).toBeLessThan(0.5);
    const cTrue = cameraCenter(truth);
    const cGot = cameraCenter(res.camera);
    expect(Math.hypot(cGot[0] - cTrue[0], cGot[1] - cTrue[1], cGot[2] - cTrue[2])).toBeLessThan(0.05);
  });

  it('refinement does not blow up with a bad click', () => {
    const truth = lookAtCamera('c0', 1920, 1080, [-10, 5, -14], [0, 0.9, 0], 1400);
    const corr = COURT_LANDMARKS.slice(0, 8).map((lm) => ({ world: lm.p, pixel: project(truth, lm.p)! }));
    corr[3].pixel = [corr[3].pixel[0] + 120, corr[3].pixel[1]];
    const res = refineCalibration(truth, corr, { huberPx: 4 });
    const c = cameraCenter(res.camera);
    expect(Number.isFinite(c[0])).toBe(true);
    expect(res.rmsPx).toBeLessThan(60);
  });
});

describe('physics', () => {
  it('integrates a serve and lands in the service box', () => {
    // serves are hit downward from ~2.7 m, with topspin about -x (for +z travel)
    const p0: [number, number, number] = [0.5, 2.75, -11.5];
    const v0: [number, number, number] = [0.2, -5, 45];
    const w0: [number, number, number] = [-40, 0, 0];
    const arc = integrateArc(p0, v0, w0, (v, w) => genAcceleration(v, w, DEFAULT_AIR), { h: 0.001, floorY: BALL.radius });
    const hit = findFloorCrossing(arc)!;
    expect(hit).toBeTruthy();
    expect(Math.abs(hit.p[0])).toBeLessThan(4.115);
    expect(Math.abs(hit.p[2])).toBeLessThan(6.4);
    expect(hit.t).toBeGreaterThan(0.3);
    expect(hit.t).toBeLessThan(1.2);
  });

  it('bounce keeps the tangential direction but loses energy', () => {
    const vIn: [number, number, number] = [0, -6, 18];
    const flat = bounce(vIn, [0, 0, 0]);
    expect(flat.vOut[1]).toBeGreaterThan(0);
    expect(flat.vOut[1]).toBeLessThan(6);
    expect(flat.restitution).toBeLessThan(0.8);
    expect(flat.restitution).toBeGreaterThan(0.2);
  });

  it('topspin about +x adds forward speed, backspin does not', () => {
    const vIn: [number, number, number] = [0, -4, 6];
    const flat = bounce(vIn, [0, 0, 0]);
    const top = bounce(vIn, [400, 0, 0]);
    const slice = bounce(vIn, [-400, 0, 0]);
    // friction can only slow the slip to a stop, never reverse it
    expect(top.vOut[2]).toBeGreaterThan(flat.vOut[2]);
    expect(slice.vOut[2]).toBeCloseTo(flat.vOut[2], 6);
  });

  it('spin decay reduces rpm over a long flight', () => {
    const w0: [number, number, number] = [0, 0, 0];
    void w0;
    const arc = integrateArc([0, 1, 0], [0, 0, 10], [0, 300, 0], (v, w) => genAcceleration(v, w, DEFAULT_AIR), {
      h: 0.001,
      spinDecay: 0.2,
    });
    const last = arc[arc.length - 1];
    expect(Math.hypot(...last.w)).toBeLessThan(300);
  });
});
