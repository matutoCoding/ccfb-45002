import { describe, expect, it } from 'vitest';
import { generateSession } from '../src/sim/generate.ts';
import { reconstructSession } from '../src/core/pipeline.ts';

/**
 * Accuracy regression: the headline requirement is a mean landing error under
 * 5 mm versus generated truth, with sensible confidence intervals. This runs the
 * full pipeline (generate -> reconstruct -> judge) the same way the app does and
 * asserts the numbers. If a future change regresses the physics, the fitter, the
 * triangulation or the sync, this test fails loudly.
 *
 * Kept to a modest shot count so it runs in a few seconds.
 */
describe('landing accuracy vs ground truth', () => {
  it('mean error < 5 mm and confidence intervals are calibrated', () => {
    const errors: number[] = [];
    const ratios: number[] = []; // err / sigma
    for (const seed of [1, 2]) {
      const gen = generateSession({ seed, shots: 30 });
      const res = reconstructSession(gen.session, { cameras: gen.exported });
      for (const s of res.shots) {
        // match to nearest truth by launch time
        let best = null as null | (typeof gen.shots)[number];
        let bestDt = Infinity;
        for (const g of gen.shots) {
          const dt = Math.abs(g.dense[0].t - s.startT);
          if (dt < bestDt) {
            bestDt = dt;
            best = g;
          }
        }
        if (!best || bestDt > 0.15) continue;
        const e = Math.hypot(s.bounce.p[0] - best.truth.bounce[0], s.bounce.p[2] - best.truth.bounce[2]);
        if (!Number.isFinite(e) || e > 1) continue; // ignore catastrophic mis-segments
        errors.push(e);
        if (s.bounce.sigma > 1e-5) ratios.push(e / s.bounce.sigma);
      }
    }
    expect(errors.length).toBeGreaterThan(40);
    const mean = errors.reduce((a, b) => a + b, 0) / errors.length;
    const sorted = [...errors].sort((a, b) => a - b);
    const median = sorted[sorted.length >> 1];
    // The hard target.
    expect(mean).toBeLessThan(0.005);
    expect(median).toBeLessThan(0.004);

    // Confidence calibration: for a 2D Rayleigh error the 68th percentile of
    // err/sigma is ~1.17 and the 95th ~2.45. Allow generous slack, but a wildly
    // over/under-confident sigma (the failure mode that matters for line calls)
    // breaks this.
    ratios.sort((a, b) => a - b);
    const p68 = ratios[Math.floor(ratios.length * 0.68)];
    const p95 = ratios[Math.floor(ratios.length * 0.95)];
    expect(p68).toBeGreaterThan(0.5);
    expect(p68).toBeLessThan(1.8);
    expect(p95).toBeGreaterThan(1.2);
    expect(p95).toBeLessThan(4.5);
  }, 120000);
});
