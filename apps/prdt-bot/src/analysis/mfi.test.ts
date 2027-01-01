import { describe, it, expect } from "vitest";
import { mfi, mfi5, mfiGroup } from "./mfi.js";
import type { Candle } from "../feed/binance.js";

const M15 = 900_000;
const bar = (k: number, close: number, volume = 10): Candle => ({
  openTime: k * M15, open: close, high: close, low: close, close, volume, closeTime: (k + 1) * M15 - 1,
});

describe("mfi", () => {
  it("is 100 when every bar rose, 0 when every bar fell", () => {
    const up = Array.from({ length: 15 }, (_, k) => bar(k, 100 + k));
    const down = Array.from({ length: 15 }, (_, k) => bar(k, 100 - k));
    expect(mfi(up, 15 * M15)).toBe(100);
    expect(mfi(down, 15 * M15)).toBe(0);
  });

  it("weights by typical price × volume", () => {
    // 13 flat bars, then one up bar (tp 101, vol 30) and one down bar (tp 100, vol 10).
    const bars = [...Array.from({ length: 13 }, (_, k) => bar(k, 100)), bar(13, 101, 30), bar(14, 100, 10)];
    const v = mfi(bars, 15 * M15)!;
    expect(v).toBeCloseTo(100 - 100 / (1 + (101 * 30) / (100 * 10)), 6);
  });

  it("uses only bars closed before the cut-off, and needs 15 of them", () => {
    const bars = Array.from({ length: 20 }, (_, k) => bar(k, 100 + (k % 2)));
    expect(mfi(bars, 14 * M15)).toBeNull(); // only 14 closed
    const later = [...bars.slice(0, 15), ...Array.from({ length: 5 }, (_, k) => bar(15 + k, 200 + k))];
    expect(mfi(later, 15 * M15)).toBe(mfi(bars, 15 * M15)); // the rally after the cut-off is ignored
    expect(mfi(Array.from({ length: 15 }, (_, k) => bar(k, 100)), 15 * M15)).toBeNull(); // no flow
  });

  it("groups oversold under 20", () => {
    expect(mfiGroup(12)).toBe("oversold");
    expect(mfiGroup(33)).toBe("low");
    expect(mfiGroup(61)).toBe("rest");
    expect(mfiGroup(null)).toBeNull();
    expect(mfiGroup(undefined)).toBeNull();
  });
  it("reads 5m MFI at every length, null where there aren't enough bars", () => {
    const bars = Array.from({ length: 40 }, (_, k) => bar(k, 100 + (k % 3 === 0 ? -1 : 1) * k));
    const r = mfi5(bars, 40 * M15);
    expect(Object.keys(r)).toEqual(["14", "20", "30", "37", "60"]);
    expect(r["14"]).not.toBeNull();
    expect(r["37"]).not.toBeNull();
    expect(r["60"]).toBeNull();
  });
});
