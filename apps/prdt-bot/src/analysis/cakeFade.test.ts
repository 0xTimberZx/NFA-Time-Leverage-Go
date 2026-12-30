import { describe, it, expect } from "vitest";
import { decodeRound, downReturn, cakeFadeBets, fetchRounds, type CakeRound } from "./cakeFade.js";

const w = (v: bigint) => v.toString(16).padStart(64, "0");
const enc = (o: { e: number; lp: number; cp: number; bull: number; bear: number; rew: number; ok?: boolean }) =>
  "0x" + [BigInt(o.e), 1n, 1000n + BigInt(o.e), 2n, BigInt(Math.round(o.lp * 1e8)), BigInt(Math.round(o.cp * 1e8)), 0n, 0n,
    BigInt(Math.round((o.bull + o.bear) * 1e6)) * 10n ** 12n, BigInt(Math.round(o.bull * 1e6)) * 10n ** 12n, BigInt(Math.round(o.bear * 1e6)) * 10n ** 12n, 0n,
    BigInt(Math.round(o.rew * 1e6)) * 10n ** 12n, o.ok === false ? 0n : 1n].map(w).join("");

const R = (e: number, lp: number, cp: number, o: Partial<CakeRound> = {}): CakeRound => ({ e, lock: 1000 + e, lp, cp, tot: 2, bull: 1, bear: 1, rew: 1.94, ...o });

describe("PancakeSwap BNB fade shadow", () => {
  it("decodes a closed round and skips one the oracle hasn't closed", () => {
    const r = decodeRound(enc({ e: 7, lp: 455.27, cp: 454.1, bull: 0.8, bear: 1.2, rew: 1.94 }))!;
    expect(r).toMatchObject({ e: 7, lock: 1007, lp: 455.27, cp: 454.1, bull: 0.8, bear: 1.2, rew: 1.94 });
    expect(r.tot).toBeCloseTo(2, 6);
    expect(decodeRound(enc({ e: 8, lp: 1, cp: 1, bull: 1, bear: 1, rew: 0, ok: false }))).toBeNull();
  });

  it("pays DOWN at the pool's payout, loses on UP and on a tie", () => {
    expect(downReturn(R(1, 100, 99, { bear: 0.5, rew: 1.94 }))).toBeCloseTo(3.88, 6);
    expect(downReturn(R(1, 100, 101))).toBe(0);
    expect(downReturn(R(1, 100, 100))).toBe(0);
  });

  it("bets DOWN only when BNB is up 1%+ on six rounds earlier, by the chosen price", () => {
    const rounds = [R(0, 100, 100), ...[1, 2, 3, 4, 5].map((e) => R(e, 100, 100)), R(6, 101.2, 100.9, { dp: 100.8 }), R(7, 100.5, 100.6, { dp: 101.5 })];
    // Lock price: round 6 is +1.2% on round 0 → bet (won). Round 7's lock is +0.5% on round 1 → no bet.
    expect(cakeFadeBets(rounds, true).map((b) => [b.e, b.won])).toEqual([[6, true]]);
    // Price 30 s before lock: round 6 was only +0.8% then → no bet; round 7 was +1.5% → bet (lost).
    expect(cakeFadeBets(rounds, false).map((b) => [b.e, b.won])).toEqual([[7, false]]);
  });

  it("fetches in batches of 20 and stops at the first round not closed", async () => {
    const sizes: number[] = [];
    const post = async (body: unknown) => {
      if (!Array.isArray(body)) return { result: "0x" + w(50n) }; // currentEpoch 50 → last closed 48
      sizes.push(body.length);
      return body.map((c: { id: number }) => ({ id: c.id, result: enc({ e: c.id, lp: 100, cp: 101, bull: 1, bear: 1, rew: 1.94, ok: c.id < 45 }) }));
    };
    const got = await fetchRounds(post, 1);
    expect(sizes).toEqual([20, 20, 8]);
    expect(got.map((r) => r.e)).toEqual(Array.from({ length: 44 }, (_, i) => i + 1));
  });
});
