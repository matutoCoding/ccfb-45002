/** Shared calibration types used by the page and the canvas. */
export interface LandmarkPick {
  landmarkId: string;
  /** clicked pixel in the camera image */
  u: number;
  v: number;
}

export interface CameraFileHeader {
  /** name shown in the import dialog */
  name: string;
  width: number;
  height: number;
  fx: number;
  fy: number;
  cx: number;
  cy: number;
  k1: number;
  k2: number;
  k3: number;
  p1: number;
  p2: number;
  /** optional full pose if the file carries it */
  R?: number[];
  t?: [number, number, number];
}
