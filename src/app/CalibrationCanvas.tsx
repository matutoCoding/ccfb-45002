/**
 * A 2D "camera view" for calibration: shows the court projected through the
 * current camera pose, with the clickable line landmarks overlaid.
 *
 * The coach picks a landmark from the list, then clicks the corresponding spot
 * in the video frame (here simulated by the projected court). Because the camera
 * pose is what we are solving for, the projected court moves as clicks are added —
 * which is exactly the feedback that tells you whether the calibration is sane.
 */
import { useEffect, useRef } from 'react';
import type { CameraParams } from '../core/camera.ts';
import { cameraPose, pixelRay, project } from '../core/camera.ts';
import { COURT, COURT_LANDMARKS, courtSegments } from '../core/court.ts';
import type { LandmarkPick } from '../core/calibrationTypes.ts';

interface Props {
  camera: CameraParams;
  picks: LandmarkPick[];
  activeLandmark: string | null;
  onPick: (landmarkId: string, u: number, v: number) => void;
  /** resolved correspondences to draw as reprojection crosshairs */
  reprojections?: { landmarkId: string; u: number; v: number; err: number }[];
}

export function CalibrationCanvas({ camera, picks, activeLandmark, onPick, reprojections }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const wrap = wrapRef.current;
    if (!canvas || !wrap) return;
    const dpr = window.devicePixelRatio || 1;
    const w = wrap.clientWidth;
    const h = wrap.clientHeight;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    draw(ctx, w, h, camera, picks, activeLandmark, reprojections);
  }, [camera, picks, activeLandmark, reprojections]);

  function handleClick(e: React.MouseEvent<HTMLCanvasElement>) {
    if (!activeLandmark) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const u = ((e.clientX - rect.left) / rect.width) * camera.width;
    const v = ((e.clientY - rect.top) / rect.height) * camera.height;
    onPick(activeLandmark, u, v);
  }

  return (
    <div className="canvas-host" ref={wrapRef} style={{ background: '#0a0e13' }}>
      <canvas ref={canvasRef} onClick={handleClick} style={{ cursor: activeLandmark ? 'crosshair' : 'default' }} />
    </div>
  );
}

function draw(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  cam: CameraParams,
  picks: LandmarkPick[],
  active: string | null,
  reprojections?: { landmarkId: string; u: number; v: number; err: number }[],
) {
  const sx = w / cam.width;
  const sy = h / cam.height;
  // dark video-frame background with a subtle vignette
  ctx.fillStyle = '#0a0e13';
  ctx.fillRect(0, 0, w, h);
  const g = ctx.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, Math.max(w, h) * 0.7);
  g.addColorStop(0, 'rgba(30,50,70,0.35)');
  g.addColorStop(1, 'rgba(5,8,12,0.9)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);

  // draw the court as projected through the calibration camera
  const pose = cameraPose(cam);
  void pose;
  const segs = courtSegments(true);
  ctx.lineWidth = 2;
  ctx.strokeStyle = 'rgba(90, 190, 255, 0.55)';
  for (const [a, b] of segs) {
    const pa = project(cam, a as [number, number, number]);
    const pb = project(cam, b as [number, number, number]);
    if (!pa || !pb) continue;
    ctx.beginPath();
    ctx.moveTo(pa[0] * sx, pa[1] * sy);
    ctx.lineTo(pb[0] * sx, pb[1] * sy);
    ctx.stroke();
  }

  // net
  ctx.strokeStyle = 'rgba(90,190,255,0.8)';
  ctx.lineWidth = 2.5;
  const nl = project(cam, [-COURT.netPostX, 0, 0]);
  const nr = project(cam, [COURT.netPostX, 0, 0]);
  const nc = project(cam, [0, COURT.netHeightCenter, 0]);
  if (nl && nr && nc) {
    ctx.beginPath();
    ctx.moveTo(nl[0] * sx, nl[1] * sy);
    ctx.quadraticCurveTo(nc[0] * sx, nc[1] * sy, nr[0] * sx, nr[1] * sy);
    ctx.stroke();
  }

  // landmark markers (small dots at projected positions)
  ctx.fillStyle = 'rgba(120, 210, 255, 0.45)';
  for (const lm of COURT_LANDMARKS) {
    const p = project(cam, lm.p);
    if (!p) continue;
    ctx.beginPath();
    ctx.arc(p[0] * sx, p[1] * sy, 2.5, 0, Math.PI * 2);
    ctx.fill();
  }

  // active landmark target
  if (active) {
    const lm = COURT_LANDMARKS.find((l) => l.id === active);
    if (lm) {
      const p = project(cam, lm.p);
      if (p) {
        ctx.strokeStyle = 'rgba(62,224,160,0.9)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(p[0] * sx, p[1] * sy, 9, 0, Math.PI * 2);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(p[0] * sx - 14, p[1] * sy);
        ctx.lineTo(p[0] * sx + 14, p[1] * sy);
        ctx.moveTo(p[0] * sx, p[1] * sy - 14);
        ctx.lineTo(p[0] * sx, p[1] * sy + 14);
        ctx.stroke();
      }
    }
  }

  // clicked points
  for (const pk of picks) {
    const cx = pk.u * sx;
    const cy = pk.v * sy;
    ctx.strokeStyle = 'rgba(240,176,64,0.95)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(cx - 7, cy - 7);
    ctx.lineTo(cx + 7, cy + 7);
    ctx.moveTo(cx + 7, cy - 7);
    ctx.lineTo(cx - 7, cy + 7);
    ctx.stroke();
    const lm = COURT_LANDMARKS.find((l) => l.id === pk.landmarkId);
    ctx.fillStyle = 'rgba(240,176,64,0.9)';
    ctx.font = '11px system-ui';
    ctx.fillText(lm?.label ?? pk.landmarkId, cx + 10, cy - 8);
  }

  // reprojection crosshairs (green if good, red if off)
  if (reprojections) {
    for (const r of reprojections) {
      const cx = r.u * sx;
      const cy = r.v * sy;
      ctx.strokeStyle = r.err < 3 ? 'rgba(62,224,160,0.85)' : r.err < 8 ? 'rgba(240,176,64,0.85)' : 'rgba(229,83,75,0.9)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(cx, cy, 5, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  // HUD: pose readout
  ctx.fillStyle = 'rgba(200,220,240,0.65)';
  ctx.font = '11px ui-monospace, monospace';
  const cy0 = cameraPose(cam).center;
  const fd = pixelRay(cam, [cam.width / 2, cam.height / 2]).dir;
  ctx.fillText(
    `机位 (${cy0[0].toFixed(1)}, ${cy0[1].toFixed(1)}, ${cy0[2].toFixed(1)}) m   视线 (${fd[0].toFixed(2)}, ${fd[1].toFixed(2)}, ${fd[2].toFixed(2)})`,
    12,
    h - 14,
  );
}
