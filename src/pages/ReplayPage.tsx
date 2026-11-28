import { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '../app/store.ts';
import type { ReplayScene as ReplaySceneType } from '../app/ReplayScene.ts';
import { IconPlay, IconPause, IconReplay, IconZoom, IconAlert } from '../app/icons.tsx';
import { typeLabel } from './SolvePage.tsx';

type View = 'broadcast' | 'sideline' | 'behind' | 'top' | 'low';

export function ReplayPage() {
  const session = useApp((s) => s.session);
  const rallies = useApp((s) => s.rallies);
  const paths = useApp((s) => s.paths);
  const settings = useApp((s) => s.settings);
  const activeRally = useApp((s) => s.activeRally);
  const setActiveRally = useApp((s) => s.setActiveRally);
  const setActiveShot = useApp((s) => s.setActiveShot);
  const playing = useApp((s) => s.playing);
  const setPlaying = useApp((s) => s.setPlaying);
  const setPage = useApp((s) => s.setPage);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const sceneRef = useRef<ReplaySceneType | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  const [view, setView] = useState<View>('broadcast');
  const [t, setT] = useState(0);
  const [speed, setSpeed] = useState(1);
  const [zoomLanding, setZoomLanding] = useState(false);

  const rally = rallies[activeRally];
  const samples = rally ? paths[rally.id] ?? [] : [];
  const tMin = samples[0]?.t ?? 0;
  const tMax = samples[samples.length - 1]?.t ?? 0;

  const currentShot = useMemo(() => {
    if (!rally) return null;
    // the shot whose time window contains t
    return rally.shots.find((s) => t >= s.startT - 0.02 && t <= s.bounce.t + 0.05) ?? rally.shots[0] ?? null;
  }, [rally, t]);

  // init the babylon scene once (Babylon is ~5 MB; load it only on this page)
  useEffect(() => {
    let disposed = false;
    const onResize = () => sceneRef.current?.resize();
    import('../app/ReplayScene.ts').then(({ ReplayScene }) => {
      if (disposed || !canvasRef.current) return;
      const scene = new ReplayScene(canvasRef.current);
      sceneRef.current = scene;
      setReady(true);
      window.addEventListener('resize', onResize);
    });
    return () => {
      disposed = true;
      window.removeEventListener('resize', onResize);
      sceneRef.current?.dispose();
      sceneRef.current = null;
    };
  }, []);

  // rebuild content when the rally / options change
  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene || !ready || !rally) return;
    scene.setRally(samples, rally.shots, {
      showTrajectories: settings.showTrajectories,
      showHeatmap: settings.showHeatmap,
      highlightShot: currentShot?.index,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, rally, samples, settings.showTrajectories, settings.showHeatmap, currentShot?.index]);

  // drive the ball position + autoplay
  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene) return;
    scene.setTime(t);
  }, [t, ready]);

  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = (now - last) / 1000;
      last = now;
      setT((prev) => {
        const next = prev + dt * speed;
        if (next >= tMax) {
          setPlaying(false);
          return tMax;
        }
        return next;
      });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, speed, tMax, setPlaying]);

  useEffect(() => {
    const scene = sceneRef.current;
    if (!scene || !ready) return;
    if (zoomLanding && currentShot) {
      scene.focusLanding(currentShot.bounce.p as [number, number, number]);
    } else {
      scene.resetTarget();
      scene.setView(view);
    }
    // focus once per zoom toggle / view change, not on every playback frame
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, zoomLanding, ready]);

  // reset the timeline when switching rally
  useEffect(() => {
    setT(samples[0]?.t ?? 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeRally]);

  if (!session) {
    return (
      <div className="empty">
        <div className="big">
          <IconReplay />
        </div>
        <div>请先打开并解算一场训练</div>
      </div>
    );
  }
  if (!rally || samples.length === 0) {
    return (
      <div className="empty">
        <div className="big">
          <IconReplay />
        </div>
        <div>还没有回放数据</div>
        <button className="btn primary" onClick={() => setPage('solve')}>
          前往轨迹解算
        </button>
      </div>
    );
  }

  const shot = currentShot;
  const shotIdxInRally = rally.shots.findIndex((s) => s?.id === shot?.id);

  return (
    <div style={{ display: 'flex', height: '100%', position: 'relative' }}>
      <div ref={wrapRef} style={{ flex: 1, position: 'relative', minWidth: 0 }}>
        <canvas ref={canvasRef} style={{ width: '100%', height: '100%', display: 'block', outline: 'none' }} />

        {/* top-left: rally + shot info */}
        <div className="overlay-panel" style={{ left: 16, top: 16, minWidth: 220 }}>
          <div className="row spread">
            <span className="tiny faint">回合</span>
            <span className="mono">
              {activeRally + 1} / {rallies.length}
            </span>
          </div>
          <div className="row spread" style={{ marginTop: 6 }}>
            <span className="tiny faint">第几拍</span>
            <span className="mono">
              {shotIdxInRally + 1} / {rally.shots.length}
            </span>
          </div>
          {shot && (
            <>
              <div className="divider" style={{ margin: '10px 0' }} />
              <div className="row spread">
                <span style={{ fontWeight: 600, color: shot.bounce.in ? 'var(--in)' : 'var(--out)' }}>
                  {typeLabel(shot.type)}
                </span>
                <span className={`pill ${shot.bounce.in ? 'in' : 'out'}`}>{shot.bounce.in ? '界内' : '出界'}</span>
              </div>
              <div className="tiny muted" style={{ marginTop: 6 }}>
                {shot.player} · {shot.speedAtBounceKmh.toFixed(0)} km/h · {shot.rpm.toFixed(0)} rpm
              </div>
            </>
          )}
        </div>

        {/* top-right: view controls */}
        <div className="overlay-panel" style={{ right: 16, top: 16 }}>
          <div className="tiny faint" style={{ marginBottom: 6 }}>
            视角
          </div>
          <div className="seg-control" style={{ flexWrap: 'wrap' }}>
            {(
              [
                ['broadcast', '转播'],
                ['sideline', '边线'],
                ['behind', '底线'],
                ['top', '俯视'],
                ['low', '低角度'],
              ] as [View, string][]
            ).map(([v, label]) => (
              <button
                key={v}
                className={view === v && !zoomLanding ? 'on' : ''}
                onClick={() => {
                  setZoomLanding(false);
                  setView(v);
                }}
              >
                {label}
              </button>
            ))}
          </div>
          <button
            className={`btn sm ${zoomLanding ? 'primary' : 'ghost'}`}
            style={{ width: '100%', marginTop: 8, justifyContent: 'center' }}
            onClick={() => setZoomLanding((z) => !z)}
          >
            <IconZoom />
            压线特写
          </button>
        </div>

        {/* bottom: timeline */}
        <div className="overlay-panel" style={{ left: 16, right: 16, bottom: 16 }}>
          <div className="row" style={{ gap: 14 }}>
            <button className="btn sm" onClick={() => setPlaying(!playing)} style={{ width: 40, justifyContent: 'center' }}>
              {playing ? <IconPause /> : <IconPlay />}
            </button>
            <button
              className="btn ghost sm"
              onClick={() => {
                setT(samples[0]?.t ?? 0);
                setPlaying(false);
              }}
            >
              重播
            </button>
            <input
              type="range"
              min={tMin}
              max={tMax}
              step={0.001}
              value={t}
              onChange={(e) => {
                setPlaying(false);
                setT(parseFloat(e.target.value));
              }}
              style={{ flex: 1, accentColor: 'var(--accent)' }}
            />
            <span className="mono tiny" style={{ width: 74, textAlign: 'right' }}>
              {(t - tMin).toFixed(2)}s
            </span>
            <div className="seg-control">
              {[0.25, 0.5, 1].map((sp) => (
                <button key={sp} className={speed === sp ? 'on' : ''} onClick={() => setSpeed(sp)}>
                  {sp}×
                </button>
              ))}
            </div>
          </div>
        </div>

        {settings.showHeatmap && (
          <div className="overlay-panel" style={{ left: 16, bottom: 96, padding: '6px 12px' }}>
            <span className="tiny muted">热力图：全部落点密度</span>
          </div>
        )}
      </div>

      {/* right: rally + landing panel */}
      <div
        style={{
          width: 300,
          flex: '0 0 300px',
          borderLeft: '1px solid var(--line)',
          background: 'var(--bg-elev)',
          overflowY: 'auto',
          padding: 16,
        }}
      >
        <h3 style={{ fontSize: 12, margin: '0 0 10px', color: 'var(--fg-dim)', textTransform: 'uppercase' }}>回合列表</h3>
        <div style={{ maxHeight: 160, overflowY: 'auto', marginBottom: 14 }}>
          {rallies.slice(0, 40).map((r, i) => (
            <button
              key={r.id}
              className={`nav-item ${i === activeRally ? 'active' : ''}`}
              style={{ padding: '6px 10px', fontSize: 12.5 }}
              onClick={() => setActiveRally(i)}
            >
              第 {i + 1} 回合
              <span className="spacer" style={{ flex: 1 }} />
              <span className="tiny faint">{r.shots.length} 拍</span>
            </button>
          ))}
        </div>

        <h3 style={{ fontSize: 12, margin: '0 0 10px', color: 'var(--fg-dim)', textTransform: 'uppercase' }}>本回合击球</h3>
        <div style={{ marginBottom: 14 }}>
          {rally.shots.map((s, i) => (
            <button
              key={s.id}
              className={`nav-item ${i === shotIdxInRally ? 'active' : ''}`}
              style={{ padding: '7px 10px', fontSize: 12.5 }}
              onClick={() => {
                setActiveShot(i);
                setT(s.startT);
                setPlaying(false);
              }}
            >
              <span style={{ width: 16 }}>{i + 1}</span>
              {typeLabel(s.type)}
              <span className="spacer" style={{ flex: 1 }} />
              <span className={`pill ${s.bounce.in ? 'in' : 'out'}`} style={{ fontSize: 10 }}>
                {s.bounce.in ? '内' : '外'}
              </span>
            </button>
          ))}
        </div>

        {shot && <LandingPanel shot={shot} />}
      </div>
    </div>
  );
}

