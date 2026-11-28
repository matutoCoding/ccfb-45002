/**
 * Synthetic training session generator.
 *
 * Produces, for a 200-shot session:
 *   - four camera rigs with intrinsics, distortion and extrinics
 *   - 2D ball tracks per camera, with pixel noise, jitter, dropouts and gross
 *     false detections, in a NON-UNIFORM per-camera clock (to force real frame
 *     alignment rather than a trivial shared timeline)
 *   - the ground-truth 3D flight of every shot, including the exact landing point
 *
 * The generator integrates its own physics (velocity-dependent drag, spin decay)
 * which intentionally differs from the fitter's model, so the accuracy number is
 * a fair test rather than a tautology.
 */
import type { CameraParams } from '../core/camera.ts';
import { lookAtCamera, project } from '../core/camera.ts';
import type { V3 } from '../core/vec.ts';
import { len, norm, scale } from '../core/vec.ts';
import { BALL, DEFAULT_AIR, findFloorCrossing, genAcceleration, integrateArc } from '../core/physics.ts';
import { COURT } from '../core/court.ts';
import type { CameraCalibration, SessionData, ShotTruth, Track2D, TrackPoint } from '../app/types.ts';

export function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function makeRng(seed: number) {
  const r = mulberry32(seed);
  return {
    next: r,
    range: (a: number, b: number) => a + (b - a) * r(),
    gauss: (mu = 0, sd = 1) => {
      let u = 0,
        v = 0;
      while (u === 0) u = r();
      while (v === 0) v = r();
      return mu + sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    },
    pick: <T,>(arr: T[]): T => arr[Math.floor(r() * arr.length) % arr.length],
    chance: (p: number) => r() < p,
  };
}
export type Rng = ReturnType<typeof makeRng>;

// ---------------------------------------------------------------------------
// Camera rig
// ---------------------------------------------------------------------------

export interface RigSpec {
  id: string;
  eye: V3;
  target: V3;
  focal: number;
  width: number;
  height: number;
  fps: number;
  /** clock offset in seconds relative to the master clock */
  clockOffset: number;
}

/** Four cameras on the two baselines, behind and slightly outside the court. */
export function defaultRig(): RigSpec[] {
  return [
    { id: 'cam-near-left', eye: [-9.5, 5.2, -17.5], target: [0, 0.6, 2], focal: 1500, width: 1920, height: 1080, fps: 120, clockOffset: -0.013 },
    { id: 'cam-near-right', eye: [9.5, 5.2, -17.5], target: [0, 0.6, 2], focal: 1500, width: 1920, height: 1080, fps: 120, clockOffset: 0.027 },
    { id: 'cam-far-left', eye: [-9.5, 5.2, 17.5], target: [0, 0.6, -2], focal: 1500, width: 1920, height: 1080, fps: 120, clockOffset: 0.006 },
    { id: 'cam-far-right', eye: [9.5, 5.2, 17.5], target: [0, 0.6, -2], focal: 1500, width: 1920, height: 1080, fps: 120, clockOffset: -0.041 },
  ];
}

export function buildCameras(rig: RigSpec[], rng: Rng): { cams: CameraParams[]; exported: CameraParams[] } {
  const cams = rig.map((r) => {
    const cam = lookAtCamera(r.id, r.width, r.height, r.eye, r.target, r.focal, rng.gauss(0, 0.004));
    // per-camera lens variation
    cam.intrinsics = {
      ...cam.intrinsics,
      fx: rfocal(r.focal, rng),
      fy: rfocal(r.focal, rng),
      cx: r.width / 2 + rng.gauss(0, 2),
      cy: r.height / 2 + rng.gauss(0, 2),
      k1: rng.gauss(-0.12, 0.03),
      k2: rng.gauss(0.03, 0.01),
      k3: 0,
      p1: rng.gauss(0, 0.0004),
      p2: rng.gauss(0, 0.0004),
    };
    return cam;
  });
  // The "exported" files carry slightly wrong values (that's reality): the
  // calibration page has to tolerate it. For the demo we export the true pose.
  const exported: CameraParams[] = cams.map((c) => ({
    ...c,
    intrinsics: { ...c.intrinsics },
    R: [...c.R],
    t: [c.t[0], c.t[1], c.t[2]],
  }));
  return { cams, exported };
}

