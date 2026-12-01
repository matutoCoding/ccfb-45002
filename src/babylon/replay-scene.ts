import { Engine, Scene, ArcRotateCamera, Vector3, HemisphericLight, DirectionalLight } from '@babylonjs/core';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { Color3, Color4 } from '@babylonjs/core/Maths/math.color';
import type { BounceEvent, CourtDef, Shot, SolveResult } from '../types';
import { courtLines, contactPatch } from '../core/court';

export interface ReplayHandle {
  dispose: () => void;
  setShotIndex: (i: number) => void;
  setPlaying: (playing: boolean) => void;
  setSpeed: (mult: number) => void;
  focusCloseCall: (b: BounceEvent) => void;
  resetView: () => void;
}

export function createReplay(
  canvas: HTMLCanvasElement,
  court: CourtDef,
  result: SolveResult,
  onChange: (shotIndex: number, playing: boolean) => void,
): ReplayHandle {
  const engine = new Engine(canvas, true, { preserveDrawingBuffer: true, stencil: true });
  const scene = new Scene(engine);
  scene.clearColor = new Color4(0.06, 0.08, 0.11, 1);

  const camera = new ArcRotateCamera('cam', -Math.PI / 2, Math.PI / 3.2, 26, new Vector3(0, 0, 1), scene);
  camera.attachControl(canvas, true);
  camera.wheelPrecision = 8;
  camera.lowerRadiusLimit = 1.5;
  camera.upperRadiusLimit = 60;
  camera.minZ = 0.05;

  const hemi = new HemisphericLight('hemi', new Vector3(0, 0, 1), scene);
  hemi.intensity = 0.7;
  const sun = new DirectionalLight('sun', new Vector3(-0.4, -0.6, -1), scene);
  sun.intensity = 0.8;

  buildCourt(scene, court);

  // 轨迹与球
  const ball = MeshBuilder.CreateSphere('ball', { diameter: court.ballRadius * 2, segments: 16 }, scene);
  const ballMat = new StandardMaterial('ball-mat', scene);
  ballMat.diffuseColor = new Color3(0.95, 0.85, 0.25);
  ballMat.emissiveColor = new Color3(0.35, 0.3, 0.05);
  ball.material = ballMat;

  const bounceMarkers: { mesh: ReturnType<typeof MeshBuilder.CreateDisc>; event: BounceEvent }[] = [];
  const contactMarkers: ReturnType<typeof MeshBuilder.CreateDisc>[] = [];
  buildShots(scene, court, result.shots, bounceMarkers, contactMarkers);

  // 动画状态
  let shotIndex = 0;
  let playing = true;
  let speedMult = 0.35;
  let samplePos = 0;

  const shotSamples = (i: number) => result.shots[Math.max(0, Math.min(result.shots.length - 1, i))].samples;

  engine.runRenderLoop(() => {
    const samples = shotSamples(shotIndex);
    if (playing && samples.length > 1) {
      samplePos += engine.getDeltaTime() * 0.001 * speedMult * 60;
      if (samplePos >= samples.length - 1) {
        samplePos = 0;
        shotIndex = (shotIndex + 1) % result.shots.length;
        onChange(shotIndex, true);
      }
    }
    const cur = shotSamples(shotIndex);
    if (cur.length) {
      const i0 = Math.min(cur.length - 1, Math.floor(samplePos));
      const i1 = Math.min(cur.length - 1, i0 + 1);
      const f = samplePos - i0;
      const a = cur[i0].pos;
      const b = cur[i1].pos;
      ball.position.set(
        a[0] + (b[0] - a[0]) * f,
        a[1] + (b[1] - a[1]) * f,
        a[2] + (b[2] - a[2]) * f,
      );
    }
    scene.render();
  });

  const resize = () => engine.resize();
  window.addEventListener('resize', resize);

  return {
    dispose() {
      window.removeEventListener('resize', resize);
      scene.dispose();
      engine.dispose();
    },
    setShotIndex(i) {
      shotIndex = Math.max(0, Math.min(result.shots.length - 1, i));
      samplePos = 0;
      onChange(shotIndex, playing);
    },
    setPlaying(p) { playing = p; onChange(shotIndex, p); },
    setSpeed(m) { speedMult = m; },
    focusCloseCall(b) {
      camera.target.set(b.contact[0], b.contact[1], 0.3);
      camera.radius = 1.4;
      camera.alpha = -Math.PI / 2;
      camera.beta = Math.PI / 3.5;
    },
    resetView() {
      camera.target.set(0, 0, 1);
      camera.radius = 26;
      camera.alpha = -Math.PI / 2;
      camera.beta = Math.PI / 3.2;
    },
  };
}

