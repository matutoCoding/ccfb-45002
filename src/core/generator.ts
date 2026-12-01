import type {
  CameraCalib, CameraIntrinsics, CourtDef, GroundTruthBundle, GroundTruthShot,
  Obs2D, Player, RawSession, ShotKind, Vec3,
} from '../types';
import { DEFAULT_SOLVER_SETTINGS } from '../types';
import { Rng, m3, v3 } from './math3d';
import { cameraCenter, projectPoint } from './camera';
import { bounceVelocity, integrateFlight, type FlightState } from './physics';
import { STANDARD_COURT } from './court';

export interface GeneratorOptions {
  seed: number;
  shots: number;
  fps: number;
  /** 像素检测噪声 σ(px) */
  noisePx: number;
  /** 单相机丢帧率 */
  dropRate: number;
  /** 时钟偏移范围(秒) */
  clockJitter: number;
}

export const DEFAULT_GEN_OPTIONS: GeneratorOptions = {
  seed: 20261202,
  shots: 200,
  fps: 120,
  // 亚像素质心检测的现实噪声水平; 高速相机 + 分割质心可达 0.15~0.25px
  noisePx: 0.15,
  dropRate: 0.05,
  clockJitter: 0.004,
};

function lookAt(eye: Vec3, target: Vec3): { R: number[]; t: Vec3 } {
  // OpenCV 相机系: z 沿视线向前, x 右, y 下
  const z = v3.normalize(v3.sub(target, eye));
  const x = v3.normalize(v3.cross(z, [0, 0, 1]));
  const y = v3.cross(z, x);
  // 行优先: 相机坐标轴在世界系下的投影
  const R = [
    x[0], x[1], x[2],
    y[0], y[1], y[2],
    z[0], z[1], z[2],
  ];
  const t = v3.scale(m3.mulV(R, eye), -1);
  return { R, t };
}

export function buildCameras(court: CourtDef): CameraCalib[] {
  // 高位俯拍布局: 后撤 20m、架高 11m, 保证全场任意位置交会角 ≥ 5°
  const hL = court.length / 2 + 8.1;
  const hW = court.doublesWidth / 2 + 3.5;
  const positions: { id: string; name: string; pos: Vec3 }[] = [
    { id: 'cam-NW', name: '近端左侧', pos: [-hW, -hL, 11] },
    { id: 'cam-NE', name: '近端右侧', pos: [hW, -hL, 11] },
    { id: 'cam-SW', name: '远端左侧', pos: [-hW, hL, 11] },
    { id: 'cam-SE', name: '远端右侧', pos: [hW, hL, 11] },
  ];
  const width = 2560;
  const height = 1440;
  const intrinsics = (): CameraIntrinsics => ({
    fx: 2350,
    fy: 2350,
    cx: width / 2,
    cy: height / 2,
    k1: -0.08,
    k2: 0.015,
    p1: 0.0006,
    p2: -0.0004,
    width,
    height,
  });
  return positions.map((p) => ({
    id: p.id,
    name: p.name,
    intrinsics: intrinsics(),
    extrinsics: lookAt(p.pos, [0, 0, 1]),
  }));
}

/** 给外参加可控扰动, 模拟待标定的导入文件 */
export function perturbCalibration(calibs: CameraCalib[], rng: Rng, angleRad = 0.012, trans = 0.15): CameraCalib[] {
  return calibs.map((c) => {
    const rv: Vec3 = [rng.gaussian(angleRad), rng.gaussian(angleRad), rng.gaussian(angleRad)];
    const dR = m3.fromRodrigues(rv);
    const R = m3.mul(dR, c.extrinsics.R);
    const t = v3.add(c.extrinsics.t, [rng.gaussian(trans), rng.gaussian(trans), rng.gaussian(trans)]);
    return { ...c, extrinsics: { R, t } };
  });
}

interface BallState {
  t: number;
  p: Vec3;
  v: Vec3;
  omega: Vec3;
}

