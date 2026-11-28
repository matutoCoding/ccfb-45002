/**
 * Babylon.js scene for the replay page.
 *
 * Builds the court, then renders:
 *   - the full reconstructed flight path of the active rally, as a tube
 *   - the ball animated along the path
 *   - a bounce marker on the court with the contact print drawn to scale, and a
 *     95 % uncertainty ellipse around the landing point (this is the "压线" view)
 *   - optional heatmap of every landing
 *
 * The engine is created once and re-used; content is rebuilt when inputs change.
 */
import {
  ArcRotateCamera,
  Color3,
  Color4,
  DirectionalLight,
  DynamicTexture,
  Engine,
  HemisphericLight,
  Matrix,
  MeshBuilder,
  Scene,
  StandardMaterial,
  Vector3,
  Mesh,
} from '@babylonjs/core';
import type { BounceEvent, PathSample, Shot } from '../app/types.ts';
import { COURT } from '../core/court.ts';
import type { V3 } from '../core/vec.ts';

const toV = (p: V3 | number[]) => new Vector3(p[0], p[1], p[2]);

export interface SceneOptions {
  showTrajectories: boolean;
  showHeatmap: boolean;
  highlightShot?: number;
}

export class ReplayScene {
  engine: Engine;
  scene: Scene;
  camera: ArcRotateCamera;
  private ball: Mesh;
  private pathsGroup: Mesh[] = [];
  private markersGroup: Mesh[] = [];
  private samples: PathSample[] | null = null;

  constructor(canvas: HTMLCanvasElement) {
    this.engine = new Engine(canvas, true, { preserveDrawingBuffer: true, stencil: true });
    this.scene = new Scene(this.engine);
    this.scene.clearColor = new Color4(0.03, 0.05, 0.07, 1);

    this.camera = new ArcRotateCamera('cam', -Math.PI / 2, Math.PI / 3.2, 26, new Vector3(0, 0, 0), this.scene);
    this.camera.attachControl(canvas, true);
    this.camera.lowerRadiusLimit = 4;
    this.camera.upperRadiusLimit = 70;
    this.camera.upperBetaLimit = Math.PI / 2.02;
    this.camera.wheelDeltaPercentage = 0.02;
    this.camera.minZ = 0.05;
    this.camera.panningSensibility = 80;

    const hemi = new HemisphericLight('hemi', new Vector3(0.2, 1, 0.1), this.scene);
    hemi.intensity = 0.75;
    hemi.groundColor = new Color3(0.08, 0.12, 0.16);
    const dir = new DirectionalLight('dir', new Vector3(-0.4, -1, 0.3), this.scene);
    dir.intensity = 0.7;
    dir.position = new Vector3(12, 20, -8);

    this.buildCourt();
    this.ball = MeshBuilder.CreateSphere('ball', { diameter: 0.067, segments: 12 }, this.scene);
    const ballMat = new StandardMaterial('ballMat', this.scene);
    ballMat.diffuseColor = new Color3(0.95, 0.85, 0.1);
    ballMat.emissiveColor = new Color3(0.7, 0.6, 0.05);
    this.ball.material = ballMat;
    this.ball.isVisible = false;

    this.engine.runRenderLoop(() => this.scene.render());
  }

