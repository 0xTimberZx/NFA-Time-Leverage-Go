import { describe, expect, it } from "vitest";
import { clusterGroup, clusterTag, volumeNodes, CLUSTER_LOOKBACK_BARS } from "./clusters.js";
import type { Candle } from "../feed/binance.js";

const bar = (i: number, px: number, vol: number): Candle => ({ openTime: i * 900_000, closeTime: (i + 1) * 900_000 - 1, open: px, high: px * 1.0005, low: px * 0.9995, close: px, volume: vol });

describe("volume clusters (silent tag)", () => {
  it("finds the heaviest separate nodes, biggest first", () => {
    const bars = [...Array.from({ length: 100 }, (_, i) => bar(i, 100 + (i % 20), 1)), ...Array.from({ length: 50 }, (_, i) => bar(100 + i, 110, 20)), ...Array.from({ length: 50 }, (_, i) => bar(150 + i, 102, 10))];
    const n = volumeNodes(bars);
    expect(n[0]!).toBeCloseTo(110, 0);
    expect(n[1]!).toBeCloseTo(102, 0);
  });
  it("tags the nearest node and only uses bars before the alert", () => {
    const bars = Array.from({ length: CLUSTER_LOOKBACK_BARS }, (_, i) => bar(i, i < 200 ? 100 : 105, i < 200 ? 10 : 1));
    const t = clusterTag(bars, 100.2, Infinity)!;
    expect(Math.abs(t.nearestPct)).toBeLessThan(0.003);
    expect(clusterGroup(t)).toBe("at");
    expect(clusterGroup({ nodes: [99], nearestPct: -0.006 })).toBe("above");
    expect(clusterGroup({ nodes: [90], nearestPct: -0.05 })).toBe("clear");
    expect(clusterGroup(null)).toBeNull();
    expect(clusterTag(bars.slice(0, 50), 100, Infinity)).toBeNull(); // too little history
  });
});