/** 构造一拍: 返回初始状态与真值 */
function buildShot(
  rng: Rng,
  index: number,
  players: Player[],
  court: CourtDef,
  prevEnd: BallState | null,
  isServe: boolean,
  serveNumber: 1 | 2,
  lastPlayerId: string | undefined,
): { state: FlightState; truth: GroundTruthShot; endAfterBounce: BallState } {
  const hL = court.length / 2;
  const hS = court.singlesWidth / 2;
  const sl = court.serviceLineDist;
  let server: Player;
  if (isServe) server = players[index % 2];
  else server = players.find((p) => p.id !== lastPlayerId) ?? players[0];
  const side = server.side;
  const dir = side === 'near' ? 1 : -1;

  let hitPos: Vec3;
  let target: Vec3;
  let speed: number;
  let omega: Vec3;
  let kind: ShotKind;

  if (isServe) {
    hitPos = [rng.uniform(-1.6, 1.6), side === 'near' ? -hL - 0.6 : hL + 0.6, rng.uniform(2.55, 2.95)];
    // 85% 发对角, 落点在发球区内
    const cross = rng.next() < 0.85;
    const tx = rng.uniform(-hS + 0.4, hS - 0.4) * (cross ? (side === 'near' ? 1 : -1) : 1);
    target = [tx, dir * rng.uniform(sl + 0.2, hL - 0.25), court.ballRadius];
    speed = serveNumber === 1 ? rng.uniform(38, 50) : rng.uniform(30, 38);
    const topspin = serveNumber === 1 ? rng.uniform(120, 260) : rng.uniform(220, 380);
    omega = [rng.gaussian(40), rng.gaussian(40), topspin * dir];
    kind = 'serve';
  } else {
    hitPos = prevEnd
      ? [
          prevEnd.p[0] + rng.gaussian(0.4),
          prevEnd.p[1] * 0.4 + (side === 'near' ? -hL * 0.55 : hL * 0.55),
          rng.uniform(0.8, 1.15),
        ]
      : [rng.uniform(-2, 2), side === 'near' ? -hL * 0.6 : hL * 0.6, 1.0];
    // 25% 压线目标
    if (rng.next() < 0.25) {
      const pick = rng.int(3);
      if (pick === 0) target = [(rng.next() < 0.5 ? -hS : hS) + rng.gaussian(0.05), rng.uniform(-hL + 1, hL - 1), court.ballRadius];
      else if (pick === 1) target = [rng.uniform(-hS + 0.5, hS - 0.5), dir * (hL + rng.gaussian(0.05)), court.ballRadius];
      else target = [rng.uniform(-hS + 0.3, hS - 0.3), dir * (sl + rng.gaussian(0.05)), court.ballRadius];
    } else {
      target = [rng.uniform(-hS + 0.3, hS - 0.3), dir * rng.uniform(2, hL - 0.4), court.ballRadius];
    }
    speed = rng.uniform(22, 38);
    kind = rng.next() < 0.55 ? 'forehand' : 'backhand';
    const top = rng.uniform(80, 320);
    // 正手上旋与反拍旋转方向相反(绕 z 轴)
    omega = kind === 'forehand'
      ? [rng.gaussian(30), rng.gaussian(30), top * dir]
      : [rng.gaussian(30), rng.gaussian(30), -top * dir * 0.7];
  }

  // 由目标点反解初速度: 先直线估计, 物理积分后用二分修正俯仰
  const horizontal = Math.hypot(target[0] - hitPos[0], target[1] - hitPos[1]);
  const tFlight = horizontal / (speed * 0.92);
  const vx = (target[0] - hitPos[0]) / tFlight;
  const vy = (target[1] - hitPos[1]) / tFlight;
  const vzGuess = ((target[2] - hitPos[2]) + 0.5 * 9.81 * tFlight * tFlight) / tFlight;
  const v0 = tuneLaunch([vx, vy, vzGuess], hitPos, omega, target, court);

  const state: FlightState = { p: hitPos, v: v0, omega };
  const truth: GroundTruthShot = {
    index,
    playerId: server.id,
    kind,
    serveNumber: isServe ? serveNumber : undefined,
    tHit: 0,
    hitPos: v3.copy(hitPos),
    v0: v3.copy(v0),
    omega: v3.copy(omega),
    tBounce: 0,
    bouncePos: [0, 0, 0],
  };
  const flight = integrateFlight(state, court.ballRadius, DEFAULT_SOLVER_SETTINGS, 6);
  if (!flight.groundHit) {
    throw new Error(`shot ${index} 未能在 6s 内落地, 请检查发射参数`);
  }
  const gh = flight.groundHit;
  truth.tBounce = gh.t;
  truth.bouncePos = v3.copy(gh.p);
  const { v: vb, omega: ob } = bounceVelocity(gh.v, omega);
  const endAfterBounce: BallState = { t: gh.t, p: v3.copy(gh.p), v: vb, omega: ob };
  return { state, truth, endAfterBounce };
}

