import type { Mat3, Vec3 } from '../types';

export const v3 = {
  add: (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]],
  sub: (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
  scale: (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s],
  dot: (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
  cross: (a: Vec3, b: Vec3): Vec3 => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ],
  norm: (a: Vec3): number => Math.hypot(a[0], a[1], a[2]),
  normalize(a: Vec3): Vec3 {
    const n = Math.hypot(a[0], a[1], a[2]) || 1;
    return [a[0] / n, a[1] / n, a[2] / n];
  },
  lerp: (a: Vec3, b: Vec3, t: number): Vec3 => [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ],
  copy: (a: Vec3): Vec3 => [a[0], a[1], a[2]],
  zero: (): Vec3 => [0, 0, 0],
};

/** 3x3 行优先 */
export const m3 = {
  identity: (): Mat3 => [1, 0, 0, 0, 1, 0, 0, 0, 1],
  mul: (a: Mat3, b: Mat3): Mat3 => {
    const r = new Array(9).fill(0) as Mat3;
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) {
        r[i * 3 + j] =
          a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
      }
    }
    return r;
  },
  mulV: (a: Mat3, v: Vec3): Vec3 => [
    a[0] * v[0] + a[1] * v[1] + a[2] * v[2],
    a[3] * v[0] + a[4] * v[1] + a[5] * v[2],
    a[6] * v[0] + a[7] * v[1] + a[8] * v[2],
  ],
  transpose: (a: Mat3): Mat3 => [a[0], a[3], a[6], a[1], a[4], a[7], a[2], a[5], a[8]],
  /** 罗德里格斯旋转向量 -> 矩阵 */
  fromRodrigues(r: Vec3): Mat3 {
    const theta = Math.hypot(r[0], r[1], r[2]);
    if (theta < 1e-12) return m3.identity();
    const k = v3.scale(r, 1 / theta);
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    const C = 1 - c;
    const x = k[0], y = k[1], z = k[2];
    return [
      c + x * x * C, x * y * C - z * s, x * z * C + y * s,
      y * x * C + z * s, c + y * y * C, y * z * C - x * s,
      z * x * C - y * s, z * y * C + x * s, c + z * z * C,
    ];
  },
  /** 矩阵 -> 旋转向量 */
  toRodrigues(a: Mat3): Vec3 {
    const tr = a[0] + a[4] + a[8];
    const cosTheta = Math.min(1, Math.max(-1, (tr - 1) / 2));
    const theta = Math.acos(cosTheta);
    if (theta < 1e-9) return [0, 0, 0];
    const d = 1 / (2 * Math.sin(theta));
    return [
      (a[7] - a[5]) * d * theta,
      (a[2] - a[6]) * d * theta,
      (a[3] - a[1]) * d * theta,
    ];
  },
};

/** 确定性 PRNG (mulberry32) */
export class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0;
  }
  next(): number {
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  uniform(min = 0, max = 1): number {
    return min + (max - min) * this.next();
  }
  int(maxExclusive: number): number {
    return Math.floor(this.next() * maxExclusive);
  }
  /** Box-Muller 标准正态 */
  gaussian(sigma = 1): number {
    const u1 = Math.max(this.next(), 1e-12);
    const u2 = this.next();
    return sigma * Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  }
  pick<T>(arr: T[]): T {
    return arr[this.int(arr.length)];
  }
}