  private buildCourt() {
    const ground = MeshBuilder.CreateGround('apron', { width: 22, height: 34 }, this.scene);
    const gm = new StandardMaterial('apronMat', this.scene);
    gm.diffuseColor = new Color3(0.10, 0.16, 0.13);
    gm.specularColor = new Color3(0.03, 0.04, 0.03);
    ground.material = gm;
    ground.position.y = -0.002;

    const inner = MeshBuilder.CreateGround('court', { width: COURT.singlesHalfWidth * 2, height: COURT.halfLength * 2 }, this.scene);
    const im = new StandardMaterial('courtMat', this.scene);
    im.diffuseColor = new Color3(0.09, 0.22, 0.42);
    im.specularColor = new Color3(0.05, 0.1, 0.15);
    inner.material = im;
    inner.position.y = 0;

    // painted lines as thin boxes
    const lineMat = new StandardMaterial('lineMat', this.scene);
    lineMat.diffuseColor = new Color3(0.92, 0.95, 0.98);
    lineMat.emissiveColor = new Color3(0.35, 0.4, 0.45);
    const LW = 0.05;
    const line = (x1: number, z1: number, x2: number, z2: number) => {
      const dx = x2 - x1;
      const dz = z2 - z1;
      const len = Math.hypot(dx, dz);
      if (len < 1e-6) return;
      const box = MeshBuilder.CreateBox('ln', { width: LW, height: 0.004, depth: len + LW }, this.scene);
      box.position.set((x1 + x2) / 2, 0.003, (z1 + z2) / 2);
      box.rotation.y = Math.atan2(dx, dz);
      box.material = lineMat;
    };
    const L = COURT.halfLength;
    const SW = COURT.singlesHalfWidth;
    const DW = COURT.doublesHalfWidth;
    const SZ = COURT.serviceLineZ;
    // baselines + singles + doubles sidelines
    line(-SW, -L, SW, -L);
    line(-SW, L, SW, L);
    line(-SW, -L, -SW, L);
    line(SW, -L, SW, L);
    line(-DW, -L, -DW, L);
    line(DW, -L, DW, L);
    // service lines + centre
    line(-SW, -SZ, SW, -SZ);
    line(-SW, SZ, SW, SZ);
    line(0, -SZ, 0, SZ);
    // centre marks
    line(0, -L, 0, -L + 0.3);
    line(0, L, 0, L - 0.3);

    // net
    const net = MeshBuilder.CreatePlane('net', { width: COURT.netPostX * 2, height: COURT.netHeightCenter }, this.scene);
    const nm = new StandardMaterial('netMat', this.scene);
    nm.diffuseColor = new Color3(0.25, 0.3, 0.35);
    nm.alpha = 0.35;
    nm.backFaceCulling = false;
    net.material = nm;
    net.position.set(0, COURT.netHeightCenter / 2, 0);
    // net posts
    for (const sx of [-1, 1]) {
      const post = MeshBuilder.CreateCylinder('post', { height: COURT.netHeightPost, diameter: 0.08 }, this.scene);
      post.position.set(sx * COURT.netPostX, COURT.netHeightPost / 2, 0);
      post.material = lineMat;
    }
    // net top band
    const band = MeshBuilder.CreateBox('band', { width: COURT.netPostX * 2, height: 0.06, depth: 0.02 }, this.scene);
    band.position.set(0, COURT.netHeightPost, 0);
    band.material = lineMat;
  }

  /** Replace the rendered rally content. */
  setRally(samples: PathSample[], shots: Shot[], opts: SceneOptions) {
    this.clearGroup(this.pathsGroup);
    this.clearGroup(this.markersGroup);
    this.pathsGroup = [];
    this.markersGroup = [];
    this.samples = samples;

    if (samples.length < 2) {
      this.ball.isVisible = false;
      return;
    }

    if (opts.showTrajectories) {
      // draw one polyline per shot, colour by in/out
      let seg: V3[] = [];
      const flush = (shotIdx: number | undefined) => {
        if (seg.length < 2) {
          seg = [];
          return;
        }
        const shot = shotIdx !== undefined ? shots.find((s) => s.index === shotIdx) : undefined;
        const color = shot ? (shot.bounce.in ? new Color3(0.24, 0.88, 0.63) : new Color3(0.9, 0.33, 0.29)) : new Color3(0.5, 0.7, 0.9);
        const tube = MeshBuilder.CreateTube(
          'path',
          { path: seg.map(toV), radius: 0.012, tessellation: 5, cap: Mesh.CAP_ALL },
          this.scene,
        );
        const m = new StandardMaterial('pathMat', this.scene);
        m.emissiveColor = color;
        m.diffuseColor = color;
        tube.material = m;
        this.pathsGroup.push(tube);
        seg = [];
      };
      let lastIdx: number | undefined;
      for (const s of samples) {
        if (s.shotIndex !== lastIdx) {
          flush(lastIdx);
          lastIdx = s.shotIndex;
        }
        seg.push(s.p);
      }
      flush(lastIdx);
    }

    // bounce markers
    for (const shot of shots) {
      this.addBounceMarker(shot, opts.highlightShot === shot.index);
    }

    if (opts.showHeatmap) {
      this.addHeatmap(shots);
    }
    this.ball.isVisible = true;
  }

