/**
 * Pinhole camera with Brown-Conrady distortion, plus the Jacobians needed for
 * bundle-style refinement of the extrinsic parameters.
 *
 * World convention (metres, y up, origin at net centre on the ground plane):
 *   +x : across the court (doubles width)
 *   +z : along the court length
 *   +y : up
 * Baseline planes at z = +-11.885, singles sidelines x = +-4.115.
 */
import type { Mat3, V2, V3 } from './vec.ts';
import {
  I3,
  add,
  cross,
  dot,
  mat3MulMat,
  mat3MulVec,
  mat3Transpose,
  norm,
  rodrigues,
  scale,
  sub,
  orthonormalize,
  invRodrigues,
} from './vec.ts';

export interface Intrinsics {
  fx: number;
  fy: number;
  cx: number;
  cy: number;
  /** radial distortion */
  k1: number;
  k2: number;
  k3: number;
  /** tangential distortion */
  p1: number;
  p2: number;
}

export interface CameraParams {
  id: string;
  width: number;
  height: number;
  intrinsics: Intrinsics;
  /** world -> camera rotation */
  R: Mat3;
  /** world -> camera translation */
  t: V3;
}

export interface CameraPose {
  /** camera centre in world coords */
  center: V3;
  /** unit vector pointing the way the camera looks (world) */
  forward: V3;
  up: V3;
  right: V3;
}

export const emptyIntrinsics = (w: number, h: number): Intrinsics => ({
  fx: 1.2 * w,
  fy: 1.2 * w,
  cx: w / 2,
  cy: h / 2,
  k1: 0,
  k2: 0,
  k3: 0,
  p1: 0,
  p2: 0,
});

export function cameraCenter(cam: CameraParams): V3 {
  // C = -R^T t
  const Rt = mat3Transpose(cam.R);
  const ti = mat3MulVec(Rt, cam.t);
  return scale(ti, -1);
}

export function cameraPose(cam: CameraParams): CameraPose {
  const C = cameraCenter(cam);
  const Rt = mat3Transpose(cam.R);
  // Camera looks down +z in camera space -> world direction = R^T * [0,0,1]
  const forward = norm(mat3MulVec(Rt, [0, 0, 1]));
  const up = norm(mat3MulVec(Rt, [0, -1, 0])); // image y is down
  const right = norm(mat3MulVec(Rt, [1, 0, 0]));
  return { center: C, forward, up, right };
}

/** Apply lens distortion to normalised image coords. */
export function distort(xn: number, yn: number, k: Intrinsics): V2 {
  const r2 = xn * xn + yn * yn;
  const r4 = r2 * r2;
  const r6 = r4 * r2;
  const radial = 1 + k.k1 * r2 + k.k2 * r4 + k.k3 * r6;
  const xd = xn * radial + 2 * k.p1 * xn * yn + k.p2 * (r2 + 2 * xn * xn);
  const yd = yn * radial + k.p1 * (r2 + 2 * yn * yn) + 2 * k.p2 * xn * yn;
  return [xd, yd];
}

/** Invert lens distortion with a few Newton iterations (returns normalised coords). */
export function undistort(xd: number, yd: number, k: Intrinsics): V2 {
  // initial guess
  let x = xd,
    y = yd;
  for (let i = 0; i < 12; i++) {
    const [fx, fy] = distort(x, y, k);
    const ex = fx - xd;
    const ey = fy - yd;
    if (Math.abs(ex) < 1e-14 && Math.abs(ey) < 1e-14) break;
    // numerical Jacobian is plenty here (2x2)
    const h = 1e-7;
    const [fx1, fy1] = distort(x + h, y, k);
    const [fx2, fy2] = distort(x, y + h, k);
    const j00 = (fx1 - fx) / h,
      j10 = (fy1 - fy) / h;
    const j01 = (fx2 - fx) / h;
    const j11 = (fy2 - fy) / h;
    const det = j00 * j11 - j01 * j10;
    if (Math.abs(det) < 1e-16) break;
    x -= (j11 * ex - j01 * ey) / det;
    y -= (-j10 * ex + j00 * ey) / det;
  }
  return [x, y];
}

/** Project a world point to pixels. Returns null if behind the camera. */
export function project(cam: CameraParams, P: V3): V2 | null {
  const pc = add(mat3MulVec(cam.R, P), cam.t);
  if (pc[2] <= 1e-6) return null;
  const xn = pc[0] / pc[2];
  const yn = pc[1] / pc[2];
  const [xd, yd] = distort(xn, yn, cam.intrinsics);
  return [cam.intrinsics.fx * xd + cam.intrinsics.cx, cam.intrinsics.fy * yd + cam.intrinsics.cy];
}

export function projectNoDistort(cam: CameraParams, P: V3): V2 | null {
  const pc = add(mat3MulVec(cam.R, P), cam.t);
  if (pc[2] <= 1e-6) return null;
  return [
    (cam.intrinsics.fx * pc[0]) / pc[2] + cam.intrinsics.cx,
    (cam.intrinsics.fy * pc[1]) / pc[2] + cam.intrinsics.cy,
  ];
}

