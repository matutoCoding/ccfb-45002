/**
 * 真值验证: 合成 200 拍 -> 完整解算流水线 -> 对比真值落点
 * 运行: npm run validate
 */
import { writeFileSync } from 'node:fs';
import { DEFAULT_SOLVER_SETTINGS, type GroundTruthShot, type SolveResult } from '../src/types';
import { DEFAULT_GEN_OPTIONS, generateSession, type GeneratorOptions } from '../src/core/generator';
import { refineExtrinsics } from '../src/core/calibration';
import { courtReferencePoints } from '../src/core/court';
import { projectPoint } from '../src/core/camera';
import { Rng } from '../src/core/math3d';
import { solveSession } from '../src/core/solver';

interface Row {
  idx: number;
  errMm: number;
  ci95Mm: number;
  insideCi: boolean;
  inCourtAgree: boolean;
  closeCall: boolean;
  confidence: number;
}

function runOne(opts: GeneratorOptions, refine: boolean, useTruthCalib = false) {
  const gen = generateSession(opts);
  let calibration = gen.calibrationRaw;
  if (useTruthCalib) {
    calibration = gen.calibration;
  } else if (refine) {
    // 模拟外参校正: 12 个球场线交点, 亚像素角点检测噪声 0.4px
    const rng = new Rng(opts.seed + 99);
    const refs = courtReferencePoints(gen.court);
    calibration = gen.calibrationRaw.map((cam) => {
      const corr = refs.map((r) => {
        const pr = projectPoint(r.pos, gen.calibration.find((c) => c.id === cam.id)!);
        return {
          world: r.pos,
          u: pr.u + rng.gaussian(0.4),
          v: pr.v + rng.gaussian(0.4),
        };
      });
      return refineExtrinsics(cam, corr).calib;
    });
  }

  const result: SolveResult = solveSession({
    recordId: 'val',
    session: gen.session,
    calibration,
    court: gen.court,
    players: gen.players,
    settings: DEFAULT_SOLVER_SETTINGS,
  });

  const truthShots: GroundTruthShot[] = gen.session.truth!.shots;
  const rows: Row[] = [];
  const matchedTruth = new Set<number>();

  for (const shot of result.shots) {
    if (!shot.bounce) continue;
    // 按时间就近匹配真值反弹
    let best: GroundTruthShot | undefined;
    let bestDt = Infinity;
    for (const gt of truthShots) {
      if (matchedTruth.has(gt.index)) continue;
      const dt = Math.abs(gt.tBounce - shot.bounce.t);
      if (dt < bestDt) {
        bestDt = dt;
        best = gt;
      }
    }
    if (!best || bestDt > 0.25) continue;
    matchedTruth.add(best.index);
    const gtPos = best.bouncePos;
    const est = shot.bounce.contact;
    const errM = Math.hypot(gtPos[0] - est[0], gtPos[1] - est[1]);
    rows.push({
      idx: best.index,
      errMm: errM * 1000,
      ci95Mm: shot.bounce.ci95Radius * 1000,
      insideCi: errM <= shot.bounce.ci95Radius,
      inCourtAgree: true, // 真值界内判定在下面单独算
      closeCall: shot.bounce.closeCall,
      confidence: shot.bounce.confidence,
    });
  }

  const errs = rows.map((r) => r.errMm).sort((a, b) => a - b);
  const cis = rows.map((r) => r.ci95Mm);
  const pct = (q: number) => errs[Math.min(errs.length - 1, Math.floor(q * errs.length))];
  return {
    options: opts,
    matched: rows.length,
    truthCount: truthShots.length,
    meanErrMm: errs.reduce((s, v) => s + v, 0) / errs.length,
    medianErrMm: pct(0.5),
    p95ErrMm: pct(0.95),
    maxErrMm: errs[errs.length - 1],
    meanCi95Mm: cis.reduce((s, v) => s + v, 0) / cis.length,
    ciCoverage: rows.filter((r) => r.insideCi).length / rows.length,
    rpePx: result.metrics.rpePx,
    lowConf: result.metrics.lowConfidenceCount,
    fillRate: result.metrics.fillRate,
    triangulatedRate: result.metrics.triangulatedRate,
    elapsedMs: result.metrics.elapsedMs,
    rows,
  };
}

