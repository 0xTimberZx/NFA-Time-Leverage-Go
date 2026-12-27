// Helpers for the fade vol/sentiment gauge study (scripts/fade-vol-sentiment.ts).
// Research only: nothing here is used by a watcher or alert.

import { wilsonLower } from "./leadLag.js";

const MONTHS: Record<string, number> = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };

export interface OptionTrade {
  timestamp: number;
  iv: number;
  instrument_name: string;
  index_price: number;
}

/** Deribit option name → expiry (08:00 UTC) and strike. "BTC-29DEC26-49500-P". */
export function parseOption(name: string): { expiry: number; strike: number } | null {
  const m = /^[A-Z]+-(\d{1,2})([A-Z]{3})(\d{2})-([\d.]+)-[CP]$/.exec(name);
  if (!m) return null;
  const mon = MONTHS[m[2]!];
  if (mon === undefined) return null;
  return { expiry: Date.UTC(2000 + Number(m[3]), mon, Number(m[1]), 8), strike: Number(m[4]) };
}

/**
 * A DVOL stand-in from raw option trades: the median implied vol of near-the-money
 * trades (|ln(K/index)| ≤ 5%) with 5–60 days to expiry. DVOL itself is a 30-day
 * constant-maturity index built from the whole smile, so this is a proxy for its
 * level and moves, not the same number. Fewer than 3 qualifying trades → null.
 */
export function ivProxy(trades: readonly OptionTrade[], _cur = "BTC", minN = 3): { iv: number | null; n: number } {
  const ivs: number[] = [];
  for (const t of trades) {
    const o = parseOption(t.instrument_name);
    if (!o || !(t.iv > 0) || !(t.index_price > 0)) continue;
    const tte = (o.expiry - t.timestamp) / 86_400_000;
    if (tte < 5 || tte > 60) continue;
    if (Math.abs(Math.log(o.strike / t.index_price)) > 0.05) continue;
    ivs.push(t.iv);
  }
  return { iv: ivs.length >= minN ? median(ivs) : null, n: ivs.length };
}

export function median(xs: readonly number[]): number {
  return quantile(xs, 0.5);
}

/** Linear-interpolated quantile (q in [0,1]); NaN for an empty list. */
export function quantile(xs: readonly number[], q: number): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
}

/** Annualised realised vol from consecutive closes (5m bars: 105,120 per year). */
export function realizedVol(closes: readonly number[], barsPerYear = 105_120): number {
  if (closes.length < 3) return NaN;
  const r: number[] = [];
  for (let i = 1; i < closes.length; i++) r.push(Math.log(closes[i]! / closes[i - 1]!));
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  const v = r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1);
  return Math.sqrt(v * barsPerYear) * 100;
}

/** Share of `xs` at or below `x` (0..1). */
export function percentileRank(xs: readonly number[], x: number): number {
  if (xs.length === 0) return NaN;
  let k = 0;
  for (const v of xs) if (v <= x) k++;
  return k / xs.length;
}

export interface Cell {
  n: number;
  wins: number;
  win: number;
  floor: number;
}
export function cellOf(won: readonly boolean[]): Cell {
  const n = won.length;
  const wins = won.filter(Boolean).length;
  return { n, wins, win: n ? wins / n : NaN, floor: wilsonLower(wins, n) };
}

/** Mulberry32 — a small seeded RNG so permutation p-values are reproducible. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Largest minus smallest win rate across groups (groups ≥ minN only). */
export function spread(won: readonly boolean[], group: readonly number[], groups: number, minN = 1): number {
  const n = new Array<number>(groups).fill(0);
  const w = new Array<number>(groups).fill(0);
  for (let i = 0; i < won.length; i++) {
    const g = group[i]!;
    if (g < 0) continue;
    n[g]!++;
    if (won[i]) w[g]!++;
  }
  let lo = Infinity;
  let hi = -Infinity;
  for (let g = 0; g < groups; g++) {
    if (n[g]! < minN) continue;
    const r = w[g]! / n[g]!;
    lo = Math.min(lo, r);
    hi = Math.max(hi, r);
  }
  return hi === -Infinity ? 0 : hi - lo;
}

/**
 * Permutation test: does the grouping separate winners from losers more than a
 * random relabelling would? Statistic = win-rate spread across groups; the labels
 * of calls in a group ≥ 0 are shuffled. p = (k+1)/(shuffles+1).
 */
export function permutationP(won: readonly boolean[], group: readonly number[], groups: number, shuffles = 10_000, seed = 1): { stat: number; p: number } {
  const idx: number[] = [];
  for (let i = 0; i < group.length; i++) if (group[i]! >= 0) idx.push(i);
  const g = idx.map((i) => group[i]!);
  const w = idx.map((i) => won[i]!);
  const stat = spread(w, g, groups);
  const r = rng(seed);
  const lab = [...w];
  let k = 0;
  for (let s = 0; s < shuffles; s++) {
    for (let i = lab.length - 1; i > 0; i--) {
      const j = Math.floor(r() * (i + 1));
      const t = lab[i]!;
      lab[i] = lab[j]!;
      lab[j] = t;
    }
    if (spread(lab, g, groups) >= stat - 1e-12) k++;
  }
  return { stat, p: (k + 1) / (shuffles + 1) };
}

function normInv(p: number): number {
  // Acklam's rational approximation.
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const q = p < 0.5 ? p : 1 - p;
  let x: number;
  if (q < 0.02425) {
    const t = Math.sqrt(-2 * Math.log(q));
    x = (((((c[0]! * t + c[1]!) * t + c[2]!) * t + c[3]!) * t + c[4]!) * t + c[5]!) / ((((d[0]! * t + d[1]!) * t + d[2]!) * t + d[3]!) * t + 1);
  } else {
    const t = q - 0.5;
    const u = t * t;
    x = ((((((a[0]! * u + a[1]!) * u + a[2]!) * u + a[3]!) * u + a[4]!) * u + a[5]!) * t) / (((((b[0]! * u + b[1]!) * u + b[2]!) * u + b[3]!) * u + b[4]!) * u + 1);
    return p < 0.5 ? x : -x;
  }
  return p < 0.5 ? -x : x;
}

/** Calls needed for a one-sample test of p1 against p0 (normal approximation). */
export function nOneSample(p0: number, p1: number, alpha = 0.05, power = 0.8, twoSided = true): number {
  const za = normInv(1 - (twoSided ? alpha / 2 : alpha));
  const zb = normInv(power);
  return Math.ceil(((za * Math.sqrt(p0 * (1 - p0)) + zb * Math.sqrt(p1 * (1 - p1))) / (p1 - p0)) ** 2);
}

/** Calls needed in EACH of two groups to tell p1 from p2 (normal approximation). */
export function nTwoSample(p1: number, p2: number, alpha = 0.05, power = 0.8): number {
  const za = normInv(1 - alpha / 2);
  const zb = normInv(power);
  const pb = (p1 + p2) / 2;
  return Math.ceil(((za * Math.sqrt(2 * pb * (1 - pb)) + zb * Math.sqrt(p1 * (1 - p1) + p2 * (1 - p2))) / (p1 - p2)) ** 2);
}

/** Expected units per 1-unit call at a payout multiple (1.85x: +0.85 on a win, −1 on a loss). */
export function evPerCall(win: number, payout = 1.85): number {
  return win * (payout - 1) - (1 - win);
}
