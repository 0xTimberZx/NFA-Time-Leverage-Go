import { describe, expect, it } from "vitest";
import type { Candle } from "../feed/binance.js";
import { HOUR, clusterSignals, closeMap, pickOnFirstHalf, rallyOiDownTimes, randomTimes, scoreSignals, seriesAt, sessionMoves, slices, speedMultiple, stats, verdict, type Scored } from "./edge8h.js";

const h = (i: number, o: number, c: number, hi = Math.max(o, c), lo = Math.min(o, c), v = 1): Candle => ({ openTime: i * HOUR, closeTime: (i + 1) * HOUR - 1, open: o, high: hi, low: lo, close: c, volume: v });
const sc = (t: number, won: boolean, move = won ? 0.01 : -0.01): Scored => ({ t, side: 1, entry: 1, exit: 1, won, move });

describe("edge8h scoring", () => {
  it("settles 8h later on the close, flat loses, one position at a time", () => {
    const bars = Array.from({ length: 30 }, (_, i) => h(i, 100, i === 10 ? 101 : i === 12 ? 100 : 100));
    const closes = closeMap(bars);
    // entry at boundary 3h (close of bar 2 = 100) → exit at 11h (close of bar 10 = 101): UP wins.
    const s = scoreSignals([{ t: 3 * HOUR, side: 1 }, { t: 5 * HOUR, side: 1 }, { t: 11 * HOUR, side: -1 }, { t: 5 * HOUR + 8 * HOUR, side: 1 }], closes);
    expect(s.map((x) => x.t)).toEqual([3 * HOUR, 11 * HOUR]); // 5h skipped (inside cooldown); 13h skipped (inside 11h's cooldown)
    expect(s[0]!.won).toBe(true);
    // DOWN at 11h: entry 101 → exit at 19h close = 100: wins.
    expect(s[1]!.won).toBe(true);
    const flat = scoreSignals([{ t: 20 * HOUR, side: 1 }], closes);
    expect(flat[0]!.won).toBe(false);
    expect(scoreSignals([{ t: 25 * HOUR, side: 1 }], closes)).toEqual([]); // no exit bar
  });

  it("stats, slices and the PASS rule", () => {
    const xs = [sc(0, true), sc(1, true), sc(2, false), sc(3, true)];
    const st = stats(xs);
    expect(st.n).toBe(4);
    expect(st.win).toBe(0.75);
    expect(st.floor).toBeLessThan(0.75);
    expect(slices(xs, 0, 4, 2).map((s) => s.n)).toEqual([2, 2]);
    const many = Array.from({ length: 600 }, (_, i) => sc(i, i % 10 < 7));
    const v = verdict(many, 0, 600, [0.526, 0.6, 0.7]);
    expect(v.pass).toEqual([true, true, false]);
    expect(v.halves).toHaveLength(2);
    expect(v.thirds).toHaveLength(3);
  });

  it("picks on the first half only", () => {
    const good1st = Array.from({ length: 40 }, (_, i) => sc(i, i < 20 ? true : false));
    const good2nd = Array.from({ length: 40 }, (_, i) => sc(i, i < 20 ? false : true));
    expect(pickOnFirstHalf([{ label: "b", scored: good2nd }, { label: "a", scored: good1st }], 0, 20)!.label).toBe("a");
  });
});

describe("edge8h families", () => {
  it("series lookup uses the latest point at or before t", () => {
    const at = seriesAt([{ t: 0, v: 1 }, { t: 10, v: 2 }], 5);
    expect(at(9)).toBeUndefined(); // too stale
    expect(at(10)).toBe(2);
    expect(at(-1)).toBeUndefined();
    expect(at(3)).toBe(1);
  });

  it("rally with OI down", () => {
    const closes = new Map([[0, 100], [24 * HOUR, 103]]);
    const oi = seriesAt([{ t: 0, v: 1000 }, { t: 24 * HOUR, v: 940 }], HOUR);
    expect(rallyOiDownTimes([24 * HOUR], closes, oi, 24, 0.02, 0.05)).toEqual([24 * HOUR]);
    expect(rallyOiDownTimes([24 * HOUR], closes, oi, 24, 0.02, 0.08)).toEqual([]);
    expect(rallyOiDownTimes([24 * HOUR], closes, oi, 24, 0.04, 0.05)).toEqual([]);
  });

  it("cluster touches from above/below and the magnet", () => {
    // 288 bars of history pinned at 100 (one big node), then price at 105 → falls to 100.2.
    const base = Array.from({ length: 288 }, (_, i) => h(i, 100, 100, 100.05, 99.95, 10));
    const away = h(288, 105, 105, 105.1, 104.9, 0.001);
    const touch = h(289, 105, 100.2, 105, 100.2, 0.001);
    const s = clusterSignals([...base, away, touch]);
    expect(s.fromAbove).toContain(290 * HOUR);
    expect(s.fromBelow).toEqual([]);
    // magnet: at 105 the node at ~100 is ~4.8% away (outside 1–3%); at 102 it's ~2% → DOWN toward it.
    const near = h(288, 102, 102, 102.1, 101.9, 0);
    const m = clusterSignals([...base, near]).magnet;
    expect(m).toEqual([{ t: 289 * HOUR, side: -1 }]);
  });

  it("session moves need every hour of the session", () => {
    const bars = Array.from({ length: 24 }, (_, i) => h(i, 100 + i, 101 + i));
    const asia = sessionMoves(bars, 0, 8);
    expect(asia).toHaveLength(1);
    expect(asia[0]!.t).toBe(8 * HOUR);
    expect(asia[0]!.move).toBeCloseTo(108 / 100 - 1);
    expect(sessionMoves(bars.filter((_, i) => i !== 3), 0, 8)).toEqual([]);
  });

  it("random control is seeded and distinct; Speed multiple", () => {
    const times = Array.from({ length: 100 }, (_, i) => i);
    const a = randomTimes(times, 20, 7);
    expect(a).toEqual(randomTimes(times, 20, 7));
    expect(new Set(a).size).toBe(20);
    expect(speedMultiple(0.1163, 0.02)).toBeCloseTo(1.760, 3);
  });
});
