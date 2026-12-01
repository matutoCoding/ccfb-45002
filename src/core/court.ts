import type { CourtDef, Vec3 } from '../types';

export const STANDARD_COURT: CourtDef = {
  id: 'court-itf-standard',
  name: 'ITF 标准硬地场',
  length: 23.774,
  doublesWidth: 10.973,
  singlesWidth: 8.23,
  serviceLineDist: 6.401,
  netHeightCenter: 0.914,
  netHeightPost: 1.07,
  ballRadius: 0.0335,
};

export interface LineSegment {
  a: Vec3;
  b: Vec3;
  name: string;
}

/** 场地所有标线(世界坐标, z=0) */
export function courtLines(court: CourtDef): LineSegment[] {
  const hL = court.length / 2;
  const hD = court.doublesWidth / 2;
  const hS = court.singlesWidth / 2;
  const s = court.serviceLineDist;
  const seg = (name: string, a: [number, number], b: [number, number]): LineSegment => ({
    name,
    a: [a[0], a[1], 0],
    b: [b[0], b[1], 0],
  });
  return [
    // 底线(单打宽度)
    seg('near-baseline', [-hS, -hL], [hS, -hL]),
    seg('far-baseline', [-hS, hL], [hS, hL]),
    // 单打边线
    seg('singles-sideline-left', [-hS, -hL], [-hS, hL]),
    seg('singles-sideline-right', [hS, -hL], [hS, hL]),
    // 双打边线
    seg('doubles-sideline-left', [-hD, -hL], [-hD, hL]),
    seg('doubles-sideline-right', [hD, -hL], [hD, hL]),
    // 发球线
    seg('near-service-line', [-hS, -s], [hS, -s]),
    seg('far-service-line', [-hS, s], [hS, s]),
    // 发球中线
    seg('center-service-line', [0, -s], [0, s]),
    // 底线中点标记
    seg('near-center-mark', [0, -hL], [0, -hL + 0.3]),
    seg('far-center-mark', [0, hL], [0, hL - 0.3]),
  ];
}

/** 标定时可点选的线交点参考点 */
export function courtReferencePoints(court: CourtDef): { name: string; pos: Vec3 }[] {
  const hL = court.length / 2;
  const hS = court.singlesWidth / 2;
  const s = court.serviceLineDist;
  const pts: [string, number, number][] = [
    ['近底线左', -hS, -hL], ['近底线右', hS, -hL],
    ['远底线左', -hS, hL], ['远底线右', hS, hL],
    ['近发球线左', -hS, -s], ['近发球线右', hS, -s],
    ['远发球线左', -hS, hL], ['发球线右远', hS, s],
    ['近发球中线点', 0, -s], ['远发球中线点', 0, s],
    ['网柱左', -hS, 0], ['网柱右', hS, 0],
  ];
  return pts.map(([name, x, y]) => ({ name, pos: [x, y, 0] }));
}

function distPointSegment(px: number, py: number, a: Vec3, b: Vec3): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy || 1;
  let t = ((px - a[0]) * dx + (py - a[1]) * dy) / l2;
  t = Math.min(1, Math.max(0, t));
  return Math.hypot(px - (a[0] + t * dx), py - (a[1] + t * dy));
}

export interface CourtJudgement {
  /** 球边缘到最近界线的带符号距离: 正=界内, 负=出界(m) */
  lineMargin: number;
  nearestLine: string;
  inCourt: boolean;
  /** 接触印是否在发球区内(含对角判断由调用方处理) */
  inServiceBox: boolean;
}

/** 以单打矩形为有效区域判定 */
export function judgePoint(contact: Vec3, court: CourtDef): CourtJudgement {
  const hL = court.length / 2;
  const hS = court.singlesWidth / 2;
  const r = court.ballRadius;
  const x = contact[0];
  const y = contact[1];
  const lines = courtLines(court).filter((l) =>
    l.name.startsWith('singles') || l.name.endsWith('baseline'));

  let nearest = Infinity;
  let nearestName = '';
  for (const l of lines) {
    const d = distPointSegment(x, y, l.a, l.b);
    if (d < nearest) {
      nearest = d;
      nearestName = l.name;
    }
  }
  const inside = Math.abs(x) <= hS && Math.abs(y) <= hL;
  const lineMargin = inside ? nearest - r : -(nearest + r);

  const s = court.serviceLineDist;
  const inServiceBox = Math.abs(x) <= hS && Math.abs(y) >= s && Math.abs(y) <= hL;

  return { lineMargin, nearestLine: nearestName, inCourt: lineMargin >= 0, inServiceBox };
}

/** 发球对角区判断: serverSide 指定发球方半场 */
export function serveInServiceBox(contact: Vec3, serverSide: 'near' | 'far'): boolean {
  const hS = STANDARD_COURT.singlesWidth / 2;
  const s = STANDARD_COURT.serviceLineDist;
  const hL = STANDARD_COURT.length / 2;
  const x = contact[0];
  const y = contact[1];
  if (Math.abs(x) > hS) return false;
  if (serverSide === 'near') return y >= s && y <= hL;
  return y <= -s && y >= -hL;
}

/** 接触印多边形(俯视圆的多边形近似) */
export function contactPatch(center: Vec3, radius: number, segments = 24): Vec3[] {
  const pts: Vec3[] = [];
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    pts.push([center[0] + radius * Math.cos(a), center[1] + radius * Math.sin(a), 0.002]);
  }
  return pts;
}