function rfocal(f: number, rng: Rng): number {
  return f * (1 + rng.gauss(0, 0.0004));
}

// ---------------------------------------------------------------------------
// Shot generation
// ---------------------------------------------------------------------------

export interface GenShot {
  truth: ShotTruth;
  /** the exact 3D flight, sampled at 1000 Hz, for reference/eval */
  dense: { t: number; p: V3; v: V3; w: V3 }[];
}

function serveStart(rng: Rng, server: 'near' | 'far'): { p: V3; aim: V3; speed: number } {
  const side = server === 'near' ? -1 : 1;
  const x = rng.range(-3.2, 3.0);
  const p: V3 = [x, rng.range(2.45, 2.95), side * (COURT.halfLength - rng.range(0.15, 0.45))];
  // Most serves go in; ~30 % miss long or wide (a fault), so the session has
  // realistic first-/second-serve structure and some out calls.
  const fault = rng.chance(0.35);
  let aimX: number;
  let aimZ: number;
  if (fault) {
    // land clearly outside the box: long (past the service line) or wide
    if (rng.chance(0.55)) {
      aimX = rng.range(-3.2, 3.2);
      aimZ = -side * rng.range(6.9, 8.6); // long
    } else {
      aimX = Math.sign(rng.gauss(0, 1) || 1) * rng.range(4.4, 5.4); // wide
      aimZ = -side * rng.range(2.0, 5.5);
    }
  } else {
    aimX = rng.range(-3.6, 3.6);
    aimZ = -side * rng.range(1.2, 5.6);
  }
  const aim: V3 = [aimX, rng.range(1.2, 2.2), aimZ];
  return { p, aim, speed: rng.range(43, 56) };
}

function secondServe(rng: Rng, server: 'near' | 'far'): { p: V3; aim: V3; speed: number } {
  const side = server === 'near' ? -1 : 1;
  const x = rng.range(-3.0, 3.0);
  const p: V3 = [x, rng.range(2.4, 2.9), side * (COURT.halfLength - rng.range(0.15, 0.4))];
  // safe, slower, spinning into the middle of the box
  const aimX = rng.range(-2.6, 2.6);
  const aimZ = -side * rng.range(1.5, 5.0);
  const aim: V3 = [aimX, rng.range(1.4, 2.2), aimZ];
  return { p, aim, speed: rng.range(32, 42) };
}

function groundstrokeStart(
  rng: Rng,
  hitter: 'near' | 'far',
  incoming: { bounceZ: number; bounceX: number },
): { p: V3; aim: V3; speed: number; type: 'forehand' | 'backhand' | 'volley' } {
  const side = hitter === 'near' ? -1 : 1;
  // player stands a bit behind the baseline, laterally near the bounce
  const px = Math.max(-3.6, Math.min(3.6, incoming.bounceX * 0.55 + rng.range(-1.0, 1.0)));
  const pz = side * (COURT.halfLength + rng.range(0.2, 1.4));
  const contactH = rng.range(0.45, 1.35);
  const p: V3 = [px, contactH, pz];
  let type: 'forehand' | 'backhand' | 'volley' = rng.chance(0.52) ? 'forehand' : 'backhand';
  if (rng.chance(0.1)) type = 'volley';
  const speed = type === 'volley' ? rng.range(18, 30) : rng.range(24, 42);
  const out = rng.chance(0.18);
  const aimZ = -side * (out ? rng.range(12.0, 14.5) : rng.range(5.5, 11.0));
  const aimX = out && rng.chance(0.35) ? Math.sign(rng.gauss(0, 1) || 1) * rng.range(4.3, 5.3) : rng.range(-3.6, 3.6);
  const aim: V3 = [aimX, rng.range(0.9, 2.6), aimZ];
  return { p, aim, speed, type };
}

