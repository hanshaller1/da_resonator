/**
 * DRIVE and CEILING of the feedback loops: solves return = shape(drive · loop gain · tap) without a delay.
 *
 * Shape: φ(z) = A · (T(z + bias) − T(bias)) / (1 − T(bias)²), T = tanh, A = ceiling, z = loop signal / ceiling.
 * Its slope at zero is A for every bias, so EVEN (bias > 0, even harmonics) does not move the edge of
 * self-oscillation. The bands answer linearly to what is fed back, y = p + d · return, so every loop is one
 * scalar equation; the per-band loops together with Feedback All are an arrow-shaped system (each band knows
 * only its own return and the common one).
 *
 * Above an instantaneous loop gain of 1 the equations have more than one solution. All solvers start from the
 * return of the previous sample and keep a bracket, so they stay on their branch until it ends, and every
 * result is bounded by the ceiling whatever the loop gain.
 */
const TOL = 1e-6; // of the ceiling (−120 dB): largest error of a solved return
const NEWTON_STEPS = 6;
const BISECT_STEPS = 20;
const NESTED_STEPS = 10;

/** tanh as a continued fraction: error < 1e-6 up to |x| = 3, 1e-4 at the clamp */
export function fastTanh7(x: number): number {
  if (x > 4.97) return 1;
  if (x < -4.97) return -1;
  const q = x * x;
  return (x * (135135 + q * (17325 + q * (378 + q)))) / (135135 + q * (62370 + q * (3150 + q * 28)));
}

export class DriveLoop {
  /** per band: y = p + d · return; wl = scaled local loop weight, wa = level in the FB ALL sum */
  readonly p: Float64Array;
  readonly d: Float64Array;
  readonly wl: Float64Array;
  readonly wa: Float64Array;
  /** solved returns per band (this channel), and the previous sample's per channel × band */
  readonly v: Float64Array;
  private readonly last: Float64Array;
  private readonly lastCommon = new Float64Array(2);
  private readonly lastAll = new Float64Array(2);
  private readonly warm: Float64Array;
  private readonly best: Float64Array;
  private readonly trial: Float64Array;
  private readonly res: Float64Array;
  private readonly diag: Float64Array;
  private readonly toAll: Float64Array;
  private readonly delta: Float64Array;
  private bias = 0;
  private tb = 0;
  private norm = 1;
  private resAll = 0;
  private R = 0;
  private diagAll = 1;

  constructor(private readonly nb: number) {
    const a = () => new Float64Array(nb);
    this.p = a();
    this.d = a();
    this.wl = a();
    this.wa = a();
    this.v = a();
    this.last = new Float64Array(nb * 2);
    this.warm = a();
    this.best = a();
    this.trial = a();
    this.res = a();
    this.diag = a();
    this.toAll = a();
    this.delta = a();
  }

  setBias(bias: number): void {
    if (bias === this.bias) return;
    this.bias = bias;
    this.tb = fastTanh7(bias);
    this.norm = 1 / (1 - this.tb * this.tb);
  }

  reset(): void {
    this.last.fill(0);
    this.lastCommon.fill(0);
    this.lastAll.fill(0);
  }

  /** v = A · shape(p + q · v), started at `from` */
  private root(p: number, q: number, A: number, from: number): number {
    const an = A * this.norm, b = this.bias, tb = this.tb, tol = TOL * A;
    let hi = an * (1 - tb), lo = -an * (1 + tb);
    let v = from > hi ? hi : from < lo ? lo : from;
    for (let n = 0; n < NEWTON_STEPS; n++) {
      const t = fastTanh7(p + q * v + b);
      const e = v - an * (t - tb);
      if (e < tol && e > -tol) return v;
      if (e > 0) hi = v;
      else if (e < 0) lo = v;
      else return 0;
      const next = v - e / (1 - an * q * (1 - t * t));
      v = next > lo && next < hi ? next : 0.5 * (lo + hi);
    }
    for (let n = 0; n < BISECT_STEPS; n++) {
      const e = v - an * (fastTanh7(p + q * v + b) - tb);
      if (e < tol && e > -tol) return v;
      if (e > 0) hi = v;
      else lo = v;
      v = 0.5 * (lo + hi);
      if (hi - lo < tol) break;
    }
    return v;
  }