/** 二分调整 vz 使落点水平距离匹配目标 */
function tuneLaunch(vxy: Vec3, p0: Vec3, omega: Vec3, target: Vec3, court: CourtDef): Vec3 {
  let lo = -8;
  let hi = 22;
  const base = [vxy[0], vxy[1], 0] as Vec3;
  const targetDist = Math.hypot(target[0] - p0[0], target[1] - p0[1]);
  let last = (lo + hi) / 2;
  for (let i = 0; i < 30; i++) {
    const vz = (lo + hi) / 2;
    last = vz;
    const st: FlightState = { p: p0, v: [base[0], base[1], vz], omega };
    const r = integrateFlight(st, court.ballRadius, DEFAULT_SOLVER_SETTINGS, 6);
    if (!r.groundHit) {
      lo = vz; // 没落地说明太平/太朝下飞出场外, 抬高
      continue;
    }
    const bp = r.groundHit.p;
    const dist = Math.hypot(bp[0] - p0[0], bp[1] - p0[1]);
    if (Math.hypot(bp[0] - target[0], bp[1] - target[1]) < 0.02) {
      return [base[0], base[1], vz];
    }
    if (dist > targetDist) hi = vz;
    else lo = vz;
  }
  return [base[0], base[1], last];
}

export interface GeneratedSession {
  calibration: CameraCalib[];
  calibrationRaw: CameraCalib[];
  session: RawSession;
  players: Player[];
  court: CourtDef;
  /** 稠密真值轨迹(回放/验证用) */
  truthTrajectory: { t: number; pos: Vec3 }[];
}

