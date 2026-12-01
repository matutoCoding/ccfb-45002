// 领域模型与持久化类型

export type Vec3 = [number, number, number];
/** 3x3 行优先矩阵 */
export type Mat3 = number[];

// ---------- 相机 ----------
export interface CameraIntrinsics {
  fx: number;
  fy: number;
  cx: number;
  cy: number;
  /** 畸变: k1,k2 径向; p1,p2 切向 */
  k1: number;
  k2: number;
  p1: number;
  p2: number;
  width: number;
  height: number;
}

export interface CameraExtrinsics {
  /** 世界 -> 相机旋转, 3x3 行优先 */
  R: Mat3;
  /** 世界 -> 相机平移: x_cam = R·X + t */
  t: Vec3;
}

export interface CameraCalib {
  id: string;
  name: string;
  intrinsics: CameraIntrinsics;
  extrinsics: CameraExtrinsics;
  /** 校正后的重投影误差(像素 RMS) */
  rpe?: number;
  /** 校正用了多少个线点 */
  pointCount?: number;
}

// ---------- 二维观测 ----------
export interface Obs2D {
  /** 秒, 统一全局时间轴 */
  t: number;
  u: number;
  v: number;
  /** 0..1 检测置信度 */
  conf: number;
  /** true 表示由相邻帧插值补出 */
  interpolated?: boolean;
}

export interface CameraTrack {
  cameraId: string;
  observations: Obs2D[];
}

// ---------- 球场 ----------
export interface CourtDef {
  id: string;
  name: string;
  /** 边线方向总长(底线到底线) m */
  length: number;
  /** 双打宽度 m */
  doublesWidth: number;
  /** 单打宽度 m */
  singlesWidth: number;
  /** 发球线距球网 m */
  serviceLineDist: number;
  netHeightCenter: number;
  netHeightPost: number;
  ballRadius: number;
}

// ---------- 球员 / 记录 ----------
export interface Player {
  id: string;
  name: string;
  side: 'near' | 'far';
}

export type RecordStatus = 'raw' | 'solved';

export interface TrainingRecord {
  id: string;
  name: string;
  courtId: string;
  calibrationId: string;
  playerIds: string[];
  status: RecordStatus;
  sessionId?: string;
  resultId?: string;
  notes?: string;
  createdAt: number;
  solvedAt?: number;
}

export interface RawSession {
  id: string;
  recordId: string;
  fps: number;
  /** 各路时钟相对主时钟的偏移(秒) */
  clockOffsets: Record<string, number>;
  tracks: CameraTrack[];
  /** 合成数据保留的真值(实测数据无此字段) */
  truth?: GroundTruthBundle;
}

// ---------- 真值(仅合成数据) ----------
export interface GroundTruthShot {
  index: number;
  playerId: string;
  kind: ShotKind;
  serveNumber?: 1 | 2;
  tHit: number;
  hitPos: Vec3;
  v0: Vec3;
  omega: Vec3;
  tBounce: number;
  bouncePos: Vec3;
}

export interface GroundTruthBundle {
  shots: GroundTruthShot[];
  cameraPositions: Record<string, Vec3>;
  noisePx: number;
  dropRate: number;
  seed: number;
}

// ---------- 解算结果 ----------
export type ShotKind = 'serve' | 'forehand' | 'backhand' | 'unknown';

export interface FittedFlight {
  /** 拟合区间起点的球心状态 */
  t0: number;
  p0: Vec3;
  v0: Vec3;
  /** 角速度 rad/s */
  omega: Vec3;
  /** 拟合像素残差 RMS */
  rpe: number;
  /** 参数协方差 9x9 (p0,v0,omega) */
  covParam: number[];
}

export interface BounceEvent {
  t: number;
  /** 球心位置(z ≈ 球半径) */
  center: Vec3;
  /** 地面接触印中心(z=0) */
  contact: Vec3;
  /** 3x3 协方差 */
  cov: Mat3;
  /** 水平 95% 置信圆半径 m */
  ci95Radius: number;
  inCourt: boolean;
  /** 到最近界线的带符号距离, 负=出界, 已计入球半径 */
  lineMargin: number;
  /** 0..1 */
  confidence: number;
  closeCall: boolean;
}

export interface HitEvent {
  t: number;
  pos: Vec3;
  playerId?: string;
  kind: ShotKind;
  serveNumber?: 1 | 2;
  speed: number;
}

export interface ShotStats {
  maxSpeed: number;
  avgSpeed: number;
  launchSpeed: number;
  spinRpm: number;
}

export interface Shot {
  index: number;
  playerId?: string;
  kind: ShotKind;
  serveNumber?: 1 | 2;
  t0: number;
  t1: number;
  fit: FittedFlight;
  bounce?: BounceEvent;
  hitFrom?: HitEvent;
  hitTo?: HitEvent;
  stats: ShotStats;
  /** 拟合轨迹稠密采样(回放用) */
  samples: { t: number; pos: Vec3 }[];
}

export interface FusedPoint {
  t: number;
  pos: Vec3;
  cov: Mat3;
  /** 该时刻参与三角化的相机数 */
  camCount: number;
  /** 是否含插值观测 */
  interpolated: boolean;
}

export interface SolveMetrics {
  shotCount: number;
  bounceCount: number;
  rpePx: number;
  meanCi95Mm: number;
  maxCi95Mm: number;
  lowConfidenceCount: number;
  fillRate: number;
  triangulatedRate: number;
  elapsedMs: number;
}

export interface SolveResult {
  id: string;
  recordId: string;
  shots: Shot[];
  fused: FusedPoint[];
  metrics: SolveMetrics;
  solvedAt: number;
  solverVersion: string;
}

// ---------- 解算流水线参数 ----------
export interface SolverSettings {
  /** 单相机最大允许补帧间隔(秒) */
  maxFillGap: number;
  /** 三角化最少相机数 */
  minCameras: number;
  /** 事件检测加速度阈值 m/s² */
  eventAccelThreshold: number;
  /** 反弹判定最大高度 m */
  bounceMaxHeight: number;
  /** 低置信 CI 半径阈值 m */
  lowConfidenceCi: number;
  /** 蒙特卡洛采样数 */
  mcSamples: number;
  /** 置信水平 */
  ciLevel: number;
  /** 物理参数 */
  gravity: number;
  dragK: number;
  magnusK: number;
}

export const DEFAULT_SOLVER_SETTINGS: SolverSettings = {
  maxFillGap: 0.12,
  minCameras: 2,
  eventAccelThreshold: 25,
  bounceMaxHeight: 0.6,
  lowConfidenceCi: 0.01,
  mcSamples: 200,
  ciLevel: 0.95,
  gravity: 9.81,
  dragK: 0.0145,
  magnusK: 0.00032,
};

// ---------- 导入导出 ----------
export interface ExportBundle {
  format: 'tennis-3d-replay';
  version: 1;
  exportedAt: number;
  court: CourtDef;
  calibration: CameraCalib[];
  players: Player[];
  record: TrainingRecord;
  session: RawSession;
  result?: SolveResult;
}

export interface HeatmapCell {
  x: number;
  y: number;
  count: number;
  inCount: number;
}

export interface PlayerStatSummary {
  playerId: string;
  total: number;
  inCount: number;
  outCount: number;
  firstServeCount: number;
  secondServeCount: number;
  forehandCount: number;
  backhandCount: number;
  avgSpeed: number;
  maxSpeed: number;
  avgSpinRpm: number;
  avgCi95Mm: number;
  closeCallCount: number;
}
