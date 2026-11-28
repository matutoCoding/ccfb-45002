/**
 * ITF regulation court geometry. World frame: metres, y up, origin at the net
 * centre on the ground plane. +z toward the far baseline, +x to the right when
 * looking from the near baseline toward the far one.
 */

export const COURT = {
  halfLength: 11.885, // baseline at |z|
  singlesHalfWidth: 4.115,
  doublesHalfWidth: 5.485,
  serviceLineZ: 6.4,
  netHeightCenter: 0.914,
  netHeightPost: 1.07,
  netPostX: 6.4, // posts sit outside the doubles alley
  ballRadius: 0.0335,
  /**
   * Radius of the mark a ball leaves on a hard court. The ball deforms at
   * contact, so the print is smaller than the free ball radius; ~1.5 cm is a
   * realistic hard-court scuff, and it is what the "压线 / contact print" view
   * magnifies.
   */
  contactPrintRadius: 0.015,
};

export interface CourtLandmark {
  id: string;
  label: string;
  p: [number, number, number];
  group: 'baseline' | 'sideline' | 'service' | 'net' | 'centre';
}

const L = COURT.halfLength;
const SW = COURT.singlesHalfWidth;
const DW = COURT.doublesHalfWidth;
const SZ = COURT.serviceLineZ;

/**
 * Landmarks a coach can click on court lines. Used both for extrinsic
 * calibration and for drawing a crisp wireframe court.
 */
export const COURT_LANDMARKS: CourtLandmark[] = [
  { id: 'bl_nl', label: '近端底线左角', p: [-SW, 0, -L], group: 'baseline' },
  { id: 'bl_nr', label: '近端底线右角', p: [SW, 0, -L], group: 'baseline' },
  { id: 'bl_fr', label: '远端底线右角', p: [SW, 0, L], group: 'baseline' },
  { id: 'bl_fl', label: '远端底线左角', p: [-SW, 0, L], group: 'baseline' },
  { id: 'sv_nl', label: '近端发球线左端', p: [-SW, 0, -SZ], group: 'service' },
  { id: 'sv_nr', label: '近端发球线右端', p: [SW, 0, -SZ], group: 'service' },
  { id: 'sv_fr', label: '远端发球线右端', p: [SW, 0, SZ], group: 'service' },
  { id: 'sv_fl', label: '远端发球线左端', p: [-SW, 0, SZ], group: 'service' },
  { id: 'cl_n', label: '近端中线端点', p: [0, 0, -L], group: 'centre' },
  { id: 'cl_f', label: '远端中线端点', p: [0, 0, L], group: 'centre' },
  { id: 'cl_ns', label: '近端发球中线交点', p: [0, 0, -SZ], group: 'centre' },
  { id: 'cl_fs', label: '远端发球中线交点', p: [0, 0, SZ], group: 'centre' },
  { id: 'dl_nl', label: '近端双打边线左角', p: [-DW, 0, -L], group: 'sideline' },
  { id: 'dl_nr', label: '近端双打边线右角', p: [DW, 0, -L], group: 'sideline' },
  { id: 'dl_fl', label: '远端双打边线左角', p: [-DW, 0, L], group: 'sideline' },
  { id: 'dl_fr', label: '远端双打边线右角', p: [DW, 0, L], group: 'sideline' },
  { id: 'net_l', label: '网柱左端', p: [-COURT.netPostX, 0, 0], group: 'net' },
  { id: 'net_r', label: '网柱右端', p: [COURT.netPostX, 0, 0], group: 'net' },
  { id: 'net_c', label: '网带中心（顶）', p: [0, COURT.netHeightCenter, 0], group: 'net' },
];

export const landmarkById = (id: string) => COURT_LANDMARKS.find((l) => l.id === id);

/** Line segments of the court for wireframe rendering. y is the painted surface. */
export type Seg = [[number, number, number], [number, number, number]];

