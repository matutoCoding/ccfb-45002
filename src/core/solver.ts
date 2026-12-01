import type {
  BounceEvent, CameraCalib, CourtDef, FusedPoint, HitEvent, Player, RawSession,
  Shot, ShotKind, ShotStats, SolveMetrics, SolveResult, SolverSettings, Vec3,
} from '../types';
import { v3 } from './math3d';
import { prepareAllTracks, fusionGrid } from './tracking';
import { fuseTracks } from './fusion';
import { estimateBounce, fitApproachWindow, fitFlight, segmentFlights } from './fitter';
import { propagate, type FlightState } from './physics';

export const SOLVER_VERSION = '1.0.0';

export interface SolveProgress {
  phase: string;
  percent: number;
}

export interface SolveInput {
  recordId: string;
  session: RawSession;
  calibration: CameraCalib[];
  court: CourtDef;
  players: Player[];
  settings: SolverSettings;
  onProgress?: (p: SolveProgress) => void;
}

export function solveSession(input: SolveInput): SolveResult {
  const tWall = performance.now();
  const { session, calibration, court, players, settings } = input;
  input.onProgress?.({ phase: '时序对齐与丢帧补齐', percent: 10 });

  const { prepared, totalFilled } = prepareAllTracks(
    session.tracks, session.fps, settings.maxFillGap,
  );
  const grid = fusionGrid(prepared, session.fps);

  input.onProgress?.({ phase: '多视角三角化', percent: 25 });
  const fusion = fuseTracks(prepared, calibration, grid, session.fps, settings.minCameras);
  const points = fusion.points;

  input.onProgress?.({ phase: '事件检测与飞行分段', percent: 45 });
  const segments = segmentFlights(points, settings);

  input.onProgress?.({ phase: '物理轨迹拟合(阻力+旋转)', percent: 60 });
  const shots: Shot[] = [];
  const allBounces: BounceEvent[] = [];

  segments.forEach((seg, idx) => {
    const full = fitFlight(seg, settings, court);
    let fit = full.fit;
    let samples = full.samples;
    input.onProgress?.({
      phase: `拟合第 ${idx + 1}/${segments.length} 段`,
      percent: 60 + (idx / Math.max(segments.length, 1)) * 25,
    });

    // 反弹点优先使用落地前局部精拟合(RMS 更小时), 全段拟合用于回放与球速
    let bounce: BounceEvent | undefined;
    if (seg.endEvent?.kind === 'bounce') {
      const local = fitApproachWindow(seg, settings, court);
      const chosen = local && local.rpe < fit.rpe ? local.fit : fit;
      if (chosen.rpe < 0.05 && seg.points.length >= 10) {
        const candidate = estimateBounce(chosen, settings, court);
        if (candidate && Math.abs(candidate.t - seg.endEvent.t) <= 0.08) {
          bounce = candidate;
          allBounces.push(bounce);
        }
      }
    }

    const firstPoint = seg.points[0];
    const lastPoint = seg.points[seg.points.length - 1];
    const hitFrom = makeHitEvent(fit.t0, fit.p0, fit.v0, firstPoint, players);
    const hitTo: HitEvent | undefined =
      idx + 1 < segments.length
        ? makeHitEvent(
            segments[idx + 1].points[0].t,
            segments[idx + 1].points[0].pos,
            undefined,
            segments[idx + 1].points[0],
            players,
          )
        : undefined;

    shots.push({
      index: idx,
      playerId: hitFrom?.playerId,
      kind: hitFrom?.kind ?? 'unknown',
      t0: firstPoint.t,
      t1: lastPoint.t,
      fit,
      bounce,
      hitFrom,
      hitTo,
      stats: computeStats(fit, settings),
      samples,
    });
  });

  // 一发/二发: 连续两个 serve 段时后者为二发
  for (let i = 0; i < shots.length; i++) {
    if (shots[i].kind === 'serve') {
      shots[i].serveNumber = i > 0 && shots[i - 1].kind === 'serve' ? 2 : 1;
    }
  }

  input.onProgress?.({ phase: '汇总指标', percent: 95 });
  const ci = allBounces.map((b) => b.ci95Radius * 1000);
  const totalObs = prepared.reduce((s, t) => s + t.observations.length, 0);
  const lowConfidenceCount = allBounces.filter(
    (b) => b.ci95Radius > settings.lowConfidenceCi || b.confidence < 0.5,
  ).length;

  const metrics: SolveMetrics = {
    shotCount: shots.length,
    bounceCount: allBounces.length,
    rpePx: fusion.rpePx,
    meanCi95Mm: ci.length ? ci.reduce((s, v) => s + v, 0) / ci.length : 0,
    maxCi95Mm: ci.length ? Math.max(...ci) : 0,
    lowConfidenceCount,
    fillRate: totalObs ? totalFilled / totalObs : 0,
    triangulatedRate: fusion.triangulatedRate,
    elapsedMs: performance.now() - tWall,
  };

  return {
    id: `result-${input.recordId}`,
    recordId: input.recordId,
    shots,
    fused: points,
    metrics,
    solvedAt: Date.now(),
    solverVersion: SOLVER_VERSION,
  };
}

/**
 * 击球事件推断:
 * - 高击球点且位于底线后方 -> 发球
 * - 场地内的击球按侧方归属球员, 正反手由横向速度与站位启发判定
 */
function makeHitEvent(
  t: number,
  pos: Vec3,
  v0: Vec3 | undefined,
  fp: FusedPoint,
  players: Player[],
): HitEvent {
  const side: 'near' | 'far' = pos[1] < 0 ? 'near' : 'far';
  const player = players.find((p) => p.side === side);
  const baseline = 11.887;
  let kind: ShotKind;
  if (pos[2] > 2.2 && Math.abs(pos[1]) > baseline - 1.5) {
    kind = 'serve';
  } else if (pos[2] < 1.7) {
    // 确定性启发: 横向速度分量与站位同侧为反手, 异侧为正手
    const cross = v0 ? Math.sign(v0[0]) !== Math.sign(pos[0]) : fp.pos[0] < 0;
    kind = cross ? 'forehand' : 'backhand';
  } else {
    kind = 'unknown';
  }
  return {
    t,
    pos: v3.copy(pos),
    playerId: player?.id,
    kind,
    speed: v0 ? v3.norm(v0) : 0,
  };
}

function computeStats(
  fit: { t0: number; p0: Vec3; v0: Vec3; omega: Vec3 },
  settings: SolverSettings,
): ShotStats {
  const st0: FlightState = { p: fit.p0, v: fit.v0, omega: fit.omega };
  const speeds: number[] = [];
  for (let dt = 0; dt <= 0.5; dt += 0.05) {
    speeds.push(v3.norm(propagate(st0, dt, settings).v));
  }
  return {
    maxSpeed: Math.max(...speeds),
    avgSpeed: speeds.reduce((s, v) => s + v, 0) / speeds.length,
    launchSpeed: v3.norm(fit.v0),
    spinRpm: (v3.norm(fit.omega) * 60) / (2 * Math.PI),
  };
}