  /** every band into itself, nothing shared: fills v */
  solveBands(ch: number, A: number): void {
    const { p, d, wl, v, last, nb } = this;
    for (let b = 0; b < nb; b++) {
      const w = wl[b];
      last[ch * nb + b] = v[b] = w === 0 ? 0 : this.root(w * p[b], w * d[b], A, last[ch * nb + b]);
    }
  }

  /** one shared return r = A · shape(pz + qz · r) (COMMON alone) */
  solveCommon(ch: number, pz: number, qz: number, A: number): number {
    return (this.lastCommon[ch] = this.root(pz, qz, A, this.lastCommon[ch]));
  }

  /** Feedback All alone, over bands that answer linearly to it */
  solveAll(ch: number, pz: number, qz: number, A: number): number {
    return (this.lastAll[ch] = this.root(pz, qz, A, this.lastAll[ch]));
  }

  /** COMMON and FB ALL into the same input: r = A1 · shape(p1 + q1 · r) + A2 · shape(p2 + q2 · r); returns r */
  solveCommonAll(ch: number, p1: number, q1: number, A1: number, p2: number, q2: number, A2: number): number {
    const n = this.norm, b = this.bias, tb = this.tb;
    const an1 = A1 * n, an2 = A2 * n, tol = TOL * (A1 < A2 ? A1 : A2);
    let hi = (an1 + an2) * (1 - tb), lo = -(an1 + an2) * (1 + tb);
    let r = this.lastCommon[ch] + this.lastAll[ch];
    if (r > hi) r = hi;
    else if (r < lo) r = lo;
    let t1 = 0, t2 = 0;
    for (let k = 0; k < NEWTON_STEPS + BISECT_STEPS; k++) {
      t1 = fastTanh7(p1 + q1 * r + b);
      t2 = fastTanh7(p2 + q2 * r + b);
      const e = r - an1 * (t1 - tb) - an2 * (t2 - tb);
      if ((e < tol && e > -tol) || hi - lo < tol) break;
      if (e > 0) hi = r;
      else if (e < 0) lo = r;
      else {
        this.lastCommon[ch] = this.lastAll[ch] = 0;
        return 0;
      }
      const next = k < NEWTON_STEPS ? r - e / (1 - an1 * q1 * (1 - t1 * t1) - an2 * q2 * (1 - t2 * t2)) : NaN;
      r = next > lo && next < hi ? next : 0.5 * (lo + hi);
    }
    this.lastCommon[ch] = an1 * (t1 - tb);
    this.lastAll[ch] = an2 * (t2 - tb);
    return r;
  }

  /** residuals and Jacobian of the per-band loops plus FB ALL; returns the largest residual */
  private evalArrow(v: Float64Array, R: number, A: number, pz: number, qz: number, A2: number): number {
    const { p, d, wl, wa, res, diag, toAll, nb } = this;
    const an = A * this.norm, an2 = A2 * this.norm, b0 = this.bias, tb = this.tb;
    let sum = 0, max = 0, sumD = 0;
    for (let b = 0; b < nb; b++) {
      const w = wl[b];
      const y = p[b] + d[b] * (v[b] + R);
      sum += wa[b] * y;
      sumD += wa[b] * d[b];
      if (w === 0) continue;
      const t = fastTanh7(w * y + b0);
      const e = (res[b] = v[b] - an * (t - tb));
      const m = e < 0 ? -e : e;
      if (m > max) max = m;
      diag[b] = 1 - an * w * d[b] * (1 - t * t);
    }
    const tA = fastTanh7(pz + qz * sum + b0);
    const slope = an2 * qz * (1 - tA * tA);
    for (let b = 0; b < nb; b++) toAll[b] = -slope * wa[b] * d[b];
    this.diagAll = 1 - slope * sumD;
    const eA = (this.resAll = R - an2 * (tA - tb));
    const mA = eA < 0 ? -eA : eA;
    return mA > max ? mA : max === max ? max : Infinity;
  }

