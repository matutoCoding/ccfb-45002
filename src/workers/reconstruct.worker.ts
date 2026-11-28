/**
 * The Web Worker that runs the reconstruction pipeline off the UI thread.
 *
 * Messages are structured so the main thread can show progress and get partial
 * results: a `progress` event per stage, then a final `result`.
 */
import { generateSession } from '../sim/generate.ts';
import { reconstructSession } from '../core/pipeline.ts';
import type { PipelineOptions } from '../core/pipeline.ts';
import type { SessionData, PathSample, Shot } from '../app/types.ts';
import type { V3 } from '../core/vec.ts';
import { DEFAULT_AIR, fitAcceleration, integrateArc } from '../core/physics.ts';

export type WorkerRequest =
  | { kind: 'reconstruct'; session: SessionData; options?: PipelineOptions }
  | { kind: 'generate'; seed: number; shots: number; pixelNoise?: number };

export type WorkerResponse =
  | { kind: 'progress'; stage: string; done: number; total: number }
  | { kind: 'result'; payload: ReconstructPayload }
  | { kind: 'generated'; session: SessionData }
  | { kind: 'error'; message: string };

export interface ReconstructPayload {
  shots: Shot[];
  rallies: SessionData['rallies'];
  paths: Record<string, PathSample[]>;
  timings: Record<string, number>;
  diagnostics: unknown;
  points3dCount: number;
}

self.onmessage = (e: MessageEvent<WorkerRequest>) => {
  const msg = e.data;
  try {
    if (msg.kind === 'generate') {
      const gen = generateSession({ seed: msg.seed, shots: msg.shots, pixelNoise: msg.pixelNoise });
      // attach the camera calibrations that came "from the cameras"
      (self as unknown as Worker).postMessage({ kind: 'generated', session: gen.session } satisfies WorkerResponse);
      return;
    }
    if (msg.kind === 'reconstruct') {
      const t0 = Date.now();
      post({ kind: 'progress', stage: '解算相机时间偏移', done: 0, total: 3 });
      const res = reconstructSession(msg.session, msg.options ?? {});
      post({ kind: 'progress', stage: '生成回放路径', done: 1, total: 3 });

      // build continuous replay paths per rally from the fitted launch states
      const paths: Record<string, PathSample[]> = {};
      for (const rally of res.rallies) {
        const samples: PathSample[] = [];
        for (const shot of rally.shots) {
          const arc = integrateArc(shot.launch.p, shot.launch.v, shot.launch.w, accFor(shot.launch.dragScale), {
            h: 0.004,
            maxSteps: 3000,
          });
          const landingT = shot.bounce.t;
          // the arc begins at the contact point (t = startT); stop it at the bounce
          for (const s of arc) {
            const t = shot.startT + s.t;
            if (t > landingT) break;
            samples.push({ t, p: s.p as V3, shotIndex: shot.index, event: s.t < 1e-6 ? 'hit' : undefined });
          }
          samples.push({ t: landingT, p: shot.bounce.p as V3, event: 'bounce', shotIndex: shot.index });
        }
        samples.sort((a, b) => a.t - b.t);
        paths[rally.id] = samples;
      }
      post({ kind: 'progress', stage: '完成', done: 3, total: 3 });
      const payload: ReconstructPayload = {
        shots: res.shots,
        rallies: res.rallies,
        paths,
        timings: res.timings,
        diagnostics: res.diagnostics,
        points3dCount: res.points3d.length,
      };
      void t0;
      post({ kind: 'result', payload });
      return;
    }
  } catch (err) {
    post({ kind: 'error', message: err instanceof Error ? err.stack ?? err.message : String(err) });
  }
};

function post(m: WorkerResponse) {
  (self as unknown as Worker).postMessage(m);
}

function accFor(dragScale: number) {
  return (v: V3, w: V3) => fitAcceleration(v, w, DEFAULT_AIR, dragScale);
}