  private addBounceMarker(shot: Shot, highlight: boolean) {
    const b: BounceEvent = shot.bounce;
    const in_ = b.in;
    const color = in_ ? new Color3(0.24, 0.88, 0.63) : new Color3(0.9, 0.33, 0.29);

    // contact print disc, drawn at true scale (radius = contact print radius)
    const disc = MeshBuilder.CreateDisc('print', { radius: b.printRadius[0], tessellation: 24 }, this.scene);
    disc.rotation.x = Math.PI / 2;
    disc.position.set(b.p[0], 0.006, b.p[2]);
    const dm = new StandardMaterial('printMat', this.scene);
    dm.emissiveColor = color;
    dm.diffuseColor = color;
    dm.alpha = 0.9;
    disc.material = dm;
    this.markersGroup.push(disc);

    // 95% uncertainty ellipse (semi-axis 1.96 sigma)
    if (b.sigma > 0) {
      const r = Math.min(0.12, 1.96 * b.sigma);
      const ring = MeshBuilder.CreateTorus(
        'ellipse',
        { diameter: r * 2, thickness: 0.004, tessellation: 40 },
        this.scene,
      );
      ring.position.set(b.p[0], 0.007, b.p[2]);
      const rm = new StandardMaterial('ringMat', this.scene);
      rm.emissiveColor = color;
      rm.alpha = 0.55;
      ring.material = rm;
      this.markersGroup.push(ring);
    }

    if (highlight) {
      // a perpendicular measuring line from the contact print to the nearest court
      // line, so the "压线" judgement (print edge vs line edge) is unambiguous when
      // the camera zooms in.
      const near = nearestCourtLine(b.p[0], b.p[2], b.boundary);
      const from = new Vector3(b.p[0], 0.012, b.p[2]);
      const to = new Vector3(near.x, 0.012, near.z);
      if (Vector3.Distance(from, to) > 0.002) {
        const guide = MeshBuilder.CreateTube(
          'guide',
          { path: [from, to], radius: 0.0015, tessellation: 6 },
          this.scene,
        );
        const gm2 = new StandardMaterial('guideMat', this.scene);
        gm2.emissiveColor = new Color3(1, 0.9, 0.4);
        guide.material = gm2;
        this.markersGroup.push(guide);
      }
      // a ring exactly at the contact-print edge, slightly larger than the disc
      const edge = MeshBuilder.CreateTorus('printedge', { diameter: b.printRadius[0] * 2 + 0.002, thickness: 0.0012, tessellation: 32 }, this.scene);
      edge.position.set(b.p[0], 0.008, b.p[2]);
      const em = new StandardMaterial('printEdgeMat', this.scene);
      em.emissiveColor = color;
      edge.material = em;
      this.markersGroup.push(edge);

      const halo = MeshBuilder.CreateTorus('halo', { diameter: b.printRadius[0] * 2 + 0.03, thickness: 0.002, tessellation: 40 }, this.scene);
      halo.position.set(b.p[0], 0.01, b.p[2]);
      const hm = new StandardMaterial('haloMat', this.scene);
      hm.emissiveColor = new Color3(1, 0.9, 0.4);
      halo.material = hm;
      this.markersGroup.push(halo);
    }
  }

  private addHeatmap(shots: Shot[]) {
    // a translucent plane over the court with a dynamic texture of landing density
    if (typeof OffscreenCanvas === 'undefined' && typeof document === 'undefined') return;
    const size = 256;
    const tex = new DynamicTexture('heat', { width: size, height: size }, this.scene, false);
    const ctx = tex.getContext() as CanvasRenderingContext2D;
    if (!ctx) return;
    ctx.clearRect(0, 0, size, size);
    const W = COURT.singlesHalfWidth * 2;
    const L = COURT.halfLength * 2;
    for (const s of shots) {
      const px = ((s.bounce.p[0] + COURT.singlesHalfWidth) / W) * size;
      const pz = ((s.bounce.p[2] + COURT.halfLength) / L) * size;
      // radial gradient blob
      const rad = 18;
      const g = ctx.createRadialGradient(px, pz, 0, px, pz, rad);
      g.addColorStop(0, 'rgba(255,90,70,0.55)');
      g.addColorStop(0.5, 'rgba(255,170,60,0.32)');
      g.addColorStop(1, 'rgba(255,200,80,0)');
      ctx.fillStyle = g;
      ctx.fillRect(px - rad, pz - rad, rad * 2, rad * 2);
    }
    tex.update();
    const plane = MeshBuilder.CreateGround('heat', { width: W, height: L }, this.scene);
    // texture v axis flips with the ground's normal: fine for a heatmap
    const pm = new StandardMaterial('heatMat', this.scene);
    pm.diffuseTexture = tex;
    pm.emissiveTexture = tex;
    pm.opacityTexture = tex;
    pm.disableLighting = true;
    pm.alpha = 0.85;
    pm.backFaceCulling = false;
    plane.material = pm;
    plane.position.y = 0.004;
    plane.isPickable = false;
    this.markersGroup.push(plane);
  }

