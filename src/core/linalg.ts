/**
 * Dense linear algebra helpers tuned for the small problems in this app
 * (2x2, 4x4, and n x 6). Everything is row-major.
 */

/** Solve A x = b for small symmetric positive-definite A via Cholesky. */
export function solveSPD(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const L: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let s = A[i][j];
      for (let k = 0; k < j; k++) s -= L[i][k] * L[j][k];
      if (i === j) {
        if (s <= 0) return null;
        L[i][i] = Math.sqrt(s);
      } else {
        L[i][j] = s / L[j][j];
      }
    }
  }
  // forward
  const y = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    let s = b[i];
    for (let k = 0; k < i; k++) s -= L[i][k] * y[k];
    y[i] = s / L[i][i];
  }
  // back
  const x = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let s = y[i];
    for (let k = i + 1; k < n; k++) s -= L[k][i] * x[k];
    x[i] = s / L[i][i];
  }
  return x;
}

/** Invert a small matrix (n<=8) by Gauss-Jordan with partial pivoting. */export function invMat(A: number[][]): number[][] | null {
  const n = A.length;
  const M = A.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    if (Math.abs(M[piv][c]) < 1e-15) return null;
    [M[c], M[piv]] = [M[piv], M[c]];
    const d = M[c][c];
    for (let j = 0; j < 2 * n; j++) M[c][j] /= d;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c];
      if (f === 0) continue;
      for (let j = 0; j < 2 * n; j++) M[r][j] -= f * M[c][j];
    }
  }
  return M.map((row) => row.slice(n));
}

/** Least squares via normal equations: solve (J^T W J) x = J^T W r. */
export function weightedNormalEquations(
  J: number[][], // rows x params
  r: number[], // rows
  w: number[], // rows
  lambda = 0,
): { x: number[]; covariance: number[][] } | null {
  const rows = J.length;
  if (rows === 0) return null;
  const n = J[0].length;
  const A: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
  const b = new Array(n).fill(0);
  for (let k = 0; k < rows; k++) {
    const wk = w[k];
    if (wk === 0) continue;
    const Jk = J[k];
    for (let i = 0; i < n; i++) {
      const jwi = Jk[i] * wk;
      b[i] += jwi * r[k];
      for (let j = 0; j < n; j++) A[i][j] += jwi * Jk[j];
    }
  }
  if (lambda > 0) for (let i = 0; i < n; i++) A[i][i] *= 1 + lambda;
  const x = solveSPD(A, b);
  if (!x) return null;
  const cov = invMat(A);
  if (!cov) return null;
  return { x, covariance: cov };
}

/** Weighted mean + variance of samples. */
export function weightedStats(vals: number[], w: number[]): { mean: number; variance: number; n: number } {
  let sw = 0,
    swx = 0,
    n = 0;
  for (let i = 0; i < vals.length; i++) {
    if (w[i] <= 0) continue;
    sw += w[i];
    swx += w[i] * vals[i];
    n++;
  }
  if (sw === 0) return { mean: 0, variance: 0, n: 0 };
  const mean = swx / sw;
  let swd = 0;
  for (let i = 0; i < vals.length; i++) {
    if (w[i] <= 0) continue;
    const d = vals[i] - mean;
    swd += w[i] * d * d;
  }
  return { mean, variance: swd / sw, n };
}

export function median(a: number[]): number {
  if (a.length === 0) return NaN;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function quantile(a: number[], q: number): number {
  if (a.length === 0) return NaN;
  const s = [...a].sort((x, y) => x - y);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos),
    hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

/**
 * Cyclic Jacobi eigendecomposition of a symmetric matrix.
 * Returns eigenvectors as columns of `vectors` and eigenvalues ascending.
 */
export function symEigen(Ain: number[][]): { values: number[]; vectors: number[][] } {
  const n = Ain.length;
  const A = Ain.map((r) => [...r]);
  const V: number[][] = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 1 : 0)));
  for (let sweep = 0; sweep < 100; sweep++) {
    let off = 0;
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) off += A[i][j] * A[i][j];
    if (off < 1e-26) break;
    for (let p = 0; p < n; p++) {
      for (let q = p + 1; q < n; q++) {
        const apq = A[p][q];
        if (Math.abs(apq) < 1e-300) continue;
        const theta = (A[q][q] - A[p][p]) / (2 * apq);
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1);
        const s = t * c;
        for (let k = 0; k < n; k++) {
          const akp = A[k][p],
            akq = A[k][q];
          A[k][p] = c * akp - s * akq;
          A[k][q] = s * akp + c * akq;
        }
        for (let k = 0; k < n; k++) {
          const apk = A[p][k],
            aqk = A[q][k];
          A[p][k] = c * apk - s * aqk;
          A[q][k] = s * apk + c * aqk;
        }
        for (let k = 0; k < n; k++) {
          const vkp = V[k][p],
            vkq = V[k][q];
          V[k][p] = c * vkp - s * vkq;
          V[k][q] = s * vkp + c * vkq;
        }
      }
    }
  }
  const idx = Array.from({ length: n }, (_, i) => i).sort((a, b) => A[a][a] - A[b][b]);
  return {
    values: idx.map((i) => A[i][i]),
    vectors: Array.from({ length: n }, (_, r) => idx.map((i) => V[r][i])),
  };
}
