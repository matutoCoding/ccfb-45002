/**
 * Aggregated statistics for the stats page: landing heatmaps (per player, shot
 * type, serve number) and per-player/shot-type summaries.
 */
import type { SessionData, SessionStats, Shot, ShotStats, ShotType } from './types.ts';
import { COURT, judgeServiceBox } from '../core/court.ts';

export interface HeatmapCell {
  x: number; // metres
  z: number;
  count: number;
}

export interface HeatmapRequest {
  player?: string;
  shotType?: ShotType | 'all';
  serveNumber?: 'first' | 'second' | 'all';
  hand?: 'forehand' | 'backhand' | 'all';
}

/** Build a coarse heatmap of landing points for the selected filter. */
export function landingHeatmap(
  shots: Shot[],
  filter: HeatmapRequest = {},
  cell = 0.5,
): HeatmapCell[] {
  const cells = new Map<string, HeatmapCell>();
  for (const s of shots) {
    if (filter.player && s.player !== filter.player) continue;
    if (filter.shotType && filter.shotType !== 'all' && s.type !== filter.shotType) continue;
    if (filter.hand && filter.hand !== 'all' && s.type !== filter.hand) continue;
    if (filter.serveNumber && filter.serveNumber !== 'all') {
      const first = isFirstServe(s, shots);
      if (first !== (filter.serveNumber === 'first')) continue;
    }
    const x = s.bounce.p[0];
    const z = s.bounce.p[2];
    const cx = Math.round(x / cell) * cell;
    const cz = Math.round(z / cell) * cell;
    const key = `${cx},${cz}`;
    const c = cells.get(key);
    if (c) c.count++;
    else cells.set(key, { x: cx, z: cz, count: 1 });
  }
  return [...cells.values()];
}

/**
 * A serve is a first serve unless it is preceded by another serve in the same
 * rally (a fault on the first). Shots carry their rally association implicitly
 * through time ordering, so we reconstruct it from ordering within the shot list.
 */
export function isFirstServe(shot: Shot, allShots: Shot[]): boolean {
  if (shot.type !== 'serve') return false;
  // Walk back to the previous serve. It is the *service box* that decides a fault,
  // not the court boundary: a serve can land in the court but outside the box.
  const idx = allShots.findIndex((s) => s.id === shot.id);
  if (idx < 0) return true;
  for (let i = idx - 1; i >= 0; i--) {
    const prev = allShots[i];
    if (shot.startT - prev.startT > 8) break;
    if (prev.type === 'serve') {
      return serveWasIn(prev);
    }
    // a non-serve shot between the two serves means the previous serve was good
    break;
  }
  return true;
}

/** Did a serve land inside the service box (i.e. not a fault)? */
export function serveWasIn(shot: Shot): boolean {
  const x = Math.abs(shot.bounce.p[0]);
  const z = Math.abs(shot.bounce.p[2]);
  return x <= COURT.singlesHalfWidth + 0.02 && z <= COURT.serviceLineZ + 0.02;
}

export function computeStats(shots: Shot[], session: SessionData): SessionStats {
  const players = session.meta.players;
  const byPlayer: ShotStats[] = [];
  for (const player of players) {
    const ps = shots.filter((s) => s.player === player);
    if (ps.length === 0) continue;
    for (const type of ['serve', 'forehand', 'backhand', 'volley', 'smash', 'other'] as ShotType[]) {
      const ts = ps.filter((s) => s.type === type);
      if (ts.length === 0) continue;
      byPlayer.push({
        player,
        shotType: type,
        count: ts.length,
        inCount: ts.filter((s) => s.bounce.in).length,
        avgSpeed: mean(ts.map((s) => s.speedAtBounceKmh)),
        maxSpeed: Math.max(...ts.map((s) => s.speedAtBounceKmh)),
        avgRpm: mean(ts.map((s) => s.rpm)),
        avgDepth: mean(ts.map((s) => Math.abs(s.bounce.p[2]))),
        avgLateral: mean(ts.map((s) => s.bounce.p[0])),
      });
    }
  }

  const serves = shots.filter((s) => s.type === 'serve');
  const firstServes = serves.filter((s) => isFirstServe(s, shots));
  const secondServes = serves.filter((s) => !isFirstServe(s, shots));

  // landing error vs truth, if the session carries ground truth
  let meanErr: number | null = null;
  const errs: number[] = [];
  for (const s of shots) {
    if (s.truth) {
      errs.push(Math.hypot(s.bounce.p[0] - s.truth.bounce[0], s.bounce.p[2] - s.truth.bounce[2]));
    }
  }
  if (errs.length) meanErr = mean(errs);

  return {
    shots: shots.length,
    rallies: session.rallies.length,
    avgSpeed: mean(shots.map((s) => s.speedAtBounceKmh)),
    maxSpeed: shots.length ? Math.max(...shots.map((s) => s.speedAtBounceKmh)) : 0,
    avgRpm: mean(shots.map((s) => s.rpm)),
    inRate: shots.length ? shots.filter((s) => s.bounce.in).length / shots.length : 0,
    byPlayer,
    firstServeIn: firstServes.filter((s) => s.bounce.in).length,
    firstServeTotal: firstServes.length,
    secondServeIn: secondServes.filter((s) => s.bounce.in).length,
    secondServeTotal: secondServes.length,
    meanLandingErrorMm: meanErr === null ? null : meanErr * 1000,
    meanSigmaMm: mean(shots.map((s) => s.bounce.sigma)) * 1000,
  };
}

function mean(a: number[]): number {
  return a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
}

/** Serve box classification for the stats page. */
export function serveBoxOf(shot: Shot): 'deuce' | 'ad' | null {
  if (shot.type !== 'serve') return null;
  return judgeServiceBox(shot.bounce.p).box;
}

export { COURT };