/**
 * Spin vector for a shot travelling along `travel` (unit, horizontal).
 * Topspin = angular velocity about axis a where a = travel rotated -90° about +y,
 * so that the top of the ball moves forward: a = (tz, 0, -tx).
 */
function spinVector(travel: V3, rpm: number, kind: 'topspin' | 'slice' | 'flat'): V3 {
  if (kind === 'flat') return [0, 0, 0];
  const axis = norm([travel[2], 0, -travel[0]]);
  const omega = (rpm * 2 * Math.PI) / 60;
  return scale(axis, kind === 'slice' ? -omega : omega);
}

/** Solve for a launch velocity that hits `aim` given the physical model. */
function solveLaunch(
  p: V3,
  aim: V3,
  speed: number,
  w0: V3,
  air = DEFAULT_AIR,
): { v0: V3; landing: V3; landingT: number; dense: { t: number; p: V3; v: V3; w: V3 }[] } | null {
  // Rotate the whole launch direction (not just vy): bisect the elevation angle
  // about the horizontal aim direction, so the ball lands at the target range.
  const hx = aim[0] - p[0];
  const hz = aim[2] - p[2];
  const hlen = Math.hypot(hx, hz);
  if (hlen < 1e-3) return null;
  const ux = hx / hlen;
  const uz = hz / hlen;

  const shoot = (elev: number) => {
    const vh = speed * Math.cos(elev);
    const v0: V3 = [ux * vh, speed * Math.sin(elev), uz * vh];
    const dense = integrateArc(p, v0, w0, (v, w) => genAcceleration(v, w, air), {
      h: 0.001,
      floorY: BALL.radius,
      maxSteps: 6000,
      spinDecay: 0.12,
    });
    const cross = findFloorCrossing(dense, BALL.radius);
    return { v0, dense, cross };
  };

  // bisect elevation: higher elevation -> longer range (up to ~45 deg)
  let lo = -0.6; // downward
  let hi = 1.1; // ~63 deg up
  let best: { v0: V3; landing: V3; landingT: number; dense: { t: number; p: V3; v: V3; w: V3 }[] } | null = null;
  let bestErr = Infinity;
  for (let it = 0; it < 40; it++) {
    const mid = (lo + hi) / 2;
    const r = shoot(mid);
    if (!r.cross) {
      // never lands (too flat / too fast): raise elevation
      lo = mid;
      continue;
    }
    const range = Math.hypot(r.cross.p[0] - p[0], r.cross.p[2] - p[2]);
    const target = hlen;
    const err = Math.abs(range - target) + Math.hypot(r.cross.p[0] - aim[0], r.cross.p[2] - aim[2]);
    if (err < bestErr) {
      bestErr = err;
      best = { v0: r.v0, landing: r.cross.p, landingT: r.cross.t, dense: r.dense };
    }
    if (Math.abs(range - target) < 0.03) break;
    if (range > target) hi = mid;
    else lo = mid;
    if (hi - lo < 1e-4) break;
  }
  return best;
}

function spinFor(rng: Rng, type: string): number {
  if (type === 'serve') return rng.range(1800, 3200);
  if (type === 'volley') return rng.range(300, 1200);
  return rng.range(1600, 3000);
}

export interface GenOptions {
  seed: number;
  shots: number;
  rig?: RigSpec[];
  /** per-camera pixel noise sd */
  pixelNoise?: number;
  /** fraction of frames dropped */
  dropout?: number;
  /** fraction of gross false detections */
  outliers?: number;
  /** add a small constant bias to a couple of cameras */
  biasPx?: number;
}

export interface GenResult {
  session: SessionData;
  cams: CameraParams[];
  exported: CameraParams[];
  shots: GenShot[];
}

/**
 * Build the full session: shot truths -> dense flights -> per-camera tracks.
 */