  /** Newton on the per-band loops plus FB ALL from v and R, with step halving; returns the largest residual left */
  private newtonArrow(R: number, A: number, pz: number, qz: number, A2: number, tol: number): number {
    const { wl, v, trial, res, diag, toAll, delta, nb } = this;
    const an = A * this.norm, an2 = A2 * this.norm, tb = this.tb;
    const vHi = an * (1 - tb), vLo = -an * (1 + tb), rHi = an2 * (1 - tb), rLo = -an2 * (1 + tb);
    let err = this.evalArrow(v, R, A, pz, qz, A2);
    this.R = R;
    for (let n = 0; n < NEWTON_STEPS && err >= tol; n++) {
      // eliminate the bands (each knows only its own return and R), solve for R, put it back
      let schur = this.diagAll, num = -this.resAll;
      for (let b = 0; b < nb; b++) {
        if (wl[b] === 0) continue;
        const m = toAll[b] / diag[b];
        schur -= m * (diag[b] - 1);
        num += m * res[b];
      }
      const dR = num / schur;
      if (!(dR < 1e9 && dR > -1e9)) return err;
      for (let b = 0; b < nb; b++) delta[b] = wl[b] === 0 ? 0 : (-res[b] - (diag[b] - 1) * dR) / diag[b];
      let ok = false;
      for (let l = 1; l > 0.2; l *= 0.5) {
        for (let b = 0; b < nb; b++) {
          const c = v[b] + l * delta[b];
          trial[b] = wl[b] === 0 ? 0 : c > vHi ? vHi : c > vLo ? c : vLo;
        }
        const c = this.R + l * dR;
        const Rc = c > rHi ? rHi : c > rLo ? c : rLo;
        const e = this.evalArrow(trial, Rc, A, pz, qz, A2);
        if (e < err) {
          v.set(trial);
          this.R = Rc;
          err = e;
          ok = true;
          break;
        }
      }
      if (!ok) return err;
    }
    return err;
  }

  /**
   * per-band loops and Feedback All together: fills v, returns the FB ALL return.
   * Newton on the whole system from the previous sample. Where the branch of a band has ended (loop gain above 1,
   * the band flips over) Newton stalls: then the bands are solved one by one at the previous FB ALL return, which
   * takes them over the edge, and Newton starts again from there. Only if FB ALL itself flips is it bracketed,
   * with the bands solved for each trial.
   */
  solveBandsAll(ch: number, A: number, pz: number, qz: number, A2: number): number {
    const { p, d, wl, v, last, warm, best, trial, diag, toAll, nb } = this;
    const an = A * this.norm, an2 = A2 * this.norm, tb = this.tb;
    const vHi = an * (1 - tb), vLo = -an * (1 + tb), rHi = an2 * (1 - tb), rLo = -an2 * (1 + tb);
    const tol = TOL * (A < A2 ? A : A2);
    const o = ch * nb;
    for (let b = 0; b < nb; b++) {
      const l = last[o + b];
      warm[b] = v[b] = wl[b] === 0 ? 0 : l > vHi ? vHi : l < vLo ? vLo : l;
    }
    const l0 = this.lastAll[ch];
    const R0 = l0 > rHi ? rHi : l0 < rLo ? rLo : l0;
    let err = this.newtonArrow(R0, A, pz, qz, A2, tol);
    if (!(err < tol)) {
      for (let b = 0; b < nb; b++) if (wl[b] !== 0) v[b] = this.root(wl[b] * (p[b] + d[b] * R0), wl[b] * d[b], A, warm[b]);
      err = this.newtonArrow(R0, A, pz, qz, A2, tol);
    }
    if (!(err < tol)) {
      best.set(v);
      let bestR = this.R, hi = rHi, lo = rLo, R = R0;
      for (let n = 0; n < NESTED_STEPS && hi - lo > tol; n++) {
        for (let b = 0; b < nb; b++) trial[b] = wl[b] === 0 ? 0 : this.root(wl[b] * (p[b] + d[b] * R), wl[b] * d[b], A, warm[b]);
        const e = this.evalArrow(trial, R, A, pz, qz, A2);
        if (e < err) {
          err = e;
          bestR = R;
          best.set(trial);
        }
        const eA = this.resAll;
        if (e < tol || !(eA === eA)) break;
        if (eA > 0) hi = R;
        else lo = R;
        let schur = this.diagAll;
        for (let b = 0; b < nb; b++) if (wl[b] !== 0) schur -= (toAll[b] * (diag[b] - 1)) / diag[b];
        const next = R - eA / schur;
        R = next > lo && next < hi ? next : 0.5 * (lo + hi);
      }
      v.set(best);
      this.R = bestR;
      if (!(err < Infinity)) {
        v.fill(0);
        this.R = 0;
      }
    }
    for (let b = 0; b < nb; b++) last[o + b] = v[b];
    this.lastAll[ch] = this.R;
    return this.R;
  }
}
