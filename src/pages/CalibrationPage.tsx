import { useMemo, useState } from 'react';
import { useApp } from '../app/store.ts';
import { CalibrationCanvas } from '../app/CalibrationCanvas.tsx';
import { COURT_LANDMARKS } from '../core/court.ts';
import type { CameraParams } from '../core/camera.ts';
import { cloneCamera, lookAtCamera, project } from '../core/camera.ts';
import { calibrateFromClicks, type Correspondence } from '../core/calibration.ts';
import type { LandmarkPick } from '../core/calibrationTypes.ts';
import { IconCamera, IconCheck, IconAlert, IconUpload, IconTarget } from '../app/icons.tsx';
import { saveSession } from '../app/storage.ts';

export function CalibrationPage() {
  const session = useApp((s) => s.session);
  const cameras = useApp((s) => s.cameras);
  const updateCamera = useApp((s) => s.updateCamera);
  const setPage = useApp((s) => s.setPage);

  const [activeCam, setActiveCam] = useState(0);
  const [picksByCam, setPicksByCam] = useState<Record<number, LandmarkPick[]>>({});
  const [activeLandmark, setActiveLandmark] = useState<string | null>(COURT_LANDMARKS[0].id);
  const [result, setResult] = useState<Record<number, { rmsPx: number; sigma: { rotDeg: number; transMm: number }; warnings: string[] }>>({});
  const [importMsg, setImportMsg] = useState<string | null>(null);

  const cam = cameras[activeCam]?.camera;
  const picks = picksByCam[activeCam] ?? [];

  const correspondences: Correspondence[] = useMemo(() => {
    return picks.map((p) => {
      const lm = COURT_LANDMARKS.find((l) => l.id === p.landmarkId)!;
      return { world: lm.p, pixel: [p.u, p.v] as [number, number], landmarkId: p.landmarkId };
    });
  }, [picks]);

  const reprojections = useMemo(() => {
    if (!cam) return [];
    return correspondences.map((c) => {
      const p = project(cam, c.world);
      if (!p) return { landmarkId: c.landmarkId!, u: c.pixel[0], v: c.pixel[1], err: 99 };
      const err = Math.hypot(p[0] - c.pixel[0], p[1] - c.pixel[1]);
      return { landmarkId: c.landmarkId!, u: c.pixel[0], v: c.pixel[1], err };
    });
  }, [cam, correspondences]);

  if (!session) {
    return (
      <div className="empty">
        <div className="big">
          <IconCamera />
        </div>
        <div>请先在“训练记录”里打开一场训练</div>
      </div>
    );
  }

  function onPick(landmarkId: string, u: number, v: number) {
    setPicksByCam((prev) => {
      const cur = (prev[activeCam] ?? []).filter((p) => p.landmarkId !== landmarkId);
      return { ...prev, [activeCam]: [...cur, { landmarkId, u, v }] };
    });
  }

  function runSolve() {
    if (!cam) return;
    if (correspondences.length < 4) return;
    const res = calibrateFromClicks(cloneCamera(cam), correspondences);
    updateCamera(activeCam, res.camera, res.rmsPx);
    setResult((r) => ({ ...r, [activeCam]: { rmsPx: res.rmsPx, sigma: res.poseSigma, warnings: res.warnings } }));
  }

  async function persist() {
    const updated = { ...session!, cameras };
    await saveSession(updated);
    setImportMsg('标定已保存');
  }

  function loadFromFile(files: FileList) {
    // A calibration file exported by the cameras: JSON with either a full pose or
    // intrinsics + landmark clicks. We accept a pragmatic shape.
    const file = files[0];
    if (!file) return;
    file.text().then((text) => {
      try {
        const obj = JSON.parse(text);
        const list = Array.isArray(obj) ? obj : [obj];
        const next = cameras.slice();
        let applied = 0;
        for (const entry of list) {
          const idx = cameras.findIndex((c) => c.camera.id === entry.id || c.camera.id === entry.cameraId);
          if (idx < 0) continue;
          const base = next[idx].camera;
          const intr = {
            ...base.intrinsics,
            fx: entry.fx ?? base.intrinsics.fx,
            fy: entry.fy ?? base.intrinsics.fy,
            cx: entry.cx ?? base.intrinsics.cx,
            cy: entry.cy ?? base.intrinsics.cy,
            k1: entry.k1 ?? base.intrinsics.k1,
            k2: entry.k2 ?? base.intrinsics.k2,
            k3: entry.k3 ?? 0,
            p1: entry.p1 ?? base.intrinsics.p1,
            p2: entry.p2 ?? base.intrinsics.p2,
          };
          let cam2: CameraParams = { ...base, intrinsics: intr };
          if (Array.isArray(entry.R) && Array.isArray(entry.t)) {
            cam2 = { ...cam2, R: entry.R, t: entry.t };
          }
          next[idx] = { ...next[idx], camera: cam2, fromFile: true, calibratedAt: Date.now() };
          applied++;
        }
        if (applied === 0) {
          // single file matching the active camera
          const entry = list[0];
          const base = next[activeCam].camera;
          const intr = {
            ...base.intrinsics,
            fx: entry.fx ?? base.intrinsics.fx,
            fy: entry.fy ?? base.intrinsics.fy,
            cx: entry.cx ?? base.intrinsics.cx,
            cy: entry.cy ?? base.intrinsics.cy,
            k1: entry.k1 ?? base.intrinsics.k1,
            k2: entry.k2 ?? base.intrinsics.k2,
            k3: entry.k3 ?? 0,
            p1: entry.p1 ?? base.intrinsics.p1,
            p2: entry.p2 ?? base.intrinsics.p2,
          };
          let cam2: CameraParams = { ...base, intrinsics: intr };
          if (Array.isArray(entry.R) && Array.isArray(entry.t)) cam2 = { ...cam2, R: entry.R, t: entry.t };
          next[activeCam] = { ...next[activeCam], camera: cam2, fromFile: true };
          applied = 1;
        }
        useApp.getState().setCameras(next);
        setImportMsg(`已导入 ${applied} 个标定文件`);
      } catch (e) {
        setImportMsg(`导入失败：${(e as Error).message}`);
      }
    });
  }

  function resetCamera() {
    const c = cameras[activeCam];
    // a neutral "look at court centre from behind the baseline" seed
    const seed = lookAtCamera(c.camera.id, c.camera.width, c.camera.height, [0, 4, -20], [0, 0.9, 0], c.camera.intrinsics.fx);
    updateCamera(activeCam, { ...seed, intrinsics: c.camera.intrinsics }, 0);
    setPicksByCam((p) => ({ ...p, [activeCam]: [] }));
    setResult((r) => {
      const n = { ...r };
      delete n[activeCam];
      return n;
    });
  }

  return (
    <div style={{ display: 'flex', height: '100%', gap: 0, margin: -22 }}>
      {/* left: camera list */}
      <div
        style={{
          width: 240,
          flex: '0 0 240px',
          borderRight: '1px solid var(--line)',
          padding: 16,
          overflowY: 'auto',
          background: 'var(--bg-elev)',
        }}
      >
        <h3 style={{ fontSize: 12, margin: '0 0 10px', color: 'var(--fg-dim)', textTransform: 'uppercase' }}>机位</h3>
        {cameras.map((c, i) => (
          <button
            key={c.camera.id}
            className={`nav-item ${i === activeCam ? 'active' : ''}`}
            style={{ marginBottom: 4 }}
            onClick={() => setActiveCam(i)}
          >
            <span className="ic">
              <IconCamera />
            </span>
            <span style={{ minWidth: 0, flex: 1 }}>
              <span style={{ display: 'block', fontSize: 13 }}>{c.camera.id}</span>
              <span className="tiny faint">
                {c.fromFile ? '文件' : '点击标定'} · {c.rmsPx > 0 ? `${c.rmsPx.toFixed(1)}px` : '未解算'}
              </span>
            </span>
          </button>
        ))}
        <div className="divider" />
        <label className="btn ghost sm" style={{ position: 'relative', overflow: 'hidden', width: '100%' }}>
          <IconUpload />
          导入标定文件
          <input
            type="file"
            accept="application/json,.json"
            style={{ position: 'absolute', inset: 0, opacity: 0, cursor: 'pointer' }}
            onChange={(e) => {
              if (e.target.files) loadFromFile(e.target.files);
              e.target.value = '';
            }}
          />
        </label>
        {importMsg && (
          <div className="tiny muted" style={{ marginTop: 10, lineHeight: 1.5 }}>
            {importMsg}
          </div>
        )}
      </div>

      {/* centre: canvas */}
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <div className="canvas-host" style={{ flex: 1 }}>
          {cam && (
            <CalibrationCanvas
              camera={cam}
              picks={picks}
              activeLandmark={activeLandmark}
              onPick={onPick}
              reprojections={reprojections}
            />
          )}
          {cam && (
            <div className="overlay-panel" style={{ left: 16, top: 16, maxWidth: 280 }}>
              <div className="tiny faint" style={{ marginBottom: 6 }}>
                当前机位
              </div>
              <div style={{ fontWeight: 600 }}>{cam.id}</div>
              <div className="tiny muted" style={{ marginTop: 4 }}>
                {cam.width}×{cam.height} · f≈{cam.intrinsics.fx.toFixed(0)}px
              </div>
            </div>
          )}
          {result[activeCam] && (
            <div className="overlay-panel" style={{ right: 16, top: 16, minWidth: 200 }}>
              <div className="row spread">
                <span className="tiny faint">重投影 RMS</span>
                <span className="mono" style={{ color: result[activeCam].rmsPx < 3 ? 'var(--accent)' : 'var(--warn)' }}>
                  {result[activeCam].rmsPx.toFixed(2)} px
                </span>
              </div>
              <div className="row spread" style={{ marginTop: 6 }}>
                <span className="tiny faint">旋转不确定度</span>
                <span className="mono">{result[activeCam].sigma.rotDeg.toFixed(2)}°</span>
              </div>
              <div className="row spread" style={{ marginTop: 4 }}>
                <span className="tiny faint">平移不确定度</span>
                <span className="mono">{result[activeCam].sigma.transMm.toFixed(0)} mm</span>
              </div>
              {result[activeCam].warnings.map((w) => (
                <div key={w} className="tiny" style={{ marginTop: 8, color: 'var(--warn)', display: 'flex', gap: 5 }}>
                  <IconAlert /> {w}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* right: landmark picker */}
      <div
        style={{
          width: 300,
          flex: '0 0 300px',
          borderLeft: '1px solid var(--line)',
          padding: 16,
          overflowY: 'auto',
          background: 'var(--bg-elev)',
        }}
      >
        <div className="row spread" style={{ marginBottom: 10 }}>
          <h3 style={{ fontSize: 12, margin: 0, color: 'var(--fg-dim)', textTransform: 'uppercase' }}>场地线特征点</h3>
          <span className="pill neutral">{picks.length}/19</span>
        </div>
        <div className="tiny muted" style={{ marginBottom: 12, lineHeight: 1.5 }}>
          选一个点，在画面里点它对应的位置。至少 4 个（建议 6-8 个），尽量分散在场地上。
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
          {COURT_LANDMARKS.map((lm) => {
            const picked = picks.find((p) => p.landmarkId === lm.id);
            return (
              <button
                key={lm.id}
                onClick={() => setActiveLandmark(lm.id)}
                className="row"
                style={{
                  padding: '7px 10px',
                  borderRadius: 7,
                  border: '1px solid',
                  borderColor: activeLandmark === lm.id ? 'var(--accent-dim)' : 'transparent',
                  background: activeLandmark === lm.id ? 'var(--bg-elev2)' : 'transparent',
                  color: 'var(--fg)',
                  fontSize: 12.5,
                  textAlign: 'left',
                  justifyContent: 'space-between',
                }}
              >
                <span>{lm.label}</span>
                {picked ? (
                  <span style={{ color: 'var(--accent)' }}>
                    <IconCheck />
                  </span>
                ) : (
                  <span className="faint tiny">点击</span>
                )}
              </button>
            );
          })}
        </div>
        <div className="divider" />
        <button className="btn primary" style={{ width: '100%' }} disabled={correspondences.length < 4} onClick={runSolve}>
          <IconTarget />
          解算外参 ({correspondences.length} 点)
        </button>
        <div className="row" style={{ marginTop: 8, gap: 8 }}>
          <button className="btn ghost sm" style={{ flex: 1 }} onClick={resetCamera}>
            重置
          </button>
          <button className="btn ghost sm" style={{ flex: 1 }} onClick={persist}>
            保存全部
          </button>
        </div>
        <div className="divider" />
        <button className="btn sm" style={{ width: '100%' }} onClick={() => setPage('solve')}>
          前往轨迹解算 →
        </button>
      </div>
    </div>
  );
}