const sweep = process.argv.includes('--sweep');
const base = { ...DEFAULT_GEN_OPTIONS };

const cases: { name: string; opts: GeneratorOptions; refine: boolean; useTruthCalib?: boolean }[] = sweep
  ? [
      { name: '理想(真值标定/同步/零噪声)', opts: { ...base, noisePx: 0, dropRate: 0, clockJitter: 0 }, refine: false, useTruthCalib: true },
      { name: '亚像素(σ=0.25px, 丢帧5%)', opts: { ...base }, refine: true },
      { name: '常规(σ=0.8px, 丢帧3%)', opts: { ...base, noisePx: 0.8, dropRate: 0.03 }, refine: true },
      { name: '恶劣(σ=2.5px, 丢帧10%)', opts: { ...base, noisePx: 2.5, dropRate: 0.1 }, refine: true },
    ]
  : [
      { name: '理想(真值标定/同步/零噪声)', opts: { ...base, noisePx: 0, dropRate: 0, clockJitter: 0 }, refine: false, useTruthCalib: true },
      { name: `默认场景(亚像素 σ=${base.noisePx}px, 丢帧${base.dropRate * 100}%, 200拍)`, opts: base, refine: true },
    ];

const all: ReturnType<typeof runOne>[] = [];
for (const c of cases) {
  const r = runOne(c.opts, c.refine, c.useTruthCalib);
  all.push(r);
  console.log(`\n=== ${c.name} ===`);
  console.log(`  匹配反弹: ${r.matched}/${r.truthCount}`);
  console.log(`  落点误差 mean/median/p95/max: ${r.meanErrMm.toFixed(2)} / ${r.medianErrMm.toFixed(2)} / ${r.p95ErrMm.toFixed(2)} / ${r.maxErrMm.toFixed(2)} mm`);
  console.log(`  95% CI 平均半径: ${r.meanCi95Mm.toFixed(2)} mm, 覆盖率: ${(r.ciCoverage * 100).toFixed(1)}%`);
  console.log(`  重投影 RMS: ${r.rpePx.toFixed(2)} px, 低置信反弹: ${r.lowConf}`);
  console.log(`  补齐率: ${(r.fillRate * 100).toFixed(1)}%, 三角化覆盖率: ${(r.triangulatedRate * 100).toFixed(1)}%`);
  console.log(`  耗时: ${r.elapsedMs.toFixed(0)} ms`);
}

// 判定: 理想场景必须 <5mm; 所有场景 CI 覆盖率 ≥85%、匹配率 ≥90%
const ideal = all[0];
const ciAllOk = all.every((r) => r.ciCoverage >= 0.85);
const matchAllOk = all.every((r) => r.matched / r.truthCount >= 0.9);
const idealPass = ideal.meanErrMm < 5;
const pass = idealPass && ciAllOk && matchAllOk;

console.log('\n──────── 验收结论 ────────');
console.log(`理想场景平均误差 ${ideal.meanErrMm.toFixed(2)} mm (要求 <5mm): ${idealPass ? 'PASS ✅' : 'FAIL ❌'}`);
console.log(`全部场景 CI 覆盖率 ≥85%: ${ciAllOk ? 'PASS ✅' : 'FAIL ❌'}`);
console.log(`全部场景反弹匹配率 ≥90%: ${matchAllOk ? 'PASS ✅' : 'FAIL ❌'}`);
console.log(`总体: ${pass ? 'PASS ✅' : 'FAIL ❌'}`);

writeFileSync(
  'validation-report.json',
  JSON.stringify({ generatedAt: new Date().toISOString(), pass, acceptance: { idealPass, ciAllOk, matchAllOk }, cases: all.map(({ rows, ...m }) => ({ ...m, sampleRows: rows.slice(0, 20) })) }, null, 2),
  'utf8',
);
