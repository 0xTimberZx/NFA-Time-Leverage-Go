// Alt-basket study helpers (LTC, ZEC, BCH moving together as a clue for BTC/ETH).
//
// Pure helpers only — data pull and report live in scripts/alt-basket.ts.
// Research only: nothing here is wired into a watcher, alert or default.
//
// Everything works on close prices keyed by the bar's closing boundary (ms, a
// whole minute), so series with gaps never mis-align: a move needs both closes.

import { wilsonLower } from "./leadLag.js";

export const MIN = 60_000;

export type CloseMap = ReadonlyMap<number, number>;

/** Signed move close(t) / close(t - minutes) - 1, or undefined if either close is missing. */
export function moveOver(close: CloseMap, t: number, minutes: number): number | undefined {
  const a = close.get(t - minutes * MIN);
  const b = close.get(t);
  if (a === undefined || b === undefined || a <= 0) return undefined;
  return b / a - 1;
}

/** How many of `moves` went at least `x` in direction `d` (+1 up, -1 down). undefined if any move is missing. */
export function countSameWay(moves: readonly (number | undefined)[], d: 1 | -1, x: number): number | undefined {
  let k = 0;
  for (const m of moves) {
    if (m === undefined) return undefined;
    if (m * d >= x) k++;
  }
  return k;
}

/** A scored bet. `move` is signed in the bet's direction; a flat settle loses (PRDT rule). */
export interface Trade {
  time: number;
  won: boolean;
  move: number;
}

/** Score a bet of direction `bet` entered at close(t), settled at close(t + hold). */
export function scoreBet(close: CloseMap, t: number, bet: 1 | -1, holdMin: number): Trade | null {
  const e = close.get(t);
  const s = close.get(t + holdMin * MIN);
  if (e === undefined || s === undefined) return null;
  const r = s / e - 1;
  return { time: t, won: r * bet > 0, move: r * bet };
}

/**
 * Walk `grid` (sorted entry boundaries) and take a trade whenever `signal(t)`
 * returns a bet direction. One position at a time: after an entry at t the next
 * entry may come at t + hold or later (the settle bar may itself be an entry, as
 * in findFadeEvents). A signal whose settle close is missing is skipped.
 */
export function scan(grid: readonly number[], signal: (t: number) => 1 | -1 | null, close: CloseMap, holdMin: number): Trade[] {
  const out: Trade[] = [];
  let free = -Infinity;
  for (const t of grid) {
    if (t < free) continue;
    const bet = signal(t);
    if (bet === null) continue;
    const tr = scoreBet(close, t, bet, holdMin);
    if (tr === null) continue;
    out.push(tr);
    free = t + holdMin * MIN;
  }
  return out;
}

export interface Bucket {
  n: number;
  wins: number;
  win: number;
  floor: number;
  avg: number;
}

export function bucket(xs: readonly { won: boolean; move: number }[]): Bucket {
  const n = xs.length;
  const wins = xs.filter((x) => x.won).length;
  return { n, wins, win: n ? wins / n : 0, floor: wilsonLower(wins, n), avg: n ? xs.reduce((a, x) => a + x.move, 0) / n : 0 };
}

/** Split by time into k equal calendar spans of [from, to]. */
export function splits(xs: readonly Trade[], from: number, to: number, k: number): Bucket[] {
  const span = (to - from) / k;
  return Array.from({ length: k }, (_, j) =>
    bucket(xs.filter((x) => x.time >= from + j * span && (j === k - 1 ? x.time <= to : x.time < from + (j + 1) * span)))
  );
}

/**
 * PASS rule: the out-of-sample (second-half) Wilson floor beats `be`, and the
 * headline win rate of every half and every third is above `be`.
 */
export function passes(halves: readonly Bucket[], thirds: readonly Bucket[], be: number): boolean {
  if (halves.length !== 2 || halves.some((b) => b.n === 0) || thirds.some((b) => b.n === 0)) return false;
  return halves[1]!.floor > be && halves.every((b) => b.win > be) && thirds.every((b) => b.win > be);
}

/** Seeded PRNG (mulberry32). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `k` distinct indices from [0, n), seeded, ascending. */
export function sampleIndices(n: number, k: number, seed: number): number[] {
  const rnd = mulberry32(seed);
  const picked = new Set<number>();
  const want = Math.min(k, n);
  while (picked.size < want) picked.add(Math.floor(rnd() * n));
  return [...picked].sort((a, b) => a - b);
}

/**
 * Two-sided permutation test for a difference in win rate between a labelled
 * group and the rest: shuffles the labels `iters` times (seeded) and returns the
 * share of shuffles whose |win-rate gap| is at least the observed one.
 */
export function permutationP(won: readonly boolean[], inGroup: readonly boolean[], iters = 10_000, seed = 1): { gap: number; p: number } {
  const n = won.length;
  const k = inGroup.filter(Boolean).length;
  if (k === 0 || k === n) return { gap: 0, p: 1 };
  const total = won.filter(Boolean).length;
  const gapOf = (winsIn: number): number => winsIn / k - (total - winsIn) / (n - k);
  const obs = gapOf(won.filter((w, i) => w && inGroup[i]).length);
  const rnd = mulberry32(seed);
  const idx = Array.from({ length: n }, (_, i) => i);
  let hits = 0;
  for (let it = 0; it < iters; it++) {
    // Partial Fisher–Yates: the first k slots are a random group of size k.
    let w = 0;
    for (let j = 0; j < k; j++) {
      const r = j + Math.floor(rnd() * (n - j));
      const tmp = idx[j]!;
      idx[j] = idx[r]!;
      idx[r] = tmp;
      if (won[idx[j]!]) w++;
    }
    if (Math.abs(gapOf(w)) >= Math.abs(obs) - 1e-12) hits++;
  }
  return { gap: obs, p: (hits + 1) / (iters + 1) };
}
