// Silent cluster tag on fade alerts: where the biggest volume clusters of the
// last 3 days sit relative to the alert price. Recorded on every alert, never
// shown in it, scored in `fadewatch --report`. The idea under test: a dump that
// lands on a big volume cluster (where trapped longs / liquidations sit) bounces
// better than one in open air. A free stand-in for a liquidation heatmap.

import type { Candle } from "../feed/binance.js";

export interface ClusterTag {
  /** Price centres of the top volume clusters, biggest first. */
  nodes: number[];
  /** Nearest cluster vs the alert price: (node − price) / price. Negative = below price. */
  nearestPct: number;
}

/** Within this of a cluster counts as "at" it. */
export const CLUSTER_NEAR = 0.003;
export const CLUSTER_LOOKBACK_BARS = 288; // 3 days of 15m bars

/** Top `top` volume nodes: local peaks of a fixed-bin profile, at least `gapBins` apart. */
export function volumeNodes(bars: readonly Candle[], bins = 80, top = 3, gapBins = 4): number[] {
  if (bars.length === 0) return [];
  const lo = Math.min(...bars.map((b) => b.low));
  const hi = Math.max(...bars.map((b) => b.high));
  if (!(hi > lo)) return [];
  const step = (hi - lo) / bins;
  const vol = new Array<number>(bins).fill(0);
  for (const b of bars) {
    const a = Math.min(bins - 1, Math.floor((b.low - lo) / step));
    const z = Math.min(bins - 1, Math.floor((b.high - lo) / step));
    for (let k = a; k <= z; k++) vol[k]! += b.volume / (z - a + 1);
  }
  // Smooth over neighbours so a cluster split across two bins isn't undercounted.
  const sm = vol.map((v, k) => (vol[k - 1] ?? 0) + v + (vol[k + 1] ?? 0));
  const order = sm.map((v, k) => [v, k] as const).sort((x, y) => y[0] - x[0]);
  const picked: number[] = [];
  for (const [v, k] of order) {
    if (picked.length >= top || !(v > 0)) break;
    if (picked.every((p) => Math.abs(p - k) >= gapBins)) picked.push(k);
  }
  return picked.map((k) => lo + (k + 0.5) * step);
}

export function clusterTag(bars: readonly Candle[], price: number, before: number): ClusterTag | null {
  const past = bars.filter((b) => b.closeTime < before).slice(-CLUSTER_LOOKBACK_BARS);
  if (past.length < CLUSTER_LOOKBACK_BARS / 2 || !(price > 0)) return null;
  const nodes = volumeNodes(past);
  if (nodes.length === 0) return null;
  const nearest = nodes.reduce((a, n) => (Math.abs(n - price) < Math.abs(a - price) ? n : a));
  return { nodes: nodes.map((n) => Math.round(n * 100) / 100), nearestPct: (nearest - price) / price };
}

/** "at" a cluster, "above" one (a cluster close below price = support), or "clear". */
export function clusterGroup(t: ClusterTag | null | undefined): "at" | "above" | "clear" | null {
  if (t === null || t === undefined) return null;
  if (Math.abs(t.nearestPct) <= CLUSTER_NEAR) return "at";
  if (t.nearestPct < 0 && t.nearestPct >= -0.01) return "above";
  return "clear";
}
