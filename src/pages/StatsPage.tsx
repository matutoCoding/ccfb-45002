import { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../app/store.ts';
import { landingHeatmap, type HeatmapRequest } from '../app/stats.ts';
import { COURT } from '../core/court.ts';
import { IconStats, IconAlert } from '../app/icons.tsx';
import type { ShotType } from '../app/types.ts';

export function StatsPage() {
  const session = useApp((s) => s.session);
  const shots = useApp((s) => s.shots);
  const stats = useApp((s) => s.stats);

  const [player, setPlayer] = useState<string>('all');
  const [shotType, setShotType] = useState<ShotType | 'all'>('all');
  const [serveNum, setServeNum] = useState<'all' | 'first' | 'second'>('all');

  if (!session) {
    return (
      <div className="empty">
        <div className="big">
          <IconStats />
        </div>
        <div>请先打开并解算一场训练</div>
      </div>
    );
  }
  if (!stats || shots.length === 0) {
    return (
      <div className="empty">
        <div className="big">
          <IconStats />
        </div>
        <div>还没有统计数据，请先解算</div>
      </div>
    );
  }

  const filter: HeatmapRequest = {
    player: player === 'all' ? undefined : player,
    shotType: shotType === 'all' ? 'all' : shotType,
    serveNumber: serveNum,
  };

  return (
    <div className="grid" style={{ maxWidth: 1300 }}>
      <div>
        <h2 style={{ margin: '0 0 4px', fontSize: 18 }}>球员统计</h2>
        <div className="muted tiny">按球员、击球类型、一发二发分开统计落点与命中率。</div>
      </div>

      <div className="stat-row">
        <Stat label="总拍数" value={`${stats.shots}`} />
        <Stat label="平均球速" value={`${stats.avgSpeed.toFixed(0)}`} unit="km/h" />
        <Stat label="最高球速" value={`${stats.maxSpeed.toFixed(0)}`} unit="km/h" />
        <Stat label="平均转速" value={`${stats.avgRpm.toFixed(0)}`} unit="rpm" />
        <Stat label="界内率" value={`${(stats.inRate * 100).toFixed(1)}`} unit="%" good={stats.inRate > 0.6} />
        {stats.meanLandingErrorMm !== null && (
          <Stat
            label="落点误差 vs 真值"
            value={`${stats.meanLandingErrorMm.toFixed(1)}`}
            unit="mm"
            good={stats.meanLandingErrorMm < 5}
            warn={stats.meanLandingErrorMm >= 5}
          />
        )}
        <Stat label="平均落点 σ" value={`${stats.meanSigmaMm.toFixed(1)}`} unit="mm" />
      </div>

      <div className="grid" style={{ gridTemplateColumns: 'minmax(0, 1.3fr) minmax(0, 1fr)' }}>
        <div className="card">
          <div className="row spread wrap" style={{ marginBottom: 12 }}>
            <h3 style={{ margin: 0 }}>落点热力图</h3>
            <div className="row wrap" style={{ gap: 8 }}>
              <select value={player} onChange={(e) => setPlayer(e.target.value)} className="tiny" style={selStyle}>
                <option value="all">全部球员</option>
                {[...new Set(stats.byPlayer.map((p) => p.player))].map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
              <select value={shotType} onChange={(e) => setShotType(e.target.value as ShotType | 'all')} className="tiny" style={selStyle}>
                <option value="all">全部类型</option>
                <option value="serve">发球</option>
                <option value="forehand">正手</option>
                <option value="backhand">反手</option>
                <option value="volley">截击</option>
                <option value="smash">高压</option>
              </select>
              <select value={serveNum} onChange={(e) => setServeNum(e.target.value as 'all' | 'first' | 'second')} className="tiny" style={selStyle}>
                <option value="all">所有分</option>
                <option value="first">一发</option>
                <option value="second">二发</option>
              </select>
            </div>
          </div>
          <HeatmapCanvas shots={shots} filter={filter} />
        </div>

        <div className="card">
          <h3>发球 / 命中</h3>
          <div className="row" style={{ gap: 14 }}>
            <ServeDonut label="一发" made={stats.firstServeIn} total={stats.firstServeTotal} color="var(--accent)" />
            <ServeDonut label="二发" made={stats.secondServeIn} total={stats.secondServeTotal} color="var(--court)" />
          </div>
          <div className="divider" />
          <h3>落点分布（近/远场）</h3>
          <DepthBars shots={shots} />
        </div>
      </div>

      <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
        <div style={{ padding: '14px 16px', borderBottom: '1px solid var(--line)' }}>
          <h3 style={{ margin: 0 }}>按球员 / 击球类型</h3>
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table className="tbl">
            <thead>
              <tr>
                <th>球员</th>
                <th>类型</th>
                <th>拍数</th>
                <th>界内率</th>
                <th>平均速度</th>
                <th>最高速度</th>
                <th>平均转速</th>
                <th>平均纵深</th>
                <th>平均横向</th>
              </tr>
            </thead>
            <tbody>
              {stats.byPlayer.map((p, i) => (
                <tr key={i}>
                  <td>{p.player}</td>
                  <td>{typeLabel(p.shotType)}</td>
                  <td className="mono">{p.count}</td>
                  <td className="mono" style={{ color: p.inCount / p.count > 0.6 ? 'var(--in)' : 'var(--out)' }}>
                    {((p.inCount / p.count) * 100).toFixed(0)}%
                  </td>
                  <td className="mono">{p.avgSpeed.toFixed(0)}</td>
                  <td className="mono">{p.maxSpeed.toFixed(0)}</td>
                  <td className="mono">{p.avgRpm.toFixed(0)}</td>
                  <td className="mono">{(p.avgDepth * 100).toFixed(0)} cm</td>
                  <td className="mono">{p.avgLateral.toFixed(2)} m</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {stats.meanLandingErrorMm !== null && (
        <div className="card">
          <div className="row" style={{ gap: 8, color: 'var(--fg-dim)' }}>
            <IconAlert />
            <span className="tiny">
              合成数据的落点与真值平均误差 {stats.meanLandingErrorMm.toFixed(1)} mm，平均预测 σ {stats.meanSigmaMm.toFixed(1)} mm。
              {stats.meanLandingErrorMm < 5 ? ' 达到 5 mm 精度目标。' : ' 高于 5 mm 目标，可复核低置信度球。'}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

const selStyle: React.CSSProperties = {
  background: 'var(--bg-elev2)',
  border: '1px solid var(--line)',
  borderRadius: 7,
  padding: '5px 8px',
  color: 'var(--fg)',
  fontSize: 12,
};

function Stat({ label, value, unit, good, warn }: { label: string; value: string; unit?: string; good?: boolean; warn?: boolean }) {
  return (
    <div className="stat">
      <div className="label">{label}</div>
      <div className={`value ${good ? 'good' : warn ? 'warn' : ''}`}>
        {value}
        {unit && <small>{unit}</small>}
      </div>
    </div>
  );
}

function HeatmapCanvas({ shots, filter }: { shots: import('../app/types.ts').Shot[]; filter: HeatmapRequest }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const cells = useMemo(() => landingHeatmap(shots, filter, 0.5), [shots, filter]);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const W = canvas.clientWidth;
    const H = canvas.clientHeight;
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawCourt(ctx, W, H, cells);
  }, [cells]);

  // maintain aspect ratio: court is 8.23 x 23.77
  return (
    <div style={{ width: '100%', aspectRatio: '8.23 / 23.77', maxHeight: 520, margin: '0 auto', position: 'relative' }}>
      <canvas ref={ref} style={{ width: '100%', height: '100%', display: 'block' }} />
    </div>
  );
}

function drawCourt(ctx: CanvasRenderingContext2D, W: number, H: number, cells: { x: number; z: number; count: number }[]) {
  const pad = 14;
  const cw = W - pad * 2;
  const ch = H - pad * 2;
  const sx = cw / (COURT.doublesHalfWidth * 2);
  const sz = ch / (COURT.halfLength * 2);
  const toX = (x: number) => pad + (x + COURT.doublesHalfWidth) * sx;
  const toY = (z: number) => pad + (z + COURT.halfLength) * sz;

  // apron
  ctx.fillStyle = '#0d1512';
  ctx.fillRect(0, 0, W, H);
  // court surface
  ctx.fillStyle = '#122a44';
  ctx.fillRect(toX(-COURT.singlesHalfWidth), toY(-COURT.halfLength), COURT.singlesHalfWidth * 2 * sx, COURT.halfLength * 2 * sz);
  // doubles alleys
  ctx.fillStyle = '#0e2238';
  ctx.fillRect(toX(-COURT.doublesHalfWidth), toY(-COURT.halfLength), (COURT.doublesHalfWidth - COURT.singlesHalfWidth) * sx, COURT.halfLength * 2 * sz);
  ctx.fillRect(toX(COURT.singlesHalfWidth), toY(-COURT.halfLength), (COURT.doublesHalfWidth - COURT.singlesHalfWidth) * sx, COURT.halfLength * 2 * sz);

  // heat blobs
  const maxCount = Math.max(1, ...cells.map((c) => c.count));
  for (const c of cells) {
    const px = toX(c.x);
    const py = toY(c.z);
    const inten = 0.3 + 0.7 * (c.count / maxCount);
    const rad = 16 + 10 * (c.count / maxCount);
    const g = ctx.createRadialGradient(px, py, 0, px, py, rad);
    g.addColorStop(0, `rgba(255,80,60,${0.75 * inten})`);
    g.addColorStop(0.5, `rgba(255,170,60,${0.4 * inten})`);
    g.addColorStop(1, 'rgba(255,200,80,0)');
    ctx.fillStyle = g;
    ctx.fillRect(px - rad, py - rad, rad * 2, rad * 2);
  }

  // lines
  ctx.strokeStyle = 'rgba(230,240,250,0.7)';
  ctx.lineWidth = 1.2;
  const line = (x1: number, z1: number, x2: number, z2: number) => {
    ctx.beginPath();
    ctx.moveTo(toX(x1), toY(z1));
    ctx.lineTo(toX(x2), toY(z2));
    ctx.stroke();
  };
  const L = COURT.halfLength;
  const SW = COURT.singlesHalfWidth;
  const DW = COURT.doublesHalfWidth;
  const SZ = COURT.serviceLineZ;
  line(-SW, -L, SW, -L);
  line(-SW, L, SW, L);
  line(-SW, -L, -SW, L);
  line(SW, -L, SW, L);
  line(-DW, -L, -DW, L);
  line(DW, -L, DW, L);
  line(-SW, -SZ, SW, -SZ);
  line(-SW, SZ, SW, SZ);
  line(0, -SZ, 0, SZ);
  // net (thicker, dashed)
  ctx.strokeStyle = 'rgba(120,200,255,0.6)';
  ctx.lineWidth = 2;
  ctx.setLineDash([5, 4]);
  line(-COURT.netPostX, 0, COURT.netPostX, 0);
  ctx.setLineDash([]);

  // orientation labels
  ctx.fillStyle = 'rgba(150,170,190,0.7)';
  ctx.font = '10px system-ui';
  ctx.fillText('远端底线', pad + 4, pad + 12);
  ctx.fillText('近端底线', pad + 4, H - pad - 4);
  ctx.fillText(`${cells.reduce((a, c) => a + c.count, 0)} 个落点`, W - 80, pad + 12);
}

function ServeDonut({ label, made, total, color }: { label: string; made: number; total: number; color: string }) {
  const pct = total > 0 ? made / total : 0;
  const R = 34;
  const C = 2 * Math.PI * R;
  return (
    <div className="center" style={{ flex: 1 }}>
      <svg width={86} height={86} viewBox="0 0 86 86">
        <circle cx="43" cy="43" r={R} fill="none" stroke="var(--bg-elev2)" strokeWidth="9" />
        <circle
          cx="43"
          cy="43"
          r={R}
          fill="none"
          stroke={color}
          strokeWidth="9"
          strokeDasharray={`${C * pct} ${C}`}
          strokeLinecap="round"
          transform="rotate(-90 43 43)"
        />
        <text x="43" y="40" textAnchor="middle" fill="var(--fg)" fontSize="16" fontWeight="600">
          {(pct * 100).toFixed(0)}%
        </text>
        <text x="43" y="55" textAnchor="middle" fill="var(--fg-faint)" fontSize="10">
          {made}/{total}
        </text>
      </svg>
      <div className="tiny muted">{label}命中</div>
    </div>
  );
}

function DepthBars({ shots }: { shots: import('../app/types.ts').Shot[] }) {
  // bucket by depth: service box, no-man's land, deep
  const buckets = { short: 0, mid: 0, deep: 0, out: 0 };
  for (const s of shots) {
    const z = Math.abs(s.bounce.p[2]);
    if (!s.bounce.in) buckets.out++;
    else if (z < COURT.serviceLineZ) buckets.short++;
    else if (z < COURT.halfLength - 3) buckets.mid++;
    else buckets.deep++;
  }
  const total = Math.max(1, shots.length);
  const rows: [string, number, string][] = [
    ['发球区内', buckets.short, 'var(--court)'],
    ['中场', buckets.mid, 'var(--accent)'],
    ['深区（底线附近）', buckets.deep, 'var(--warn)'],
    ['出界', buckets.out, 'var(--bad)'],
  ];
  return (
    <div>
      {rows.map(([label, n, color]) => (
        <div key={label} style={{ marginBottom: 8 }}>
          <div className="row spread tiny" style={{ marginBottom: 3 }}>
            <span className="muted">{label}</span>
            <span className="mono">{n}</span>
          </div>
          <div className="bar">
            <i style={{ width: `${(n / total) * 100}%`, background: color }} />
          </div>
        </div>
      ))}
    </div>
  );
}

function typeLabel(t: string): string {
  return (
    { serve: '发球', forehand: '正手', backhand: '反手', volley: '截击', smash: '高压', other: '其他' } as Record<string, string>
  )[t] ?? t;
}
