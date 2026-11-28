/**
 * Shared domain types. Kept free of any Babylon / React imports so the worker,
 * the Node test harness and the UI can all use them.
 */
import type { CameraParams } from '../core/camera.ts';
import type { V3 } from '../core/vec.ts';

export type ShotType = 'serve' | 'forehand' | 'backhand' | 'volley' | 'smash' | 'other';
export type SpinType = 'flat' | 'topspin' | 'slice' | 'kick';
export type CourtHalf = 'near' | 'far';

/** One 2D ball position track extracted from a camera's video. */
export interface TrackPoint {
  /** frame number in the source video */
  frame: number;
  /** seconds, camera clock */
  t: number;
  /** pixel position */
  u: number;
  v: number;
  /** detection confidence 0..1 */
  conf: number;
}

export interface Track2D {
  cameraId: string;
  /** frame index of the sequence points, sorted by t */
  points: TrackPoint[];
  /** source frame rate */
  fps: number;
}

/** A reconstructed 3D point along a shot. */
export interface Point3D {
  t: number;
  p: V3;
  /** per-axis 1-sigma (m) */
  sigma: number;
  /** how many cameras contributed */
  views: number;
  /** rms reprojection error px */
  rms: number;
  /** frames used, keyed by camera id */
  usedFrames: Record<string, number>;
}

export interface BounceEvent {
  /** time of ground contact */
  t: number;
  /** contact point on the court surface (ball centre projected to y=radius) */
  p: V3;
  /** predicted contact-print centre (centre xz, y=0) */
  printCenter: [number, number];
  /** contact print ellipse semi-axes, metres */
  printRadius: [number, number];
  /** speed just before contact, m/s */
  speedIn: number;
  /** speed just after, m/s */
  speedOut: number;
  /** court judgement */
  in: boolean;
  /** distance to nearest line, metres (negative = outside) */
  margin: number;
  /** 1-sigma uncertainty of the landing position (m) */
  sigma: number;
  /** probability the ball is in, 0..1 */
  inProbability: number;
  /** confidence interval half-width of the margin at 95% (m) */
  ci95: number;
  /** nearest line to the landing point */
  boundary: 'baseline' | 'sideline';
  /** flipped if the landing is physically implausible */
  quality: 'ok' | 'low' | 'bad';
}

export interface HitEvent {
  t: number;
  p: V3;
  /** racket speed proxy = ball speed after contact */
  speedOut: number;
  type: ShotType;
  player: string;
}

export interface FitQuality {
  rmsM: number;
  maxM: number;
  /** total distance to the height requirement etc. */
  rmsPx: number;
  accepted: boolean;
  note?: string;
}

export interface Shot {
  id: string;
  index: number;
  /** which player struck it */
  player: string;
  type: ShotType;
  spin: SpinType;
  startT: number;
  endT: number;
  hit: HitEvent | null;
  bounce: BounceEvent;
  /** fitted launch state */
  launch: {
    p: V3;
    v: V3;
    w: V3;
    /** drag scale factor the fit adjusted */
    dragScale: number;
  };
  /** speed at the moment of the bounce, km/h */
  speedAtBounceKmh: number;
  /** speed at the moment of contact, km/h */
  speedAtHitKmh: number;
  /** spin magnitude, rpm */
  rpm: number;
  /** spin axis direction (world, unit) */
  spinAxis: V3;
  quality: FitQuality;
  /** generated ground truth (absent for imported data) */
  truth?: ShotTruth;
}

export interface ShotTruth {
  bounce: [number, number, number];
  hit: [number, number, number];
  launchP: [number, number, number];
  launchV: [number, number, number];
  launchW: [number, number, number];
  speedAtBounce: number;
  rpm: number;
  type: ShotType;
  spin: SpinType;
  player: string;
}

export interface Rally {
  id: string;
  index: number;
  shots: Shot[];
  /** true if the rally ended in a rally-terminating error */
  endedWithOut: boolean;
}

export interface SessionMeta {
  id: string;
  name: string;
  venue: string;
  date: string;
  players: string[];
  notes: string;
  createdAt: number;
  /** source: generated or imported */
  source: 'generated' | 'imported';
}

export interface CameraCalibration {
  camera: CameraParams;
  /** saved pose vs imported */
  calibratedAt: number;
  rmsPx: number;
  clicks: { landmarkId?: string; u: number; v: number; world: V3 }[];
  /** intrinsics came from the camera file */
  fromFile: boolean;
}

export interface SessionData {
  meta: SessionMeta;
  cameras: CameraCalibration[];
  tracks: Track2D[];
  rallies: Rally[];
  /** full reconstructed path samples, keyed by rally id, for replay */
  paths: Record<string, PathSample[]>;
  stats?: SessionStats;
  /**
   * Ground-truth shots for synthetic sessions, in timeline order. Used only to
   * report landing error against truth on the stats page; absent for imports.
   */
  truths?: ShotTruth[];
}

export interface PathSample {
  t: number;
  p: V3;
  /** bounce location if a bounce occurs at this sample */
  event?: 'bounce' | 'hit';
  shotIndex?: number;
}

export interface ShotStats {
  player: string;
  shotType: ShotType;
  count: number;
  inCount: number;
  avgSpeed: number;
  maxSpeed: number;
  avgRpm: number;
  /** mean landing distance from the baseline */
  avgDepth: number;
  avgLateral: number;
}

export interface SessionStats {
  shots: number;
  rallies: number;
  avgSpeed: number;
  maxSpeed: number;
  avgRpm: number;
  inRate: number;
  byPlayer: ShotStats[];
  firstServeIn: number;
  firstServeTotal: number;
  secondServeIn: number;
  secondServeTotal: number;
  meanLandingErrorMm: number | null;
  meanSigmaMm: number;
}