/** 逆误差函数(Abromowitz 近似) */
export function normInv(p: number): number {
  const a = [
    -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
    1.38357751867269e2, -3.066479806614716e1, 2.506628277459239,
  ];
  const b = [
    -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
    6.680131188771972e1, -1.328068155288572e1,
  ];
  const c = [
    -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838,
    -2.549732539343734, 4.374664141464968, 2.938163982698783,
  ];
  const d = [
    7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996,
    3.754408661907416,
  ];
  const plow = 0.02425;
  const phigh = 1 - plow;
  let q: number, r: number;
  if (p < plow) {
    q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > phigh) {
    q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) /
      ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  q = p - 0.5;
  r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q /
    (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/** n 维通用高斯-牛顿/LM: 最小化 sum r_i², 数值雅可比 */
export interface LmResult {
  x: number[];
  cost: number;
  /** 参数协方差估计 (sigma²·(JᵀJ)^-1), n*n 行优先 */
  cov: number[];
  rms: number;
  iterations: number;
}

export function levenbergMarquardt(
  residualsFn: (x: number[]) => number[],
  x0: number[],
  opts: { maxIter?: number; tol?: number; eps?: number; lambda0?: number; weights?: number[] } = {},
): LmResult {
  const maxIter = opts.maxIter ?? 30;
  const tol = opts.tol ?? 1e-9;
  const eps = opts.eps ?? 1e-7;
  const weights = opts.weights;
  const wOf = (i: number): number => (weights ? weights[i] ?? 1 : 1);
  const n = x0.length;
  let x = x0.slice();
  let r = residualsFn(x);
  let m = r.length;
  let cost = r.reduce((s, v, i) => s + wOf(i) * v * v, 0);
  let lambda = opts.lambda0 ?? 1e-3;

  const jacobian = (xv: number[], rv: number[]): number[][] => {
    const J: number[][] = Array.from({ length: m }, () => new Array(n).fill(0));
    for (let j = 0; j < n; j++) {
      const h = Math.max(eps, Math.abs(xv[j]) * eps);
      const xp = xv.slice();
      xp[j] += h;
      const rp = residualsFn(xp);
      for (let i = 0; i < m; i++) J[i][j] = (rp[i] - rv[i]) / h;
    }
    return J;
  };

  let iter = 0;
  for (; iter < maxIter; iter++) {
    const J = jacobian(x, r);
    const JtJ = new Array(n * n).fill(0);
    const Jtr = new Array(n).fill(0);
    for (let i = 0; i < m; i++) {
      const wi = wOf(i);
      for (let a = 0; a < n; a++) {
        Jtr[a] += wi * J[i][a] * r[i];
        for (let b = 0; b < n; b++) JtJ[a * n + b] += wi * J[i][a] * J[i][b];
      }
    }
    const A0 = JtJ.slice();
    let accepted = false;
    for (let inner = 0; inner < 12 && !accepted; inner++) {
      const A = A0.slice();
      for (let a = 0; a < n; a++) A[a * n + a] += lambda * (A0[a * n + a] || 1);
      const dx = solveLinear(A, Jtr.map((v) => -v), n);
      if (!dx) {
        lambda *= 10;
        continue;
      }
      const xn = x.map((v, i) => v + dx[i]);
      const rn = residualsFn(xn);
      const costN = rn.reduce((s, v, i) => s + wOf(i) * v * v, 0);
      if (costN < cost) {
        const step = Math.hypot(...dx);
        x = xn;
        r = rn;
        cost = costN;
        lambda = Math.max(lambda / 3, 1e-10);
        accepted = true;
        if (step < tol * (1 + Math.hypot(...x))) return finish(x, r, cost, J, iter + 1, weights);
      } else {
        lambda *= 10;
      }
    }
    if (!accepted) break;
  }
  const J = jacobian(x, r);
  return finish(x, r, cost, J, iter, weights);
}

function finish(x: number[], r: number[], cost: number, J: number[][], iterations: number, weights?: number[]): LmResult {
  const n = x.length;
  const m = r.length;
  const JtJ = new Array(n * n).fill(0);
  for (let i = 0; i < m; i++) {
    const wi = weights ? weights[i] ?? 1 : 1;
    for (let a = 0; a < n; a++) {
      for (let b = 0; b < n; b++) JtJ[a * n + b] += wi * J[i][a] * J[i][b];
    }
  }
  const dof = Math.max(1, m - n);
  const sigma2 = cost / dof;
  let cov = new Array(n * n).fill(0);
  const inv = invertMatrix(JtJ, n);
  if (inv) cov = inv.map((v) => v * sigma2);
  return { x, cost, cov, rms: Math.sqrt(cost / Math.max(m, 1)), iterations };
}

/** 高斯消元解 Ax=b, A 为 n*n 行优先扁平数组 */
export function solveLinear(A: number[], b: number[], n: number): number[] | null {
  const M: number[][] = [];
  for (let i = 0; i < n; i++) {
    M.push([...A.slice(i * n, (i + 1) * n), b[i]]);
  }
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let i = col + 1; i < n; i++) {
      if (Math.abs(M[i][col]) > Math.abs(M[piv][col])) piv = i;
    }
    if (Math.abs(M[piv][col]) < 1e-14) return null;
    [M[col], M[piv]] = [M[piv], M[col]];
    for (let i = 0; i < n; i++) {
      if (i === col) continue;
      const f = M[i][col] / M[col][col];
      for (let j = col; j <= n; j++) M[i][j] -= f * M[col][j];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

export function invertMatrix(A: number[], n: number): number[] | null {
  const out = new Array(n * n).fill(0);
  for (let col = 0; col < n; col++) {
    const b = new Array(n).fill(0).map((_, i) => (i === col ? 1 : 0));
    const x = solveLinear(A.slice(), b, n);
    if (!x) return null;
    for (let i = 0; i < n; i++) out[i * n + col] = x[i];
  }
  return out;
}

export function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

export function mean(xs: number[]): number {
  return xs.length ? xs.reduce((s, v) => s + v, 0) / xs.length : 0;
}

export function std(xs: number[]): number {
  if (xs.length < 2) return 0;
  const mu = mean(xs);
  return Math.sqrt(xs.reduce((s, v) => s + (v - mu) ** 2, 0) / (xs.length - 1));
}

export function median(xs: number[]): number {
  const s = xs.slice().sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}