/** Pixel -> ray in world coordinates. Returns origin (camera centre) and unit direction. */
export function pixelRay(cam: CameraParams, uv: V2): { origin: V3; dir: V3 } {
  const { fx, fy, cx, cy } = cam.intrinsics;
  const xd = (uv[0] - cx) / fx;
  const yd = (uv[1] - cy) / fy;
  const [xn, yn] = undistort(xd, yd, cam.intrinsics);
  const Rt = mat3Transpose(cam.R);
  // camera-space direction, then to world
  const dCam: V3 = [xn, yn, 1];
  const dir = norm(mat3MulVec(Rt, dCam));
  return { origin: cameraCenter(cam), dir };
}

/**
 * Reprojection error of a world point in pixels, given the 6-DoF pose delta applied
 * on the left of the rotation (incremental "right" perturbation in camera frame).
 * Returns [ex, ey].
 */
export function reprojectionResidual(cam: CameraParams, P: V3, uv: V2): V2 {
  const p = project(cam, P);
  if (!p) return [1e6, 1e6];
  return [p[0] - uv[0], p[1] - uv[1]];
}

/**
 * Numerical Jacobian of (u,v) w.r.t. the 6 extrinsic parameters.
 * Parameters: [wx, wy, wz, tx, ty, tz] where R' = exp(w) * R and t' = t + dt.
 * Returns 2x6 row-major.
 */
export function projectJacobianExtrinsic(cam: CameraParams, P: V3): number[] {
  const base = project(cam, P);
  if (!base) return new Array(12).fill(0);
  const J = new Array<number>(12).fill(0);
  const h = 1e-6;
  const R0 = cam.R;
  const t0 = cam.t;
  for (let i = 0; i < 3; i++) {
    const w: V3 = [0, 0, 0];
    w[i] = h;
    const R2 = mat3MulMat(rodrigues(w), R0);
    const cam2 = { ...cam, R: R2 };
    const p = project(cam2, P);
    if (!p) continue;
    J[i] = (p[0] - base[0]) / h;
    J[6 + i] = (p[1] - base[1]) / h;
  }
  for (let i = 0; i < 3; i++) {
    const t: V3 = [t0[0], t0[1], t0[2]];
    t[i] += h;
    const cam2 = { ...cam, t };
    const p = project(cam2, P);
    if (!p) continue;
    J[3 + i] = (p[0] - base[0]) / h;
    J[9 + i] = (p[1] - base[1]) / h;
  }
  return J;
}

/** Apply a 6-vector pose increment to a camera (R <- exp(w)R, t <- t+dt). */
export function applyPoseDelta(cam: CameraParams, d: ArrayLike<number>): CameraParams {
  const w: V3 = [d[0], d[1], d[2]];
  const R = mat3MulMat(rodrigues(w), cam.R);
  const t = add(cam.t, [d[3], d[4], d[5]]);
  return { ...cam, R: orthonormalize(R), t };
}

/**
 * Build a camera that looks from `eye` toward `target`, with a given focal length
 * in pixels. Used by the data generator and by the "place camera" helper in the
 * calibration page.
 */
export function lookAtCamera(
  id: string,
  width: number,
  height: number,
  eye: V3,
  target: V3,
  focalPx: number,
  roll = 0,
): CameraParams {
  const zAxis = norm(sub(target, eye)); // camera looks along +z
  const worldUp: V3 = [0, 1, 0];
  let xAxis = cross(worldUp, zAxis);
  if (dot(xAxis, xAxis) < 1e-9) xAxis = [1, 0, 0];
  xAxis = norm(xAxis);
  let yAxis = norm(cross(zAxis, xAxis));
  if (Math.abs(roll) > 1e-12) {
    // roll about the optical axis
    const c = Math.cos(roll),
      s = Math.sin(roll);
    const x2 = add(scale(xAxis, c), scale(yAxis, s));
    const y2 = add(scale(xAxis, -s), scale(yAxis, c));
    xAxis = x2;
    yAxis = y2;
  }
  const R: Mat3 = [...xAxis, ...yAxis, ...zAxis];
  // camera centre = eye; t = -R * eye
  const t = scale(mat3MulVec(R, eye), -1);
  const k: Intrinsics = { fx: focalPx, fy: focalPx, cx: width / 2, cy: height / 2, k1: 0, k2: 0, k3: 0, p1: 0, p2: 0 };
  return { id, width, height, intrinsics: k, R, t };
}

export function cloneCamera(cam: CameraParams): CameraParams {
  return {
    id: cam.id,
    width: cam.width,
    height: cam.height,
    intrinsics: { ...cam.intrinsics },
    R: [...cam.R],
    t: [...cam.t],
  };
}

export { I3, invRodrigues };
