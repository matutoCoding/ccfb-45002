import { useState } from 'react';
import { useApp } from '../app/store.ts';
import { reconstructInWorker } from '../app/workerClient.ts';
import { saveSession } from '../app/storage.ts';
import { IconSolve, IconAlert, IconCheck } from '../app/icons.tsx';
import type { Shot } from '../app/types.ts';

export function SolvePage() {
  const session = useApp((s) => s.session);
  const cameras = useApp((s) => s.cameras);
  const shots = useApp((s) => s.shots);
  const solving = useApp((s) => s.solving);
  const setSolving = useApp((s) => s.setSolving);
  const progress = useApp((s) => s.progress);
  const setProgress = useApp((s) => s.setProgress);
  const setReconstruction = useApp((s) => s.setReconstruction);
  const setError = useApp((s) => s.setError);
  const setPage = useApp((s) => s.setPage);
  const setActiveRally = useApp((s) => s.setActiveRally);
  const timings = useApp((s) => s.timings);
  const [localErr, setLocalErr] = useState<string | null>(null);

  if (!session) {
    return (
      <div className="empty">
        <div className="big">
          <IconSolve />
        </div>
        <div>请先打开一场训练</div>
      </div>
    );
  }

  async function runSolve() {
    if (!session) return;
    setSolving(true);
    setLocalErr(null);
    setError(null);
    try {
      // use the calibrated cameras from the store, not the original file poses
      const sessionWithCams = { ...session, cameras };
      const res = await reconstructInWorker(sessionWithCams, {
        onProgress: (stage, done, total) => setProgress({ stage, done, total }),
      });
      setReconstruction({
        shots: res.shots,
        rallies: res.rallies,
        paths: res.paths,
        points3dCount: res.points3dCount,
        timings: res.timings,
      });
      // persist the solved session for later
      await saveSession({ ...sessionWithCams, rallies: res.rallies, paths: res.paths });
    } catch (e) {
      setLocalErr((e as Error).message);
      setError((e as Error).message);
    } finally {
      setSolving(false);
      setProgress(null);
    }
  }

  const good = shots.filter((s) => s.bounce.quality === 'ok').length;
  const low = shots.filter((s) => s.bounce.quality === 'low').length;
  const bad = shots.filter((s) => s.bounce.quality === 'bad').length;

  return (
    <div className="grid" style={{ maxWidth: 1200 }}>
      <div className="row spread wrap">
        <div>
          <h2 style={{ margin: '0 0 4px', fontSize: 18 }}>轨迹解算</h2>
          <div className="muted tiny">
            四路 2D 轨迹按时间对齐，多视角三角化，逐拍拟合空气阻力与旋转，求落点。
          </div>
        </div>
        <button className="btn primary" disabled={solving} onClick={runSolve}>
          <IconSolve />
          {solving ? '解算中…' : shots.length ? '重新解算' : '开始解算'}
        </button>
      </div>

      {solving && progress && (
        <div className="card">
          <div className="row spread" style={{ marginBottom: 8 }}>
            <span className="row" style={{ gap: 8 }}>
              <span className="spinner" /> {progress.stage}
            </span>
            <span className="mono tiny faint">
              {progress.done}/{progress.total}
            </span>
          </div>
          <div className="bar">
            <i style={{ width: `${(progress.done / Math.max(1, progress.total)) * 100}%` }} />
          </div>
        </div>
      )}

      {localErr && (
        <div className="card" style={{ borderColor: 'var(--bad)' }}>
          <div className="row" style={{ color: 'var(--bad)', gap: 8 }}>
            <IconAlert /> {localErr}
          </div>
        </div>
      )}

      {shots.length > 0 && (
        <>
          <div className="stat-row">
            <div className="stat">
              <div className="label">解算拍数</div>
              <div className="value">
                {shots.length}
                <small>拍</small>
              </div>
            </div>
            <div className="stat">
              <div className="label">落点置信度良好</div>
              <div className="value good">
                {good}
                <small>/ {shots.length}</small>
              </div>
            </div>
            <div className="stat">
              <div className="label">置信度偏低</div>
              <div className="value warn">{low}</div>
            </div>
            <div className="stat">
              <div className="label">需复核</div>
              <div className="value" style={{ color: bad ? 'var(--bad)' : 'inherit' }}>
                {bad}
              </div>
            </div>
            <div className="stat">
              <div className="label">解算耗时</div>
              <div className="value">
                {((timings.align + timings.sync + timings.triangulate + timings.segment + timings.fit) / 1000 || 0).toFixed(1)}
                <small>s</small>
              </div>
            </div>
          </div>

          <div className="grid" style={{ gridTemplateColumns: '1fr 320px' }}>
            <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
              <div style={{ maxHeight: 520, overflowY: 'auto' }}>
                <table className="tbl">
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>球员</th>
                      <th>类型</th>
                      <th>落点 (x, z)</th>
                      <th>速度</th>
                      <th>转速</th>
                      <th>距线</th>
                      <th>σ</th>
                      <th>判定</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shots.map((s, i) => (
                      <ShotRow
                        key={s.id}
                        shot={s}
                        index={i}
                        onOpen={() => {
                          const ri = session.rallies.findIndex((r) => r.shots.some((x) => x.id === s.id));
                          setActiveRally(ri >= 0 ? ri : 0);
                          setPage('replay');
                        }}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <div className="card">
                <h3>解算诊断</h3>
                <DiagRow label="时间对齐" ms={timings.align} />
                <DiagRow label="帧同步 / 补帧" ms={timings.sync} />
                <DiagRow label="多视角三角化" ms={timings.triangulate} />
                <DiagRow label="分段" ms={timings.segment} />
                <DiagRow label="逐拍拟合" ms={timings.fit} />
                <div className="divider" />
                <div className="tiny faint" style={{ lineHeight: 1.6 }}>
                  落点由拟合的物理弹道与地面求交得到，而非直接取最后一个三角化点，因此对帧间噪声不敏感。
                </div>
              </div>
              <div className="card">
                <h3>下一步</h3>
                <button className="btn primary" style={{ width: '100%' }} onClick={() => setPage('replay')}>
                  进入落点回放 →
                </button>
              </div>
            </div>
          </div>
        </>
      )}

      {shots.length === 0 && !solving && (
        <div className="card">
          <div className="empty" style={{ padding: '40px 10px' }}>
            <div className="big">
              <IconCheck />
            </div>
            <div>尚未解算。点击“开始解算”，将用当前标定的机位重建全部落点。</div>
          </div>
        </div>
      )}
    </div>
  );
}

function ShotRow({ shot, index, onOpen }: { shot: Shot; index: number; onOpen: () => void }) {
  const q = shot.bounce.quality;
  return (
    <tr onClick={onOpen} style={{ cursor: 'pointer' }}>
      <td className="faint">{index + 1}</td>
      <td>{shot.player}</td>
      <td>{typeLabel(shot.type)}</td>
      <td className="mono">
        {shot.bounce.p[0].toFixed(2)}, {shot.bounce.p[2].toFixed(2)}
      </td>
      <td className="mono">{shot.speedAtBounceKmh.toFixed(0)} km/h</td>
      <td className="mono">{shot.rpm.toFixed(0)}</td>
      <td className="mono" style={{ color: shot.bounce.in ? 'var(--in)' : 'var(--out)' }}>
        {shot.bounce.margin >= 0 ? '+' : ''}
        {(shot.bounce.margin * 100).toFixed(1)} cm
      </td>
      <td className="mono faint">±{(shot.bounce.sigma * 1000).toFixed(1)} mm</td>
      <td>
        <span className={`pill ${q === 'bad' ? 'low' : shot.bounce.in ? 'in' : 'out'}`}>
          {q === 'bad' ? '复核' : shot.bounce.in ? '界内' : '出界'}
        </span>
      </td>
    </tr>
  );
}

function DiagRow({ label, ms }: { label: string; ms?: number }) {
  return (
    <div className="row spread" style={{ fontSize: 12.5, marginBottom: 7 }}>
      <span className="muted">{label}</span>
      <span className="mono">{ms !== undefined ? `${ms} ms` : '—'}</span>
    </div>
  );
}

export function typeLabel(t: Shot['type']): string {
  return (
    {
      serve: '发球',
      forehand: '正手',
      backhand: '反手',
      volley: '截击',
      smash: '高压',
      other: '其他',
    } as Record<string, string>
  )[t] ?? t;
}