function LandingPanel({ shot }: { shot: import('../app/types.ts').Shot }) {
  const b = shot.bounce;
  const inProb = b.inProbability;
  const isClose = Math.abs(b.margin) < 1.96 * b.sigma * 1.5;
  return (
    <div className="card" style={{ padding: 14 }}>
      <h3 style={{ fontSize: 11, margin: '0 0 10px' }}>落点与判罚</h3>
      <div className="row spread" style={{ marginBottom: 6 }}>
        <span className="tiny faint">落点坐标</span>
        <span className="mono tiny">
          ({b.p[0].toFixed(3)}, {b.p[2].toFixed(3)}) m
        </span>
      </div>
      <div className="row spread" style={{ marginBottom: 6 }}>
        <span className="tiny faint">距线</span>
        <span className="mono tiny" style={{ color: b.margin >= 0 ? 'var(--in)' : 'var(--out)' }}>
          {b.margin >= 0 ? '+' : ''}
          {(b.margin * 100).toFixed(1)} cm
          <span className="faint"> ({b.boundary === 'baseline' ? '底线' : '边线'})</span>
        </span>
      </div>
      <div className="row spread" style={{ marginBottom: 10 }}>
        <span className="tiny faint">落点 σ</span>
        <span className="mono tiny">±{(b.sigma * 1000).toFixed(1)} mm</span>
      </div>

      <div
        style={{
          padding: '10px 12px',
          borderRadius: 8,
          background: 'var(--bg-elev2)',
          border: '1px solid',
          borderColor: isClose ? 'var(--warn)' : 'var(--line-soft)',
        }}
      >
        <div className="row spread">
          <span className="tiny muted">判罚置信度</span>
          <span className="mono" style={{ fontWeight: 600, color: inProb > 0.5 ? 'var(--in)' : 'var(--out)' }}>
            {(Math.max(inProb, 1 - inProb) * 100).toFixed(1)}%
          </span>
        </div>
        <div style={{ marginTop: 8 }} className="bar">
          <i style={{ width: `${inProb * 100}%`, background: inProb > 0.5 ? 'var(--in)' : 'var(--out)' }} />
        </div>
        <div className="row spread tiny faint" style={{ marginTop: 4 }}>
          <span>出界概率 {(100 - inProb * 100).toFixed(1)}%</span>
          <span>界内 {((inProb * 100) || 0).toFixed(1)}%</span>
        </div>
        {isClose && (
          <div className="tiny" style={{ marginTop: 8, color: 'var(--warn)', display: 'flex', gap: 5 }}>
            <IconAlert /> 压线球，判罚接近 50/50，建议放大复核
          </div>
        )}
      </div>

      <div className="divider" style={{ margin: '12px 0' }} />
      <Row label="击球点速度" value={`${shot.speedAtHitKmh.toFixed(0)} km/h`} />
      <Row label="落点瞬间速度" value={`${shot.speedAtBounceKmh.toFixed(0)} km/h`} />
      <Row label="旋转" value={`${shot.rpm.toFixed(0)} rpm`} />
      <Row label="旋转类型" value={spinLabel(shot.spin)} />
      <Row label="拟合残差 RMS" value={`${(shot.quality.rmsM * 1000).toFixed(1)} mm`} />
      {b.quality !== 'ok' && (
        <div className="tiny" style={{ marginTop: 8, color: b.quality === 'bad' ? 'var(--bad)' : 'var(--warn)' }}>
          <IconAlert /> {b.quality === 'bad' ? '误差较大，结果仅供参考' : '该拍几何条件一般，宜复核'}
        </div>
      )}
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="row spread" style={{ fontSize: 12, marginBottom: 6 }}>
      <span className="faint">{label}</span>
      <span className="mono">{value}</span>
    </div>
  );
}

function spinLabel(s: string): string {
  return { flat: '平击', topspin: '上旋', slice: '下旋', kick: '侧旋' }[s] ?? s;
}
