import { describe, expect, it } from "vitest";
import { MIN, bucket, countSameWay, moveOver, passes, permutationP, sampleIndices, scan, scoreBet, splits } from "./altBasket.js";

const FIVE = 5 * MIN;
const series = (closes: number[], t0 = 0): Map<number, number> => new Map(closes.map((c, i) => [t0 + (i + 1) * FIVE, c]));

describe("alt-basket helpers", () => {
  it("moveOver needs both closes", () => {
    const m = series([100, 101, 102, 103, 104, 105, 106]);
    expect(moveOver(m, 7 * FIVE, 30)).toBeCloseTo(106 / 100 - 1);
    expect(moveOver(m, 6 * FIVE, 30)).toBeUndefined();
  });

  it("countSameWay counts moves at least x the given way, undefined on a gap", () => {
    expect(countSameWay([-0.01, -0.006, 0.002], -1, 0.005)).toBe(2);
    expect(countSameWay([-0.01, -0.006, -0.005], -1, 0.005)).toBe(3);
    expect(countSameWay([0.01, 0.02, 0.03], -1, 0.005)).toBe(0);
    expect(countSameWay([0.01, undefined, 0.03], 1, 0.005)).toBeUndefined();
  });

  it("scoreBet: flat loses, move signed by the bet", () => {
    const m = series([100, 100, 101]);
    expect(scoreBet(m, FIVE, 1, 5)).toEqual({ time: FIVE, won: false, move: 0 });
    const up = scoreBet(m, 2 * FIVE, 1, 5)!;
    expect(up.won).toBe(true);
    const down = scoreBet(m, 2 * FIVE, -1, 5)!;
    expect(down.won).toBe(false);
    expect(down.move).toBeCloseTo(-0.01);
    expect(scoreBet(m, 3 * FIVE, 1, 5)).toBeNull();
  });

  it("scan keeps one position at a time (next entry at or after settle)", () => {
    const closes = Array.from({ length: 30 }, (_, i) => 100 + i);
    const m = series(closes);
    const grid = [...m.keys()];
    const trades = scan(grid, () => 1, m, 30);
    // entries every 6 bars: boundaries 1,7,13,19 (25 would settle at 31: missing)
    expect(trades.map((t) => t.time / FIVE)).toEqual([1, 7, 13, 19, 25].filter((b) => b + 6 <= 30));
    expect(trades.every((t) => t.won)).toBe(true);
  });

  it("splits and passes", () => {
    const xs = [0, 1, 2, 3, 4, 5].map((k) => ({ time: k * 10, won: true, move: 0.01 }));
    const h = splits(xs, 0, 60, 2);
    expect(h.map((b) => b.n)).toEqual([3, 3]);
    const t = splits(xs, 0, 60, 3);
    expect(t.map((b) => b.n)).toEqual([2, 2, 2]);
    expect(passes(h, t, 0.541)).toBe(false); // n=3 floor is far below 54.1%
    const big = Array.from({ length: 600 }, (_, k) => ({ time: k, won: k % 10 < 8, move: 0 }));
    expect(passes(splits(big, 0, 600, 2), splits(big, 0, 600, 3), 0.541)).toBe(true);
    expect(passes(splits(big, 0, 600, 2), splits(big, 0, 600, 3), 0.85)).toBe(false);
    expect(bucket([]).n).toBe(0);
  });

  it("sampleIndices is seeded and distinct", () => {
    const a = sampleIndices(1000, 50, 7);
    expect(a).toEqual(sampleIndices(1000, 50, 7));
    expect(new Set(a).size).toBe(50);
  });

  it("permutationP: a perfect split is significant, a balanced one is not", () => {
    const won = Array.from({ length: 200 }, (_, i) => i < 100);
    const grp = Array.from({ length: 200 }, (_, i) => i < 100);
    expect(permutationP(won, grp, 2000, 3).p).toBeLessThan(0.01);
    const alt = Array.from({ length: 200 }, (_, i) => i % 2 === 0);
    const r = permutationP(won, alt, 2000, 3);
    expect(r.gap).toBeCloseTo(0);
    expect(r.p).toBeGreaterThan(0.5);
  });
});