function buildCourt(scene: Scene, court: CourtDef): void {
  const ground = MeshBuilder.CreateGround('court-ground', {
    width: court.doublesWidth + 4, height: court.length + 4, subdivisions: 2,
  }, scene);
  const gMat = new StandardMaterial('ground-mat', scene);
  gMat.diffuseColor = new Color3(0.16, 0.38, 0.24);
  ground.material = gMat;

  const lineMat = new StandardMaterial('line-mat', scene);
  lineMat.diffuseColor = new Color3(0.96, 0.96, 0.92);
  lineMat.emissiveColor = new Color3(0.3, 0.3, 0.28);

  for (const line of courtLines(court)) {
    const dx = line.b[0] - line.a[0];
    const dy = line.b[1] - line.a[1];
    const len = Math.hypot(dx, dy);
    const strip = MeshBuilder.CreateBox(`line-${line.name}`, { width: 0.05, height: 0.05, depth: len }, scene);
    strip.position.set((line.a[0] + line.b[0]) / 2, (line.a[1] + line.b[1]) / 2, 0.006);
    // 盒子默认沿 z, 绕 z 旋转对齐场地 xy 平面内的方向
    strip.rotation.z = Math.atan2(-dx, dy);
    strip.material = lineMat;
  }

  // 球网
  const netMat = new StandardMaterial('net-mat', scene);
  netMat.diffuseColor = new Color3(0.85, 0.85, 0.9);
  netMat.alpha = 0.55;
  const net = MeshBuilder.CreateBox('net', { width: court.singlesWidth, height: court.netHeightCenter, depth: 0.02 }, scene);
  net.position.set(0, 0, court.netHeightCenter / 2);
  net.material = netMat;
}

function buildShots(
  scene: Scene,
  court: CourtDef,
  shots: Shot[],
  bounceMarkers: { mesh: ReturnType<typeof MeshBuilder.CreateDisc>; event: BounceEvent }[],
  contactMarkers: ReturnType<typeof MeshBuilder.CreateDisc>[],
): void {
  const trajMat = new StandardMaterial('traj-mat', scene);
  trajMat.emissiveColor = new Color3(0.21, 0.77, 0.94);
  trajMat.diffuseColor = new Color3(0.1, 0.4, 0.5);
  trajMat.alpha = 0.85;

  const inMat = new StandardMaterial('bounce-in', scene);
  inMat.emissiveColor = new Color3(0.18, 0.71, 0.49);
  const outMat = new StandardMaterial('bounce-out', scene);
  outMat.emissiveColor = new Color3(0.91, 0.33, 0.33);
  const closeMat = new StandardMaterial('bounce-close', scene);
  closeMat.emissiveColor = new Color3(0.94, 0.66, 0.2);

  shots.forEach((shot, si) => {
    if (shot.samples.length > 1) {
      const points = shot.samples.map((s) => new Vector3(s.pos[0], s.pos[1], s.pos[2]));
      const tube = MeshBuilder.CreateTube(`traj-${si}`, {
        path: points, radius: 0.012, tessellation: 6,
      }, scene);
      tube.material = trajMat;
    }
    if (!shot.bounce) return;
    const b = shot.bounce;
    const disc = MeshBuilder.CreateDisc(`bounce-${si}`, { radius: court.ballRadius, tessellation: 28 }, scene);
    disc.position.set(b.contact[0], b.contact[1], 0.012);
    disc.rotation.x = -Math.PI / 2;
    disc.material = b.closeCall ? closeMat : b.inCourt ? inMat : outMat;
    bounceMarkers.push({ mesh: disc, event: b });

    // 接触印多边形(压线复核用)
    const patchPts = contactPatch(b.contact, court.ballRadius, 28);
    const patch = MeshBuilder.CreateDisc(`contact-${si}`, { radius: court.ballRadius * 1.02, tessellation: 28 }, scene);
    patch.position.set(b.contact[0], b.contact[1], 0.015);
    patch.rotation.x = -Math.PI / 2;
    const pMat = new StandardMaterial(`patch-mat-${si}`, scene);
    pMat.diffuseColor = b.inCourt ? new Color3(0.3, 0.85, 0.55) : new Color3(0.95, 0.45, 0.45);
    pMat.alpha = 0.35;
    patch.material = pMat;
    contactMarkers.push(patch);
    void patchPts;
  });
}
