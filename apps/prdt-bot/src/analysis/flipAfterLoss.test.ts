import { describe, expect, it } from "vitest";
import { MIN, combined, followDown, nextFiveClose, sampleIndices, scoreUp, splits, triggers, wasAhead, type ScoredCall } from "./flipAfterLoss.js";

const call = (over: Partial<ScoredCall>): ScoredCall => ({
  asset: "BTCUSDT",
  time: 0,
  entry: 100,
  settleBoundary: 30 * MIN,
  settle: 100,
  move: 0,
  won: false,
  everAhead: false,
  ...over,
});

describe("flipAfterLoss", () => {
  it("scores flat as a loss for both sides", () => {
    expect(scoreUp(100, 100).won).toBe(false);
    const close = (b: number) => (b === 0 || b === 15 * MIN ? 100 : undefined);
    expect(followDown(close, 0, 15)!.won).toBe(false);
  });

  it("scores a DOWN follow-up with a DOWN-signed move", () => {
    const px = new Map([
      [0, 100],
      [30 * MIN, 99],
    ]);
    const f = followDown((b) => px.get(b), 0, 30)!;
    expect(f.won).toBe(true);
    expect(f.move).toBeCloseTo(0.01);
    expect(followDown((b) => px.get(b), 0, 60)).toBeNull();
  });

  it("finds the next 5m close strictly after a boundary", () => {
    expect(nextFiveClose(10 * MIN)).toBe(15 * MIN);
    expect(nextFiveClose(12 * MIN)).toBe(15 * MIN);
  });

  it("tells gave-back from never-ahead, and unknown when the path has gaps", () => {
    const up = (b: number) => (b === 3 * MIN ? 101 : 99);
    expect(wasAhead(up, 0, 30 * MIN, 100)).toBe(true);
    expect(wasAhead(() => 99, 0, 30 * MIN, 100)).toBe(false);
    expect(wasAhead(() => undefined, 0, 30 * MIN, 100)).toBeNull();
  });

  it("triggers each variant on the right calls", () => {
    const calls = [
      call({ won: true, move: 0.002 }),
      call({ move: -0.0005, everAhead: true }),
      call({ move: -0.0025, everAhead: false }),
      call({ move: -0.0012, everAhead: null }),
    ];
    expect(triggers(calls, "any-loss")).toEqual([false, true, true, true]);
    expect(triggers(calls, "clean-0.1")).toEqual([false, false, true, true]);
    expect(triggers(calls, "clean-0.2")).toEqual([false, false, true, false]);
    expect(triggers(calls, "gave-back")).toEqual([false, true, false, false]);
    expect(triggers(calls, "never-ahead")).toEqual([false, false, true, false]);
    expect(triggers(calls, "two-losses")).toEqual([false, false, true, true]);
    expect(triggers(calls, "after-win")).toEqual([true, false, false, false]);
  });

  it("adds the flip's units to the fade's", () => {
    const calls = [call({ won: true }), call({ won: false }), call({ won: false })];
    const trig = triggers(calls, "any-loss");
    const fol = [null, { time: 0, won: true, move: 0.01 }, { time: 0, won: false, move: -0.01 }];
    const r = combined(calls, trig, fol, 1.85);
    expect(r.fadeUnits).toBeCloseTo(0.85 - 2);
    expect(r.combinedUnits).toBeCloseTo(0.85 - 2 + 0.85 - 1);
    expect(r.flips).toBe(2);
    expect(r.combinedRoi).toBeCloseTo((0.85 - 2 + 0.85 - 1) / 5);
  });

  it("splits by time and samples reproducibly", () => {
    const xs = [0, 1, 2, 3].map((t) => ({ time: t, won: t % 2 === 0, move: 0 }));
    expect(splits(xs, 0, 4, 2).map((b) => b.n)).toEqual([2, 2]);
    expect(sampleIndices(100, 10, 7)).toEqual(sampleIndices(100, 10, 7));
    expect(new Set(sampleIndices(100, 10, 7)).size).toBe(10);
  });
});