  /** Position the ball at a given time along the active path. */
  setTime(t: number) {
    if (!this.samples || this.samples.length < 2) return;
    const s = this.samples;
    if (t <= s[0].t) {
      this.ball.position.copyFrom(toV(s[0].p));
      return;
    }
    if (t >= s[s.length - 1].t) {
      this.ball.position.copyFrom(toV(s[s.length - 1].p));
      return;
    }
    // binary search
    let lo = 0,
      hi = s.length - 1;
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1;
      if (s[m].t < t) lo = m;
      else hi = m;
    }
    const a = s[lo],
      b = s[hi];
    const f = (t - a.t) / Math.max(1e-9, b.t - a.t);
    this.ball.position.set(
      a.p[0] + f * (b.p[0] - a.p[0]),
      a.p[1] + f * (b.p[1] - a.p[1]),
      a.p[2] + f * (b.p[2] - a.p[2]),
    );
  }

  /** Smoothly move the orbit camera to a named viewpoint. */
  setView(view: 'broadcast' | 'sideline' | 'behind' | 'top' | 'landing' | 'low') {
    const c = this.camera;
    switch (view) {
      case 'broadcast':
        // behind the near baseline, looking down the court's length
        c.alpha = -Math.PI / 2;
        c.beta = Math.PI / 3.6;
        c.radius = 30;
        break;
      case 'sideline':
        c.alpha = 0;
        c.beta = Math.PI / 2.6;
        c.radius = 24;
        break;
      case 'behind':
        c.alpha = Math.PI;
        c.beta = Math.PI / 2.9;
        c.radius = 22;
        break;
      case 'top':
        c.alpha = -Math.PI / 2;
        c.beta = 0.08;
        c.radius = 26;
        break;
      case 'landing':
        c.alpha = -Math.PI / 2;
        c.beta = 0.35;
        c.radius = 11;
        break;
      case 'low':
        c.alpha = -Math.PI / 3;
        c.beta = Math.PI / 2.15;
        c.radius = 14;
        break;
    }
  }

  /** Frame the camera tightly on a landing point for the contact-print view. */
  focusLanding(p: V3) {
    // Frame tightly on the contact print: a ~3 cm mark must fill a good part of
    // the view, with the painted line visible beside it, and a steep angle so the
    // print reads against the line surface.
    this.camera.setTarget(toV(p));
    this.camera.lowerRadiusLimit = 0.4;
    this.camera.minZ = 0.02;
    this.camera.beta = 0.9;
    this.camera.radius = 1.6;
    this.camera.alpha = -Math.PI / 2 + 0.2;
  }

  resetTarget() {
    this.camera.setTarget(new Vector3(0, 0.6, 0));
    this.camera.lowerRadiusLimit = 4;
    this.camera.minZ = 0.05;
  }

  resize() {
    this.engine.resize();
  }

  dispose() {
    this.engine.dispose();
  }

  private clearGroup(meshes: Mesh[]) {
    for (const m of meshes) {
      m.material?.dispose();
      m.dispose();
    }
  }
}

void Matrix;

/** Point on the nearest court line to (x, z). */
function nearestCourtLine(x: number, z: number, boundary: 'baseline' | 'sideline'): { x: number; z: number } {
  if (boundary === 'sideline') {
    const lineX = x >= 0 ? COURT.singlesHalfWidth : -COURT.singlesHalfWidth;
    return { x: lineX, z };
  }
  const lineZ = z >= 0 ? COURT.halfLength : -COURT.halfLength;
  return { x, z: lineZ };
}
