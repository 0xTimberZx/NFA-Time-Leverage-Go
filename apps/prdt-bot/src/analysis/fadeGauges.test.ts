import { describe, expect, it } from "vitest";
import { cellOf, evPerCall, ivProxy, nOneSample, nTwoSample, parseOption, percentileRank, permutationP, quantile, realizedVol, spread } from "./fadeGauges.js";

describe("fadeGauges", () => {
  it("parses Deribit option names", () => {
    expect(parseOption("BTC-29DEC26-49500-P")).toEqual({ expiry: Date.UTC(2026, 11, 29, 8), strike: 49500 });
    expect(parseOption("ETH-6FEB26-2000-C")?.expiry).toBe(Date.UTC(2026, 1, 6, 8));
    expect(parseOption("BTC-PERPETUAL")).toBeNull();
  });

  it("ivProxy keeps near-the-money 5–60d trades only", () => {
    const now = Date.UTC(2026, 11, 1);
    const t = (name: string, iv: number) => ({ timestamp: now, iv, instrument_name: name, index_price: 50000 });
    const trades = [
      t("BTC-25DEC26-50000-C", 50),
      t("BTC-25DEC26-51000-P", 52),
      t("BTC-25DEC26-49000-C", 54),
      t("BTC-25DEC26-70000-C", 90), // far OTM
      t("BTC-2DEC26-50000-C", 99), // 1 day to expiry
    ];
    expect(ivProxy(trades)).toEqual({ iv: 52, n: 3 });
    expect(ivProxy(trades.slice(0, 2)).iv).toBeNull();
  });

  it("quantile, percentileRank, realizedVol", () => {
    expect(quantile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(percentileRank([1, 2, 3, 4], 3)).toBe(0.75);
    expect(realizedVol([100, 100, 100])).toBe(0);
    expect(realizedVol([100, 101, 100, 101])).toBeGreaterThan(0);
  });

  it("spread and permutation p", () => {
    const won = [true, true, true, true, false, false, false, false];
    const g = [0, 0, 0, 0, 1, 1, 1, 1];
    expect(spread(won, g, 2)).toBe(1);
    const p = permutationP(won, g, 2, 2000, 7).p;
    expect(p).toBeLessThan(0.05);
    const pNull = permutationP(won, [0, 1, 0, 1, 0, 1, 0, 1], 2, 2000, 7).p;
    expect(pNull).toBeGreaterThan(0.5);
  });

  it("sample sizes and EV", () => {
    expect(nOneSample(0.6, 0.7)).toBeGreaterThan(170);
    expect(nOneSample(0.6, 0.7)).toBeLessThan(200);
    expect(nTwoSample(0.6, 0.7)).toBeGreaterThan(300);
    expect(evPerCall(1 / 1.85)).toBeCloseTo(0, 10);
    expect(cellOf([true, false]).win).toBe(0.5);
  });
});
