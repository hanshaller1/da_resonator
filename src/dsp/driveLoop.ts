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
 * return of the previous sample, with plain Newton steps while the loop stays calm on its branch and with a
 * bracket where the branch ends, and every result is bounded by the ceiling whatever the loop gain.
 */
const TOL = 1e-6; // of the ceiling (−120 dB): error of a solved return (up to 5e-6 close to the clamp of fastTanh7)
const NEWTON_STEPS = 6;
const BISECT_STEPS = 20;
const NESTED_STEPS = 10;
// A band past the end of its branch (slope above 1), so close to it that 1 / (1 − slope) exceeds STEEP, or a Newton
// step longer than FAR · ceiling away, is solved with a bracket; every other start is safe for plain Newton.
const STEEP = 6;
const FAR = 0.35;

/** tanh as a continued fraction: error < 1e-6 up to |x| = 3, 1e-4 at the clamp */
export function fastTanh7(x: number): number {
  if (x > 4.97) return 1;
  if (x < -4.97) return -1;
  const q = x * x;
  return (x * (135135 + q * (17325 + q * (378 + q)))) / (135135 + q * (62370 + q * (3150 + q * 28)));
}

/** bound on what a Newton step leaves over: tanh(u + x) − tanh(u) − x · tanh'(u), t = tanh(u), ds = 1 − t² */
function remainder(x: number, t: number, ds: number): number {
  return x * x * ((t < 0 ? -t : t) * ds + (x < 0 ? -x : x) * (1 / 3));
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
  private readonly inv: Float64Array;
  private readonly th: Float64Array;
  private readonly ql: Float64Array;
  private readonly gd: Float64Array;
  private readonly delta: Float64Array;
  private bias = 0;
  private tb = 0;
  private norm = 1;
  private resAll = 0;
  private R = 0;
  private thAll = 0;
  private sumE = 0;
  private sumI = 0;
  private sumP = 0;
  private sumD = 0;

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
    this.inv = a();
    this.th = a();
    this.ql = a();
    this.gd = a();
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
    const an = A * this.norm, b = this.bias, tb = this.tb, tol = TOL * A, far = FAR * A;
    const hi = an * (1 - tb), lo = -an * (1 + tb);
    let v = from > hi ? hi : from < lo ? lo : from;
    const start = v;
    for (let n = 0; n < NEWTON_STEPS; n++) {
      const t = fastTanh7(p + q * v + b);
      const e = v - an * (t - tb);
      const ds = 1 - t * t, iv = 1 / (1 - an * q * ds), x = e * iv;
      if (!(iv > 0 && iv < STEEP && x < far && x > -far)) break;
      v -= x;
      if (an * remainder(q * x, t, ds) < tol) return v;
    }
    return this.bracketed(p, q, A, start);
  }

  /** the same with a bracket: takes a loop whose branch has ended to the next one */
  private bracketed(p: number, q: number, A: number, from: number): number {
    const an = A * this.norm, b = this.bias, tb = this.tb, tol = TOL * A;
    let hi = an * (1 - tb), lo = -an * (1 + tb);
    let v = from;
    for (let n = 0; n < NEWTON_STEPS + BISECT_STEPS; n++) {
      const t = fastTanh7(p + q * v + b);
      const e = v - an * (t - tb);
      if (e < tol && e > -tol) return v;
      if (e > 0) hi = v;
      else if (e < 0) lo = v;
      else return 0;
      const ds = 1 - t * t, x = e / (1 - an * q * ds), next = v - x;
      if (n < NEWTON_STEPS && next > lo && next < hi) {
        v = next;
        if (an * remainder(q * x, t, ds) < tol) return v;
      } else {
        if (hi - lo < tol) return v;
        v = 0.5 * (lo + hi);
      }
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

  /** residuals and slopes of the per-band loops plus FB ALL at (v, R), with the sums of a step; the largest residual */
  private evalArrow(v: Float64Array, R: number, A: number, pz: number, qz: number, A2: number): number {
    const { p, wl, ql, gd, res, inv, th, nb } = this;
    const an = A * this.norm, b0 = this.bias, tb = this.tb;
    let sum = 0, sumE = 0, sumI = 0, max = 0;
    for (let b = 0; b < nb; b++) {
      const w = wl[b];
      if (w === 0) continue;
      const vb = v[b], q = ql[b], g = gd[b];
      const t = fastTanh7(w * p[b] + q * (vb + R) + b0);
      const e = vb - an * (t - tb);
      const iv = 1 / (1 - an * q * (1 - t * t));
      th[b] = t;
      res[b] = e;
      inv[b] = iv;
      sum += g * vb;
      sumE += g * iv * e;
      sumI += g * (iv - 1);
      max = Math.max(max, Math.abs(e));
    }
    this.sumE = sumE;
    this.sumI = sumI;
    return this.evalAll(sum, R, max, pz, qz, A2);
  }

  /** the FB ALL row of the system, sum = Σ wa · d · v */
  private evalAll(sum: number, R: number, max: number, pz: number, qz: number, A2: number): number {
    const an2 = A2 * this.norm;
    const t = (this.thAll = fastTanh7(pz + qz * (this.sumP + this.sumD * R + sum) + this.bias));
    const e = (this.resAll = R - an2 * (t - this.tb));
    max = Math.max(max, Math.abs(e));
    return max === max ? max : Infinity;
  }

  /**
   * Newton on the per-band loops plus FB ALL, from (v, this.R) with the residual `err` of evalArrow, with step
   * halving; returns the largest residual left. A step whose remainder is below the tolerance needs no check.
   */
  private newtonArrow(A: number, pz: number, qz: number, A2: number, tol: number, err: number): number {
    const { wl, ql, v, gd, trial, res, inv, th, delta, nb } = this;
    const an = A * this.norm, an2 = A2 * this.norm, tb = this.tb, sumD = this.sumD;
    const vHi = an * (1 - tb), vLo = -an * (1 + tb), rHi = an2 * (1 - tb), rLo = -an2 * (1 + tb);
    for (let n = 0; n < NEWTON_STEPS && err >= tol; n++) {
      // the bands eliminated (each knows only its own return and R), solved for R
      const dsA = 1 - this.thAll * this.thAll, sA = an2 * qz * dsA;
      const dR = -(this.resAll + sA * this.sumE) / (1 - sA * (sumD + this.sumI));
      if (!(dR < 1e9 && dR > -1e9)) return err;
      let left = 0, sum = sumD * dR;
      for (let b = 0; b < nb; b++) {
        if (wl[b] === 0) continue;
        const s = inv[b] * (dR - res[b]), x = s - dR, t = th[b];
        delta[b] = x;
        sum += gd[b] * x;
        left = Math.max(left, remainder(ql[b] * s, t, 1 - t * t));
        trial[b] = Math.max(vLo, Math.min(vHi, v[b] + x));
      }
      const R0 = this.R;
      let R = Math.max(rLo, Math.min(rHi, R0 + dR)), e = 0;
      if (!(an * left < tol && an2 * remainder(qz * sum, this.thAll, dsA) < tol)) {
        e = this.evalArrow(trial, R, A, pz, qz, A2);
        for (let l = 0.5; !(e < err); l *= 0.5) {
          if (l < 0.2) return err;
          for (let b = 0; b < nb; b++) if (wl[b] !== 0) trial[b] = Math.max(vLo, Math.min(vHi, v[b] + l * delta[b]));
          R = Math.max(rLo, Math.min(rHi, R0 + l * dR));
          e = this.evalArrow(trial, R, A, pz, qz, A2);
        }
      }
      v.set(trial);
      this.R = R;
      err = e;
    }
    return err;
  }

  /**
   * per-band loops and Feedback All together: fills v, returns the FB ALL return.
   * Newton on the whole system from the previous sample. A band whose branch ends (loop gain above 1, the band flips
   * over) is first taken over the edge alone, at the previous FB ALL return. If Newton stalls all the same, every
   * band is solved alone, and Newton starts again from there; if FB ALL itself flips, from its other ceiling. Only
   * what is left then is bracketed, with the bands solved for each trial.
   */
  solveBandsAll(ch: number, A: number, pz: number, qz: number, A2: number): number {
    const { p, d, wl, ql, wa, gd, v, last, warm, best, trial, res, inv, th, nb } = this;
    const an = A * this.norm, an2 = A2 * this.norm, b0 = this.bias, tb = this.tb;
    const vHi = an * (1 - tb), vLo = -an * (1 + tb), rHi = an2 * (1 - tb), rLo = -an2 * (1 + tb);
    const tol = TOL * (A < A2 ? A : A2), far = FAR * A;
    const o = ch * nb;
    const R0 = (this.R = Math.max(rLo, Math.min(rHi, this.lastAll[ch])));
    let sumP = 0, sumD = 0, sum = 0, sumE = 0, sumI = 0, max = 0;
    for (let b = 0; b < nb; b++) {
      const w = wl[b], db = d[b], pb = p[b], g = wa[b] * db;
      sumP += wa[b] * pb;
      sumD += g;
      if (w === 0) {
        v[b] = trial[b] = warm[b] = 0;
        continue;
      }
      const q = (ql[b] = w * db), c = w * pb + q * R0;
      gd[b] = g;
      let vb = (warm[b] = Math.max(vLo, Math.min(vHi, last[o + b])));
      let hi = vHi, lo = vLo, t = 0, e = 0, iv = 1;
      for (let n = 0; n < BISECT_STEPS; n++) {
        t = fastTanh7(c + q * vb + b0);
        e = vb - an * (t - tb);
        iv = 1 / (1 - an * q * (1 - t * t));
        const x = e * iv;
        if (iv > 0 && iv < STEEP && x < far && x > -far) break;
        // over the edge, only until plain Newton can take over
        if (e > 0) hi = vb;
        else lo = vb;
        const next = vb - x;
        vb = next > lo && next < hi ? next : 0.5 * (lo + hi);
      }
      v[b] = vb;
      th[b] = t;
      res[b] = e;
      inv[b] = iv;
      sum += g * vb;
      sumE += g * iv * e;
      sumI += g * (iv - 1);
      max = Math.max(max, Math.abs(e));
    }
    this.sumP = sumP;
    this.sumD = sumD;
    this.sumE = sumE;
    this.sumI = sumI;
    let err = this.newtonArrow(A, pz, qz, A2, tol, this.evalAll(sum, R0, max, pz, qz, A2));
    for (let n = 0, R = R0; n < 2 && !(err < tol); n++) {
      // every band alone at the previous FB ALL return, then at the ceiling it flips to
      for (let b = 0; b < nb; b++) if (wl[b] !== 0) v[b] = this.bracketed(wl[b] * p[b] + ql[b] * R, ql[b], A, warm[b]);
      this.R = R;
      err = this.evalArrow(v, R, A, pz, qz, A2);
      R = this.resAll > 0 ? rLo : rHi;
      err = this.newtonArrow(A, pz, qz, A2, tol, err);
    }
    if (!(err < tol)) {
      best.set(v);
      let bestR = this.R, hi = rHi, lo = rLo, R = R0;
      for (let n = 0; n < NESTED_STEPS && hi - lo > tol; n++) {
        for (let b = 0; b < nb; b++) if (wl[b] !== 0) trial[b] = this.bracketed(wl[b] * p[b] + ql[b] * R, ql[b], A, warm[b]);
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
        const next = R - eA / (1 - an2 * qz * (1 - this.thAll * this.thAll) * (sumD + this.sumI));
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