export function courtSegments(includeDoubles = true): Seg[] {
  const s: Seg[] = [];
  const y = 0.001;
  const seg = (a: [number, number, number], b: [number, number, number]) =>
    s.push([
      [a[0], y, a[2]],
      [b[0], y, b[2]],
    ]);
  // baselines + singles sidelines
  seg([-SW, 0, -L], [SW, 0, -L]);
  seg([-SW, 0, L], [SW, 0, L]);
  seg([-SW, 0, -L], [-SW, 0, L]);
  seg([SW, 0, -L], [SW, 0, L]);
  // service lines
  seg([-SW, 0, -SZ], [SW, 0, -SZ]);
  seg([-SW, 0, SZ], [SW, 0, SZ]);
  // centre service line
  seg([0, 0, -SZ], [0, 0, SZ]);
  // centre marks on the baselines
  seg([0, 0, -L], [0, 0, -L + 0.3]);
  seg([0, 0, L], [0, 0, L - 0.3]);
  if (includeDoubles) {
    seg([-DW, 0, -L], [-DW, 0, L]);
    seg([DW, 0, -L], [DW, 0, L]);
  }
  return s;
}

export interface CourtStatus {
  /** true if any part of the ball's contact print touches the line (ITF rule) */
  in: boolean;
  /**
   * Signed clearance of the ball's contact print to the nearest line, metres.
   * Positive = the print is fully inside with that much to spare; negative =
   * the print has crossed the outer edge of the line by that much.
   */
  margin: number;
  /** which boundary is closest */
  boundary: 'baseline' | 'sideline' | 'none';
  /** signed distance of the ball CENTRE beyond the line's outer edge (neg = inside) */
  dSide: number;
  dBase: number;
}

/**
 * Judge a ground contact point.
 *
 * ITF: "all measurements are to the outside of the lines" and a ball is good if
 * any part of it touches the line. So the playable region for the ball CENTRE
 * extends one contact-print radius beyond the nominal line.
 */
export function judgeLanding(
  p: [number, number, number],
  opts: { doubles?: boolean; touchRadius?: number } = {},
): CourtStatus {
  const r = opts.touchRadius ?? COURT.contactPrintRadius;
  const halfW = opts.doubles ? COURT.doublesHalfWidth : COURT.singlesHalfWidth;
  const halfL = COURT.halfLength;
  // signed distance of the centre beyond the outer edge of the line
  const dSide = Math.abs(p[0]) - halfW;
  const dBase = Math.abs(p[2]) - halfL;
  // clearance of the print
  const clearSide = r - dSide;
  const clearBase = r - dBase;
  const inCourt = clearSide >= 0 && clearBase >= 0;
  // the closest line is the one with the least clearance
  let margin: number;
  let boundary: CourtStatus['boundary'];
  if (clearSide <= clearBase) {
    margin = clearSide;
    boundary = 'sideline';
  } else {
    margin = clearBase;
    boundary = 'baseline';
  }
  return { in: inCourt, margin, boundary, dSide, dBase };
}

/** Service box of a serve landing point (same touching rule). */
export function judgeServiceBox(
  p: [number, number, number],
  opts: { touchRadius?: number } = {},
): { in: boolean; box: 'deuce' | 'ad' | null; margin: number } {
  const r = opts.touchRadius ?? COURT.contactPrintRadius;
  const clearX = COURT.singlesHalfWidth + r - Math.abs(p[0]);
  const clearZ = COURT.serviceLineZ + r - Math.abs(p[2]);
  const margin = Math.min(clearX, clearZ);
  const inBox = clearX >= 0 && clearZ >= 0;
  const netSide = p[2] >= 0 ? 1 : -1;
  const box = p[0] * netSide >= 0 ? 'deuce' : 'ad';
  return { in: inBox, box, margin };
}

/** Distance from a point to the net plane, for bounce-in-net checks. */
export const netPlaneZ = 0;
