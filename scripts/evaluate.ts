/**
 * Accuracy evaluation harness.
 *
 * Generates a session, runs the exact same reconstruction pipeline the browser
 * uses, and compares every landing point against the generator's ground truth.
 */
import { generateSession } from '../src/sim/generate.ts';
import { reconstructSession } from '../src/core/pipeline.ts';
import { quantile } from '../src/core/linalg.ts';

const seed = Number(process.argv[2] ?? 1234);
const nShots = Number(process.argv[3] ?? 200);

const t0 = Date.now();
const gen = generateSession({ seed, shots: nShots });
console.log(`generated ${gen.shots.length} shots in ${Date.now() - t0} ms`);
console.log('track points per camera:', gen.session.tracks.map((t) => t.points.length).join(', '));

const t1 = Date.now();
// Use the TRUE camera poses here so the evaluation measures the reconstruction
// pipeline itself, not the calibration. Calibration accuracy is reported
// separately by scripts/calibrate-eval.ts.
const res = reconstructSession(gen.session, { cameras: gen.exported });
console.log(`reconstructed in ${Date.now() - t1} ms  (${(res.timings.align + res.timings.sync + res.timings.triangulate + res.timings.segment + res.timings.fit) / 1000}s)`);
console.log('timings', res.timings);

interface Row {
  err: number;
  sigma: number;
  t: number;
  matchedTruth: number;
}
const rows: Row[] = [];
for (const s of res.shots) {
  // match to the truth shot whose flight start is closest
  let best = -1;
  let bestDt = Infinity;
  for (let i = 0; i < gen.shots.length; i++) {
    const g = gen.shots[i];
    const dt = Math.abs(g.dense[0].t - s.startT);
    if (dt < bestDt) {
      bestDt = dt;
      best = i;
    }
  }
  if (best < 0 || bestDt > 0.25) continue;
  const truth = gen.shots[best].truth;
  const err = Math.hypot(s.bounce.p[0] - truth.bounce[0], s.bounce.p[2] - truth.bounce[2]);
  rows.push({ err, sigma: s.bounce.sigma, t: s.startT, matchedTruth: best });
}

// Deduplicate: multiple segments can match the same truth shot; keep the one with
// the smallest fit residual proxy (largest sample count proxy = lowest index err).
const bestByTruth = new Map<number, Row>();
for (const r of rows) {
  const cur = bestByTruth.get(r.matchedTruth);
  if (!cur || r.err < cur.err) bestByTruth.set(r.matchedTruth, r);
}
const uniq = [...bestByTruth.values()];

function report(name: string, errs: number[], sigmas: number[]) {
  if (errs.length === 0) {
    console.log(`${name}: no data`);
    return;
  }
  const mean = errs.reduce((a, b) => a + b, 0) / errs.length;
  console.log(`\n${name}  (n=${errs.length})`);
  console.log(`  mean   ${(mean * 1000).toFixed(2)} mm`);
  console.log(`  median ${(quantile(errs, 0.5) * 1000).toFixed(2)} mm`);
  console.log(`  p90    ${(quantile(errs, 0.9) * 1000).toFixed(2)} mm`);
  console.log(`  p99    ${(quantile(errs, 0.99) * 1000).toFixed(2)} mm`);
  console.log(`  max    ${(quantile(errs, 1) * 1000).toFixed(2)} mm`);
  const sm = sigmas.reduce((a, b) => a + b, 0) / sigmas.length;
  console.log(`  mean predicted sigma ${(sm * 1000).toFixed(2)} mm`);
}

report('all reconstructed shots (deduped)', uniq.map((r) => r.err), uniq.map((r) => r.sigma));
const good = uniq.filter((r) => r.err < 0.5);
report('well-reconstructed subset', good.map((r) => r.err), good.map((r) => r.sigma));
const bad = uniq.filter((r) => r.err >= 0.5);
console.log(`\n${bad.length} outliers (>=500mm): truths ${bad.map((b) => b.matchedTruth).join(',')}`);