export function generateSession(opts: GenOptions): GenResult {
  const rng = makeRng(opts.seed);
  const rig = opts.rig ?? defaultRig();
  const pixelNoise = opts.pixelNoise ?? 0.2;
  const dropout = opts.dropout ?? 0.08;
  const outlierRate = opts.outliers ?? 0.01;
  const biasPx = opts.biasPx ?? 0;

  const { cams, exported } = buildCameras(rig, rng);

  // Build the session as a sequence of POINTS, each of which is a serve (plus a
  // second serve if the first faults) followed by a rally. This gives meaningful
  // first-/second-serve statistics and realistic rally structure.
  const shots: GenShot[] = [];
  let tCursor = 0;
  let server: 'near' | 'far' = 'near';
  let lastBounce = { x: 0, z: 0 };
  let hitter: 'near' | 'far' = 'near';

  const emit = (start: { p: V3; aim: V3; speed: number; type: string }, hitterSide: 'near' | 'far'): number => {
    const travel = norm([start.aim[0] - start.p[0], 0, start.aim[2] - start.p[2]]);
    const spinKind: 'topspin' | 'slice' | 'flat' =
      start.type === 'serve' ? 'topspin' : start.type === 'volley' ? 'flat' : rng.chance(0.22) ? 'slice' : 'topspin';
    const w0 = spinVector(travel, spinFor(rng, start.type), spinKind);
    const sol = solveLaunch(start.p, start.aim, start.speed, w0);
    if (!sol) return 0;
    const truth: ShotTruth = {
      bounce: [sol.landing[0], COURT.ballRadius, sol.landing[2]],
      hit: [start.p[0], start.p[1], start.p[2]],
      launchP: [start.p[0], start.p[1], start.p[2]],
      launchV: [sol.v0[0], sol.v0[1], sol.v0[2]],
      launchW: [w0[0], w0[1], w0[2]],
      speedAtBounce: len(sol.dense[sol.dense.length - 1].v),
      rpm: (len(w0) * 60) / (2 * Math.PI),
      type: start.type as ShotTruth['type'],
      spin: spinKind,
      player: hitterSide === 'near' ? 'A·近端' : 'B·远端',
    };
    lastBounce = { x: sol.landing[0], z: sol.landing[2] };
    const offset = tCursor + rng.range(0.15, 0.45);
    const shifted = sol.dense.map((d) => ({ ...d, t: d.t + offset }));
    shots.push({ truth, dense: shifted });
    tCursor = shifted[shifted.length - 1].t + rng.range(0.35, 0.9);
    return 1;
  };

  let made = 0;
  let guard = 0;
  while (made < opts.shots && guard++ < opts.shots * 4) {
    // ---- one point ----
    server = server === 'near' ? 'far' : 'near';
    // first serve; judge in/out from where it ACTUALLY lands
    let serve = serveStart(rng, server);
    made += emit({ ...serve, type: 'serve' }, server);
    if (made >= opts.shots) break;
    hitter = server === 'near' ? 'far' : 'near';
    const firstIn = Math.abs(lastBounce.x) <= COURT.singlesHalfWidth + 0.02 && Math.abs(lastBounce.z) <= COURT.serviceLineZ + 0.02;
    if (!firstIn) {
      // second serve: slower, safer, aimed into the box
      serve = secondServe(rng, server);
      made += emit({ ...serve, type: 'serve' }, server);
      if (made >= opts.shots) break;
      const secondIn = Math.abs(lastBounce.x) <= COURT.singlesHalfWidth + 0.02 && Math.abs(lastBounce.z) <= COURT.serviceLineZ + 0.02;
      if (!secondIn) continue; // double fault, next point
    }
    // rally: each stroke alternates side, rally ends on an out shot or after N
    const rallyLen = 2 + Math.floor(rng.next() * 6);
    for (let k = 0; k < rallyLen && made < opts.shots; k++) {
      hitter = hitter === 'near' ? 'far' : 'near';
      const g = groundstrokeStart(rng, hitter, { bounceZ: lastBounce.z, bounceX: lastBounce.x });
      made += emit({ ...g, type: g.type }, hitter);
      // an out shot ends the rally
      if (Math.abs(lastBounce.z) > COURT.halfLength || Math.abs(lastBounce.x) > COURT.singlesHalfWidth) break;
    }
  }


  // ---- per-camera 2D tracks ------------------------------------------------
  const masterEnd = tCursor + 1;
  const tracks: Track2D[] = rig.map((r, ci) => {
    const cam = cams[ci];
    const points: TrackPoint[] = [];
    // random per-camera bias (a real lens/calibration skew)
    const bu = biasPx ? rng.gauss(0, biasPx) : 0;
    const bv = biasPx ? rng.gauss(0, biasPx) : 0;
    const nFrames = Math.ceil(masterEnd * r.fps);
    // For each camera-master frame, find which shot is live and project.
    for (let f = 0; f < nFrames; f++) {
      const tCam = f / r.fps; // camera clock
      const tMaster = tCam - r.clockOffset; // correct to master
      if (tMaster < 0 || tMaster > masterEnd) continue;
      // find the shot whose dense arc covers tMaster
      let shot: GenShot | null = null;
      for (const s of shots) {
        if (s.dense.length === 0) continue;
        if (tMaster >= s.dense[0].t && tMaster <= s.dense[s.dense.length - 1].t) {
          shot = s;
          break;
        }
      }
      if (!shot) continue;
      // interpolate the dense arc (1 ms)
      const idx = Math.floor((tMaster - shot.dense[0].t) / 0.001);
      const a = shot.dense[Math.min(idx, shot.dense.length - 1)];
      const b = shot.dense[Math.min(idx + 1, shot.dense.length - 1)];
      const f2 = (tMaster - shot.dense[0].t) / 0.001 - idx;
      const P: V3 = [
        a.p[0] + f2 * (b.p[0] - a.p[0]),
        a.p[1] + f2 * (b.p[1] - a.p[1]),
        a.p[2] + f2 * (b.p[2] - a.p[2]),
      ];
      const uv = project(cam, P);
      if (!uv) continue;
      if (uv[0] < 0 || uv[0] >= cam.width || uv[1] < 0 || uv[1] >= cam.height) continue;

      // dropout (contiguous bursts, like a real detector losing the ball)
      const inBurst = Math.sin(tMaster * 3.7 + ci * 1.3) > 0.982;
      if (rng.chance(dropout) || inBurst) continue;

      // noise grows a little with distance from the image centre (a proxy for
      // focus and motion blur)
      const dc = Math.hypot((uv[0] - cam.width / 2) / cam.width, (uv[1] - cam.height / 2) / cam.height);
      const noise = pixelNoise * (1 + 1.4 * dc);
      let u = uv[0] + rng.gauss(0, noise) + bu;
      let v = uv[1] + rng.gauss(0, noise) + bv;
      // motion blur correlates errors along the direction of travel
      const speedPx = 0; // approximate below via neighbour
      void speedPx;

      let conf = 0.6 + 0.4 * Math.exp(-dc * 2) + rng.gauss(0, 0.05);
      conf = Math.max(0.05, Math.min(1, conf));

      // gross false detections
      if (rng.chance(outlierRate)) {
        u += rng.gauss(0, 40);
        v += rng.gauss(0, 40);
        conf *= 0.4;
      }
      points.push({ frame: f, t: tCam, u, v, conf });
    }
    return { cameraId: r.id, points, fps: r.fps };
  });

  const cameras: CameraCalibration[] = exported.map((c) => ({
    camera: c,
    calibratedAt: Date.now(),
    rmsPx: 0,
    clicks: [],
    fromFile: true,
  }));

  const session: SessionData = {
    meta: {
      id: `gen-${opts.seed}`,
      name: `合成训练 (${opts.shots} 拍)`,
      venue: '省队网球训练场',
      date: new Date(2026, 10, 28).toISOString().slice(0, 10),
      players: ['A·近端', 'B·远端'],
      notes: '物理模型生成的测试数据，含噪声、丢帧与误检',
      createdAt: Date.now(),
      source: 'generated',
    },
    cameras,
    tracks,
    rallies: [],
    paths: {},
  };

  return { session, cams, exported, shots };
}