export function generateSession(opts: GeneratorOptions = DEFAULT_GEN_OPTIONS): GeneratedSession {
  const rng = new Rng(opts.seed);
  const court = STANDARD_COURT;
  const players: Player[] = [
    { id: 'p-near', name: '球员 A(近侧)', side: 'near' },
    { id: 'p-far', name: '球员 B(远侧)', side: 'far' },
  ];
  const calibTruth = buildCameras(court);
  const calibrationRaw = perturbCalibration(calibTruth, rng);

  const shots: GroundTruthShot[] = [];
  const dense: { t: number; pos: Vec3 }[] = [];
  let clock = 0;
  let prevEnd: BallState | null = null;
  let rallyRemaining = 0;
  let serveNumber: 1 | 2 = 1;
  let lastPlayerId: string | undefined;

  for (let i = 0; i < opts.shots; i++) {
    const isServe = rallyRemaining <= 0;
    if (isServe) {
      serveNumber = rng.next() < 0.72 ? 1 : 2;
      rallyRemaining = Math.round(rng.uniform(2, 6));
      clock += rng.uniform(1.0, 1.8);
    }
    const { state, truth, endAfterBounce } = buildShot(
      rng, i, players, court, prevEnd, isServe, serveNumber, lastPlayerId,
    );
    lastPlayerId = truth.playerId;
    truth.tHit = clock;
    const flight = integrateFlight(state, court.ballRadius, DEFAULT_SOLVER_SETTINGS, 6);
    for (const st of flight.states) dense.push({ t: clock + st.t, pos: st.p });
    if (flight.groundHit) {
      // 反弹后继续飞 0.35s, 保证观测覆盖完整弧段
      const post: FlightState = { p: flight.groundHit.p, v: endAfterBounce.v, omega: endAfterBounce.omega };
      const postFlight = integrateFlight(post, court.ballRadius, DEFAULT_SOLVER_SETTINGS, 0.5);
      for (const st of postFlight.states) {
        if (st.t < 0.02) continue;
        dense.push({ t: clock + flight.groundHit.t + st.t, pos: st.p });
      }
      truth.tBounce = clock + flight.groundHit.t;
      truth.bouncePos = v3.copy(flight.groundHit.p);
    }
    shots.push(truth);
    clock = truth.tBounce + rng.uniform(0.45, 0.8);
    prevEnd = { ...endAfterBounce, t: truth.tBounce };
    rallyRemaining -= 1;
    serveNumber = 1;
  }

  // ---- 四路投影 + 噪声 + 丢帧 ----
  const clockOffsets: Record<string, number> = {};
  const tracks = calibTruth.map((cam) => {
    const off = rng.gaussian(opts.clockJitter);
    clockOffsets[cam.id] = off;
    const period = 1 / opts.fps;
    const t0 = Math.ceil((dense[0].t - off) / period) * period + off;
    const obs: Obs2D[] = [];
    let dropRun = 0;
    for (let t = t0; t <= dense[dense.length - 1].t; t += period) {
      const pos = sampleDense(dense, t);
      if (!pos) continue;
      if (rng.next() < opts.dropRate) {
        dropRun += 1;
        if (dropRun <= 4) continue;
      }
      dropRun = 0;
      const pr = projectPoint(pos, cam);
      const K = cam.intrinsics;
      // 真实检测器只返回画面内且位于相机前方的检测
      if (
        pr.depth <= 1 ||
        pr.u < 0 || pr.u >= K.width ||
        pr.v < 0 || pr.v >= K.height
      ) {
        continue;
      }
      const jitterU = rng.gaussian(opts.noisePx);
      const jitterV = rng.gaussian(opts.noisePx);
      const outlier = rng.next() < 0.004 ? rng.gaussian(opts.noisePx * 4) : 0;
      obs.push({
        t: t + off,
        u: pr.u + jitterU + outlier,
        v: pr.v + jitterV,
        conf: Math.min(1, Math.max(0.35, 0.92 + rng.gaussian(0.05))),
      });
    }
    return { cameraId: cam.id, observations: obs };
  });

  const truth: GroundTruthBundle = {
    shots,
    cameraPositions: Object.fromEntries(calibTruth.map((c) => [c.id, cameraCenter(c)])),
    noisePx: opts.noisePx,
    dropRate: opts.dropRate,
    seed: opts.seed,
  };

  const session: RawSession = {
    id: `session-${opts.seed}`,
    recordId: '',
    fps: opts.fps,
    clockOffsets,
    tracks,
    truth,
  };

  return { calibration: calibTruth, calibrationRaw, session, players, court, truthTrajectory: dense };
}

function sampleDense(dense: { t: number; pos: Vec3 }[], t: number): Vec3 | null {
  // 稠密序列 1ms 间隔, 直接最近邻(误差 <1ms)
  let lo = 0;
  let hi = dense.length - 1;
  if (t < dense[0].t || t > dense[hi].t) return null;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (dense[mid].t <= t) lo = mid;
    else hi = mid;
  }
  const a = dense[lo];
  const b = dense[hi];
  const f = b.t === a.t ? 0 : (t - a.t) / (b.t - a.t);
  return v3.lerp(a.pos, b.pos, f);
}
