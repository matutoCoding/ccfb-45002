/**
 * Minimal linear algebra used by the reconstruction pipeline.
 * Everything is plain number arrays / Float64Array for speed inside the worker.
 */

export type V2 = [number, number];
export type V3 = [number, number, number];

export const v3 = (x = 0, y = 0, z = 0): V3 => [x, y, z];
export const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const len = (a: V3): number => Math.hypot(a[0], a[1], a[2]);
export const norm = (a: V3): V3 => {
  const l = len(a);
  return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0];
};
export const lerp3 = (a: V3, b: V3, t: number): V3 => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];
export const dist3 = (a: V3, b: V3): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** Hermite interpolation using position + velocity at both ends (accurate for trajectories). */
export function hermite(p0: V3, v0: V3, p1: V3, v1: V3, h: number, t: number): V3 {
  const s = t / h;
  const s2 = s * s;
  const s3 = s2 * s;
  const h00 = 2 * s3 - 3 * s2 + 1;
  const h10 = s3 - 2 * s2 + s;
  const h01 = -2 * s3 + 3 * s2;
  const h11 = s3 - s2;
  return [
    h00 * p0[0] + h10 * h * v0[0] + h01 * p1[0] + h11 * h * v1[0],
    h00 * p0[1] + h10 * h * v0[1] + h01 * p1[1] + h11 * h * v1[1],
    h00 * p0[2] + h10 * h * v0[2] + h01 * p1[2] + h11 * h * v1[2],
  ];
}

/** 3x3 matrices, row-major, flat length-9 arrays. */
export type Mat3 = number[]; // [m00,m01,m02, m10,...]

export const I3 = (): Mat3 => [1, 0, 0, 0, 1, 0, 0, 0, 1];

export const mat3MulVec = (m: Mat3, v: V3): V3 => [
  m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
  m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
  m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
];

export const mat3MulMat = (a: Mat3, b: Mat3): Mat3 => {
  const o = new Array<number>(9).fill(0);
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++) {
      let s = 0;
      for (let k = 0; k < 3; k++) s += a[i * 3 + k] * b[k * 3 + j];
      o[i * 3 + j] = s;
    }
  return o;
};

export const mat3Transpose = (m: Mat3): Mat3 => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];

export function mat3Det(m: Mat3): number {
  return (
    m[0] * (m[4] * m[8] - m[5] * m[7]) -
    m[1] * (m[3] * m[8] - m[5] * m[6]) +
    m[2] * (m[3] * m[7] - m[4] * m[6])
  );
}

export function mat3Inv(m: Mat3): Mat3 {
  const d = mat3Det(m);
  if (Math.abs(d) < 1e-18) throw new Error('singular 3x3');
  const id = 1 / d;
  return [
    (m[4] * m[8] - m[5] * m[7]) * id,
    (m[2] * m[7] - m[1] * m[8]) * id,
    (m[1] * m[5] - m[2] * m[4]) * id,
    (m[5] * m[6] - m[3] * m[8]) * id,
    (m[0] * m[8] - m[2] * m[6]) * id,
    (m[2] * m[3] - m[0] * m[5]) * id,
    (m[3] * m[7] - m[4] * m[6]) * id,
    (m[1] * m[6] - m[0] * m[7]) * id,
    (m[0] * m[4] - m[1] * m[3]) * id,
  ];
}

/** Rotation matrix from axis-angle (Rodrigues). */
export function rodrigues(w: V3): Mat3 {
  const th = len(w);
  if (th < 1e-12) return I3();
  const kx = w[0] / th,
    ky = w[1] / th,
    kz = w[2] / th;
  const c = Math.cos(th),
    s = Math.sin(th),
    C = 1 - c;
  return [
    c + kx * kx * C,
    kx * ky * C - kz * s,
    kx * kz * C + ky * s,
    ky * kx * C + kz * s,
    c + ky * ky * C,
    ky * kz * C - kx * s,
    kz * kx * C - ky * s,
    kz * ky * C + kx * s,
    c + kz * kz * C,
  ];
}

/** Inverse of Rodrigues: rotation matrix -> axis-angle vector. */
export function invRodrigues(R: Mat3): V3 {
  const tr = R[0] + R[4] + R[8];
  const cos = Math.min(1, Math.max(-1, (tr - 1) / 2));
  const th = Math.acos(cos);
  if (th < 1e-8) return [0, 0, 0];
  if (Math.PI - th < 1e-6) {
    // 180 degrees: extract axis from the diagonal
    const x = Math.sqrt(Math.max(0, (R[0] + 1) / 2));
    const y = Math.sqrt(Math.max(0, (R[4] + 1) / 2));
    const z = Math.sqrt(Math.max(0, (R[8] + 1) / 2));
    const sx = R[5] - R[7] >= 0 ? 1 : -1;
    const sy = R[6] - R[2] >= 0 ? 1 : -1;
    const sz = R[1] - R[3] >= 0 ? 1 : -1;
    return norm([x * sx, y * sy, z * sz]).map((v) => v * th) as V3;
  }
  const f = th / (2 * Math.sin(th));
  return [(R[7] - R[5]) * f, (R[2] - R[6]) * f, (R[3] - R[1]) * f];
}

/** Re-orthonormalise a rotation matrix (Gram-Schmidt on rows). */
export function orthonormalize(R: Mat3): Mat3 {
  let r0: V3 = [R[0], R[1], R[2]];
  const r1: V3 = [R[3], R[4], R[5]];
  r0 = norm(r0);
  const proj = dot(r1, r0);
  const r1o = norm([r1[0] - proj * r0[0], r1[1] - proj * r0[1], r1[2] - proj * r0[2]]);
  const r2 = cross(r0, r1o);
  return [...r0, ...r1o, ...r2];
}
