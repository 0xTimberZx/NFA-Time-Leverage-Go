// 8-hour directional edge study: pure helpers. Research only — nothing here is
// wired into alerts, watchers or live behaviour. scripts/edge-8h.ts loads the
// data and writes reports/edge-8h-*.txt.
//
// A bet is UP (+1) or DOWN (−1) at a bar close, settled on the bar close
// exactly `hold` later; a flat settle loses. One position at a time per cell:
// a signal inside the cooldown of the last taken entry is skipped.

import type { Candle } from "../feed/binance.js";
import { volumeNodes } from "./clusters.js";
import { wilsonLower } from "./leadLag.js";

export const HOUR = 3_600_000;
export const HOLD_MS = 8 * HOUR;

export type Side = 1 | -1;
export interface Signal {
  t: number; // entry time = the bar boundary (close time + 1 ms)
  side: Side;
}
export interface Scored {
  t: number;
  side: Side;
  entry: number;
  exit: number;
  won: boolean;
  /** Signed move in the bet's direction, (exit/entry − 1) · side. */
  move: number;
}

/** Bar boundary (open of the next bar) → close of the bar ending there. */
export function closeMap(bars: readonly Candle[]): Map<number, number> {
  const m = new Map<number, number>();
  for (const b of bars) m.set(b.closeTime + 1, b.close);
  return m;
}

/** Score signals with one-position-at-a-time and an `cooldown` gap between entries. */
export function scoreSignals(signals: readonly Signal[], closes: ReadonlyMap<number, number>, hold = HOLD_MS, cooldown = HOLD_MS): Scored[] {
  const sorted = [...signals].sort((a, b) => a.t - b.t);
  const out: Scored[] = [];
  let next = -Infinity;
  for (const s of sorted) {
    if (s.t < next) continue;
    const entry = closes.get(s.t);
    const exit = closes.get(s.t + hold);
    if (entry === undefined || exit === undefined) continue;
    const move = (exit / entry - 1) * s.side;
    out.push({ t: s.t, side: s.side, entry, exit, won: move > 0, move });
    next = s.t + cooldown;
  }
  return out;
}

export interface Stats {
  n: number;
  wins: number;
  win: number;
  floor: number;
  avg: number;
  median: number;
}
export function median(xs: readonly number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}
export function stats(xs: readonly Scored[]): Stats {
  const n = xs.length;
  const wins = xs.filter((x) => x.won).length;
  const moves = xs.map((x) => x.move);
  return { n, wins, win: n ? wins / n : 0, floor: wilsonLower(wins, n), avg: n ? moves.reduce((a, b) => a + b, 0) / n : 0, median: median(moves) };
}

/** k equal calendar slices of [from, to). */
export function slices(xs: readonly Scored[], from: number, to: number, k: number): Stats[] {
  const span = (to - from) / k;
  return Array.from({ length: k }, (_, j) => {
    const lo = from + j * span;
    const hi = j === k - 1 ? to : from + (j + 1) * span;
    return stats(xs.filter((x) => x.t >= lo && x.t < hi));
  });
}

export interface Candidate {
  label: string;
  scored: Scored[];
}
/**
 * Pick the candidate with the best Wilson floor on the FIRST half [from, mid)
 * among those with at least `minN` first-half events (all candidates if none
 * qualifies); ties broken by more events. Only first-half events are looked at.
 */
export function pickOnFirstHalf(cands: readonly Candidate[], from: number, mid: number, minN = 15): Candidate | null {
  if (cands.length === 0) return null;
  const scoredIs = cands.map((c) => ({ c, s: stats(c.scored.filter((x) => x.t >= from && x.t < mid)) }));
  const pool = scoredIs.some((x) => x.s.n >= minN) ? scoredIs.filter((x) => x.s.n >= minN) : scoredIs;
  pool.sort((a, b) => b.s.floor - a.s.floor || b.s.n - a.s.n);
  return pool[0]!.c;
}

export interface Verdict {
  is: Stats;
  oos: Stats;
  full: Stats;
  halves: Stats[];
  thirds: Stats[];
  /** PASS per breakeven: OOS floor above it and every half/third headline above it. */
  pass: boolean[];
}
export function verdict(xs: readonly Scored[], from: number, to: number, breakevens: readonly number[]): Verdict {
  const mid = from + (to - from) / 2;
  const inWin = xs.filter((x) => x.t >= from && x.t < to);
  const halves = slices(inWin, from, to, 2);
  const thirds = slices(inWin, from, to, 3);
  const oos = halves[1]!;
  const pass = breakevens.map((be) => oos.n > 0 && oos.floor > be && [...halves, ...thirds].every((s) => s.n > 0 && s.win > be));
  return { is: stats(inWin.filter((x) => x.t < mid)), oos, full: stats(inWin), halves, thirds, pass };
}

// ---------------------------------------------------------------------------
// Family 1: shorts-closing rally (price up, open interest down)

