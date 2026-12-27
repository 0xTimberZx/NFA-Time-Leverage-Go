// Flip after a lost fade call: when a fade call (bet UP for 30m after CORE and
// the target dump together) loses, does a follow-up bet the other way (DOWN),
// entered at the lost call's settle, win often enough to pay?
//
// Pure helpers only — the data pull and the report live in
// scripts/flip-after-loss.ts. Research only: nothing here is wired into a watcher.

import { wilsonLower } from "./leadLag.js";

export const MIN = 60_000;
const FIVE = 5 * MIN;

/** Close price at a bar's closing boundary (ms, a whole minute). */
export type CloseAt = (boundary: number) => number | undefined;

/** One scored fade call. Times are minute boundaries (ms). */
export interface ScoredCall {
  asset: string;
  /** Entry boundary (backtest: the 5m signal-bar close; live: the alert time). */
  time: number;
  entry: number;
  /** Boundary of the settle price (the last 1m close at or before settleAt). */
  settleBoundary: number;
  settle: number;
  /** UP-signed move entry → settle. */
  move: number;
  /** Strictly above entry at settle; flat loses (PRDT rule). */
  won: boolean;
  /** Some 1m close inside the hold was above the entry. null = path not available. */
  everAhead: boolean | null;
}

export function scoreUp(entry: number, settle: number): { move: number; won: boolean } {
  const move = settle / entry - 1;
  return { move, won: settle > entry };
}

/** A DOWN bet from `entryAt` held `hold` minutes; flat loses. Move is DOWN-signed. */
export interface Follow {
  time: number;
  won: boolean;
  move: number;
}

export function followDown(close: CloseAt, entryAt: number, holdMin: number, time = entryAt): Follow | null {
  const e = close(entryAt);
  const s = close(entryAt + holdMin * MIN);
  if (e === undefined || s === undefined) return null;
  return { time, won: s < e, move: -(s / e - 1) };
}

/** The first 5m boundary strictly after `boundary`. */
export function nextFiveClose(boundary: number): number {
  return Math.floor(boundary / FIVE) * FIVE + FIVE;
}

/** Did any 1m close in (entryBoundary, lastBoundary] print above `entry`? null if the path has gaps. */
export function wasAhead(close: CloseAt, entryBoundary: number, lastBoundary: number, entry: number, maxMissing = 2): boolean | null {
  let missing = 0;
  let ahead = false;
  for (let b = entryBoundary + MIN; b <= lastBoundary; b += MIN) {
    const c = close(b);
    if (c === undefined) missing++;
    else if (c > entry) ahead = true;
  }
  if (ahead) return true;
  return missing > maxMissing ? null : false;
}

export type Variant = "any-loss" | "clean-0.1" | "clean-0.2" | "gave-back" | "never-ahead" | "two-losses" | "after-win";
export const FLIP_VARIANTS: readonly Variant[] = ["any-loss", "clean-0.1", "clean-0.2", "gave-back", "never-ahead", "two-losses"];

/**
 * Which calls trigger a follow-up under `variant`. `calls` must be one asset's,
 * in time order (two-losses looks at the previous call on that asset).
 */
export function triggers(calls: readonly ScoredCall[], variant: Variant): boolean[] {
  return calls.map((c, i) => {
    switch (variant) {
      case "any-loss":
        return !c.won;
      case "clean-0.1":
        return !c.won && c.move <= -0.001;
      case "clean-0.2":
        return !c.won && c.move <= -0.002;
      case "gave-back":
        return !c.won && c.everAhead === true;
      case "never-ahead":
        return !c.won && c.everAhead === false;
      case "two-losses":
        return !c.won && i > 0 && !calls[i - 1]!.won;
      case "after-win":
        return c.won;
    }
  });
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

/** Split by time into k equal spans of [from, to]. */
export function splits<T extends { time: number; won: boolean; move: number }>(xs: readonly T[], from: number, to: number, k: number): Bucket[] {
  const span = (to - from) / k;
  return Array.from({ length: k }, (_, j) =>
    bucket(xs.filter((x) => x.time >= from + j * span && (j === k - 1 ? x.time <= to : x.time < from + (j + 1) * span)))
  );
}

/**
 * Units won per original stake: the fade bet alone, vs the fade bet plus a
 * same-size DOWN follow-up whenever `trig[i]` holds (and the follow-up could be
 * scored). `payout` is the gross return on a win (1.85 = +0.85 on a 1 stake).
 */
export function combined(calls: readonly ScoredCall[], trig: readonly boolean[], follows: readonly (Follow | null)[], payout: number) {
  let fade = 0;
  let flip = 0;
  let flips = 0;
  let flipWins = 0;
  calls.forEach((c, i) => {
    fade += c.won ? payout - 1 : -1;
    const f = follows[i];
    if (trig[i] && f) {
      flips++;
      if (f.won) flipWins++;
      flip += f.won ? payout - 1 : -1;
    }
  });
  const n = calls.length;
  return {
    calls: n,
    flips,
    flipWins,
    fadeUnits: fade,
    combinedUnits: fade + flip,
    fadePerCall: n ? fade / n : 0,
    combinedPerCall: n ? (fade + flip) / n : 0,
    /** Return on the money staked: fade alone stakes n, combined stakes n + flips. */
    fadeRoi: n ? fade / n : 0,
    combinedRoi: n + flips ? (fade + flip) / (n + flips) : 0,
  };
}

/** Seeded PRNG (mulberry32), for reproducible random controls. */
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

/** `k` distinct indices from [0, n), seeded. */
export function sampleIndices(n: number, k: number, seed: number): number[] {
  const rnd = mulberry32(seed);
  const picked = new Set<number>();
  const want = Math.min(k, n);
  while (picked.size < want) picked.add(Math.floor(rnd() * n));
  return [...picked].sort((a, b) => a - b);
}
