import type { SolverSettings, Vec3 } from '../types';
import { v3 } from './math3d';

export interface FlightState {
  p: Vec3;
  v: Vec3;
  omega: Vec3;
}

/**
 * 球心加速度:
 * 重力 + 二次空气阻力 (-k_d·|v|·v) + 马格努斯力 (k_m·(ω×v))
 */
export function acceleration(v: Vec3, omega: Vec3, s: SolverSettings): Vec3 {
  const speed = v3.norm(v);
  const drag = v3.scale(v, -s.dragK * speed);
  const magnus = v3.scale(v3.cross(omega, v), s.magnusK);
  return [drag[0] + magnus[0], drag[1] + magnus[1], drag[2] - s.gravity + magnus[2]];
}

function deriv(st: FlightState, s: SolverSettings): { dp: Vec3; dv: Vec3 } {
  return { dp: st.v, dv: acceleration(st.v, st.omega, s) };
}

/** 固定步长 RK4 推进 */
export function rk4Step(st: FlightState, dt: number, s: SolverSettings): FlightState {
  const k1 = deriv(st, s);
  const s2: FlightState = {
    p: v3.add(st.p, v3.scale(k1.dp, dt / 2)),
    v: v3.add(st.v, v3.scale(k1.dv, dt / 2)),
    omega: st.omega,
  };
  const k2 = deriv(s2, s);
  const s3: FlightState = {
    p: v3.add(st.p, v3.scale(k2.dp, dt / 2)),
    v: v3.add(st.v, v3.scale(k2.dv, dt / 2)),
    omega: st.omega,
  };
  const k3 = deriv(s3, s);
  const s4: FlightState = {
    p: v3.add(st.p, v3.scale(k3.dp, dt)),
    v: v3.add(st.v, v3.scale(k3.dv, dt)),
    omega: st.omega,
  };
  const k4 = deriv(s4, s);
  return {
    p: v3.add(
      st.p,
      v3.scale(
        v3.add(
          v3.add(k1.dp, v3.scale(k2.dp, 2)),
          v3.add(v3.scale(k3.dp, 2), k4.dp),
        ),
        dt / 6,
      ),
    ),
    v: v3.add(
      st.v,
      v3.scale(
        v3.add(
          v3.add(k1.dv, v3.scale(k2.dv, 2)),
          v3.add(v3.scale(k3.dv, 2), k4.dv),
        ),
        dt / 6,
      ),
    ),
    omega: st.omega,
  };
}

export interface IntegrationResult {
  states: { t: number; p: Vec3; v: Vec3 }[];
  /** 首次触地时刻(球心 z = ballRadius), 无则 null */
  groundHit: { t: number; p: Vec3; v: Vec3 } | null;
}

/**
 * 自适应积分直到出界/触地/超时。
 * 常规 5ms 步长(RK4 对该尺度精度足够), 触地后二分细化到微秒级。
 */
export function integrateFlight(
  st0: FlightState,
  ballRadius: number,
  s: SolverSettings,
  maxT = 6,
): IntegrationResult {
  const dt = 0.005;
  const states = [{ t: 0, p: v3.copy(st0.p), v: v3.copy(st0.v) }];
  let cur = st0;
  let t = 0;
  let groundHit: IntegrationResult['groundHit'] = null;

  while (t < maxT) {
    const next = rk4Step(cur, dt, s);
    const nt = t + dt;
    if (next.p[2] <= ballRadius && next.v[2] < 0) {
      // 区间内二分, 每次中点用一次 RK4 子步
      let loT = t;
      let loSt = cur;
      let hiT = nt;
      let hiSt = next;
      for (let i = 0; i < 18; i++) {
        const mt = (loT + hiT) / 2;
        const mid = rk4Step(loSt, mt - loT, s);
        if (mid.p[2] > ballRadius) {
          loT = mt;
          loSt = mid;
        } else {
          hiT = mt;
          hiSt = mid;
        }
      }
      groundHit = { t: hiT, p: v3.copy(hiSt.p), v: v3.copy(hiSt.v) };
      states.push({ t: hiT, p: v3.copy(hiSt.p), v: v3.copy(hiSt.v) });
      break;
    }
    cur = next;
    t = nt;
    states.push({ t, p: v3.copy(cur.p), v: v3.copy(cur.v) });
    if (Math.abs(cur.p[0]) > 40 || Math.abs(cur.p[1]) > 60) break;
  }
  return { states, groundHit };
}

/** 从给定状态用 RK4 推进指定时长(内部 5ms) */
export function propagate(st0: FlightState, duration: number, s: SolverSettings): FlightState {
  const dt = 0.005;
  let cur = st0;
  let remaining = duration;
  while (remaining > 1e-12) {
    const h = Math.min(dt, remaining);
    cur = rk4Step(cur, h, s);
    remaining -= h;
  }
  return cur;
}

/**
 * 单次扫掠积分, 在给定相对时刻序列上取状态(线性插值)。
 * times 需升序; 相比逐点从零积分把 O(n²) 降为 O(n)。
 */
export function propagateAtTimes(
  st0: FlightState,
  times: number[],
  s: SolverSettings,
  step = 0.01,
): { p: Vec3; v: Vec3 }[] {
  const out: { p: Vec3; v: Vec3 }[] = new Array(times.length);
  let cur = st0;
  let tCur = 0;
  let prev = { t: 0, st: st0 };
  let ti = 0;
  while (ti < times.length) {
    const target = times[ti];
    while (tCur < target - 1e-12) {
      const h = Math.min(step, target - tCur);
      prev = { t: tCur, st: cur };
      cur = rk4Step(cur, h, s);
      tCur += h;
    }
    // tCur >= target, 在 [prev, cur] 间插值
    const span = tCur - prev.t;
    const f = span > 1e-15 ? (target - prev.t) / span : 0;
    out[ti] = {
      p: v3.lerp(prev.st.p, cur.p, f),
      v: v3.lerp(prev.st.v, cur.v, f),
    };
    ti += 1;
  }
  return out;
}

/** 地面反弹: 法向恢复系数 + 切向摩擦, 旋转简化处理 */
export function bounceVelocity(
  vIn: Vec3,
  omega: Vec3,
): { v: Vec3; omega: Vec3 } {
  const restitution = 0.78; // 硬地场
  const friction = 0.65;
  const vx = vIn[0] * (1 - friction * 0.35);
  const vy = vIn[1] * (1 - friction * 0.35);
  const vz = -vIn[2] * restitution;
  // 反弹后旋转部分衰减并加入滚动分量
  const omegaOut: Vec3 = [
    omega[0] * 0.85 + vy * 18,
    omega[1] * 0.85 - vx * 18,
    omega[2] * 0.6,
  ];
  return { v: [vx, vy, Math.max(vz, 0.5)], omega: omegaOut };
}