/** Value of a timestamped series at `t`: the latest point with time ≤ t, if within `maxAge`. */
export function seriesAt(points: readonly { t: number; v: number }[], maxAge: number): (t: number) => number | undefined {
  const ts = points.map((p) => p.t);
  return (t: number) => {
    let lo = 0;
    let hi = ts.length - 1;
    let k = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (ts[m]! <= t) {
        k = m;
        lo = m + 1;
      } else hi = m - 1;
    }
    if (k < 0 || t - ts[k]! > maxAge) return undefined;
    return points[k]!.v;
  };
}

/**
 * Times T (bar boundaries in `times`) where price rose ≥ x over the last n hours
 * while open interest fell ≥ y over the same n hours.
 */
export function rallyOiDownTimes(times: readonly number[], closes: ReadonlyMap<number, number>, oiAt: (t: number) => number | undefined, nHours: number, x: number, y: number): number[] {
  const out: number[] = [];
  const back = nHours * HOUR;
  for (const t of times) {
    const p1 = closes.get(t);
    const p0 = closes.get(t - back);
    const o1 = oiAt(t);
    const o0 = oiAt(t - back);
    if (p1 === undefined || p0 === undefined || o1 === undefined || o0 === undefined || !(o0 > 0)) continue;
    if (p1 / p0 - 1 >= x && o1 / o0 - 1 <= -y) out.push(t);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Family 2: volume clusters (clusters.ts volumeNodes on 3 days of 15m bars)

export interface ClusterSignals {
  /** Price first comes within `near` of a node from above (bar i's low enters the band; bar i−1 was wholly above it). */
  fromAbove: number[];
  /** Same from below. */
  fromBelow: number[];
  /** Magnet: nearest node 1–3% away at the bar close → bet toward it. */
  magnet: Signal[];
}
export function clusterSignals(bars: readonly Candle[], lookback = 288, near = 0.003, magnetLo = 0.01, magnetHi = 0.03): ClusterSignals {
  const out: ClusterSignals = { fromAbove: [], fromBelow: [], magnet: [] };
  for (let i = lookback; i < bars.length; i++) {
    const b = bars[i]!;
    const prev = bars[i - 1]!;
    const t = b.closeTime + 1;
    // Touches: nodes from the 3 days BEFORE the touching bar.
    const nodes = volumeNodes(bars.slice(i - lookback, i));
    let above = false;
    let below = false;
    for (const n of nodes) {
      const top = n * (1 + near);
      const bot = n * (1 - near);
      if (prev.low > top && b.low <= top) above = true;
      if (prev.high < bot && b.high >= bot) below = true;
    }
    if (above) out.fromAbove.push(t);
    if (below) out.fromBelow.push(t);
    // Magnet: at the bar close, nodes from the 3 days ending with this bar.
    const now = volumeNodes(bars.slice(i - lookback + 1, i + 1));
    if (now.length > 0 && b.close > 0) {
      const nearest = now.reduce((a, n) => (Math.abs(n - b.close) < Math.abs(a - b.close) ? n : a));
      const d = (nearest - b.close) / b.close;
      if (Math.abs(d) >= magnetLo && Math.abs(d) <= magnetHi) out.magnet.push({ t, side: d > 0 ? 1 : -1 });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Family 3: session moves (UTC)

export interface SessionMove {
  t: number; // decision time (session end)
  move: number; // close(session end) / open(session start) − 1
}
/** Session [startHour, endHour) UTC on 1h bars; one entry per day with every hour present. */
export function sessionMoves(bars1h: readonly Candle[], startHour: number, endHour: number): SessionMove[] {
  const byOpen = new Map<number, Candle>();
  for (const b of bars1h) byOpen.set(b.openTime, b);
  const days = new Set(bars1h.map((b) => Math.floor(b.openTime / (24 * HOUR)) * 24 * HOUR));
  const out: SessionMove[] = [];
  for (const d of [...days].sort((a, b) => a - b)) {
    const first = byOpen.get(d + startHour * HOUR);
    const last = byOpen.get(d + (endHour - 1) * HOUR);
    let complete = true;
    for (let h = startHour; h < endHour; h++) if (!byOpen.has(d + h * HOUR)) complete = false;
    if (!first || !last || !complete || !(first.open > 0)) continue;
    out.push({ t: d + endHour * HOUR, move: last.close / first.open - 1 });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Family 4: control

/** Seeded PRNG (mulberry32), same as pocCheck's. */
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
/** `count` distinct random hour boundaries from `times` (seeded). */
export function randomTimes(times: readonly number[], count: number, seed: number): number[] {
  const r = rng(seed);
  const pool = [...times];
  const k = Math.min(count, pool.length);
  for (let i = 0; i < k; i++) {
    const j = i + Math.floor(r() * (pool.length - i));
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  return pool.slice(0, k).sort((a, b) => a - b);
}

/** Speed Markets net multiple for a stake: win pays 2× the buy-in, fees are added on top of it. */
export function speedMultiple(lpFee: number, safeBox: number, skew = 0): number {
  return 2 / (1 + lpFee + safeBox + skew);
}
