// Shadow · PancakeSwap Prediction BNB fade. Never bets; read from the chain at report time.
//
// The rule (backtest: reports/cake-prediction-2026-12-30.txt): if BNB is up 1%+ over
// the last 30 minutes when a 5-minute round is about to lock, bet DOWN on that round.
// Backtest, Dec 2025 – Dec 2026 (a falling year): 946 bets, 56.1% won, +7.0% ±6.1%
// per bet at the real payouts, about the same in both halves. About 20 rules were tried,
// so it may be luck; this tracks it forward from START_EPOCH only.
//
// "Known before lock": the decision price is the BNBUSDT 1-minute close at least 30 s
// before the round locks, compared with the round's lock price six rounds earlier
// (published 30 minutes before). The backtest used the lock price itself; both are shown.
// The result and payout come from the contract: winners split the pot after PancakeSwap's
// 3% fee, so the payout moves every round, and a stake of our own would move it more.

import { existsSync, mkdirSync, readFileSync, appendFileSync } from "node:fs";
import { dirname } from "node:path";

export const CAKE_PREDICTION = "0x18B2A687610328590Bc8F2e5fEdDe3b582A49cdA";
/** First round tracked: the first round after the backtest's data (it ended at 545957). */
export const CAKE_START_EPOCH = 545970;
export const CAKE_FADE_UP = 0.01;
export const CAKE_BACKTEST = { n: 946, win: 0.561, ev: 0.07 };
const SEL_CURRENT_EPOCH = "0x76671808";
const SEL_ROUNDS = "0x8c65c81f";
const BATCH = 20; // the public BSC node refuses larger eth_call batches

export interface CakeRound {
  e: number;
  lock: number; // unix seconds
  lp: number;
  cp: number;
  tot: number;
  bull: number;
  bear: number;
  rew: number;
  /** BNBUSDT 1m close at least 30 s before lock, filled only for rounds that might signal. */
  dp?: number | null;
}

type Post = (body: unknown) => Promise<unknown>;

const word = (hex: string, i: number): bigint => BigInt("0x" + hex.slice(i * 64, i * 64 + 64));
const signed = (v: bigint): bigint => (v >= 1n << 255n ? v - (1n << 256n) : v);
const wei = (v: bigint): number => Number(v / 10n ** 12n) / 1e6;

/** Decode `rounds(epoch)`; null for a round not closed yet (oracle not called). */
export function decodeRound(result: string): CakeRound | null {
  const h = result.replace(/^0x/, "");
  if (h.length < 14 * 64) return null;
  if (word(h, 13) === 0n) return null;
  return {
    e: Number(word(h, 0)),
    lock: Number(word(h, 2)),
    lp: Number(signed(word(h, 4))) / 1e8,
    cp: Number(signed(word(h, 5))) / 1e8,
    tot: wei(word(h, 8)),
    bull: wei(word(h, 9)),
    bear: wei(word(h, 10)),
    rew: wei(word(h, 12)),
  };
}

export function rpcPost(url: string): Post {
  return async (body) => {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`BSC RPC ${res.status}`);
    return res.json();
  };
}

const call = (id: number, data: string) => ({ jsonrpc: "2.0", id, method: "eth_call", params: [{ to: CAKE_PREDICTION, data }, "latest"] });
const pad = (n: number) => n.toString(16).padStart(64, "0");

/** Closed rounds from `from` up to the newest closed one (at most `max`). */
export async function fetchRounds(post: Post, from: number, max = 4000): Promise<CakeRound[]> {
  const cur = (await post(call(1, SEL_CURRENT_EPOCH))) as { result?: string };
  if (typeof cur.result !== "string") throw new Error("no currentEpoch");
  const last = Number(BigInt(cur.result)) - 2; // n-1 is live, n is taking bets
  const out: CakeRound[] = [];
  for (let s = from; s <= Math.min(last, from + max - 1); s += BATCH) {
    const ids = Array.from({ length: Math.min(BATCH, last - s + 1) }, (_, i) => s + i);
    let res: { id: number; result?: string }[] | null = null;
    for (let a = 0; a < 5 && res === null; a++) {
      const r = (await post(ids.map((e) => call(e, SEL_ROUNDS + pad(e))))) as { id: number; result?: string }[];
      if (Array.isArray(r) && r.every((x) => typeof x.result === "string")) res = r;
      else await new Promise((ok) => setTimeout(ok, 2000 * (a + 1)));
    }
    if (res === null) break; // try again next report
    const got = res.sort((a, b) => a.id - b.id).map((x) => decodeRound(x.result!));
    const stop = got.findIndex((g) => g === null);
    out.push(...(got.slice(0, stop === -1 ? undefined : stop) as CakeRound[]));
    if (stop !== -1) break;
  }
  return out;
}

export interface CakeBet { e: number; lock: number; won: boolean; ret: number }

/** Return per 1 staked on DOWN: the payout if DOWN won (97% back if nobody was on UP), else 0. */
export function downReturn(r: CakeRound): number {
  if (!(r.cp < r.lp)) return 0;
  if (r.bear <= 0) return 0;
  return r.rew > 0 ? r.rew / r.bear : 0.97;
}

/** The fade bets among `rounds` (sorted, contiguous where possible). `useLock`: the backtest's definition. */
export function cakeFadeBets(rounds: readonly CakeRound[], useLock: boolean, up = CAKE_FADE_UP): CakeBet[] {
  const by = new Map(rounds.map((r) => [r.e, r]));
  const bets: CakeBet[] = [];
  for (const r of rounds) {
    const prior = by.get(r.e - 6);
    if (prior === undefined || prior.lp <= 0) continue;
    const px = useLock ? r.lp : r.dp;
    if (px === undefined || px === null) continue;
    if (px / prior.lp - 1 < up) continue;
    const ret = downReturn(r);
    bets.push({ e: r.e, lock: r.lock, won: ret > 0, ret });
  }
  return bets;
}

/** Rounds whose lock price is within reach of the line: only these need a decision price. */
export const mightSignal = (r: CakeRound, prior: CakeRound | undefined): boolean => prior !== undefined && r.lp / prior.lp - 1 >= CAKE_FADE_UP * 0.8;

export function readCache(path: string): CakeRound[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as CakeRound);
}

export function appendCache(path: string, rounds: readonly CakeRound[]): void {
  if (rounds.length === 0) return;
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, rounds.map((r) => JSON.stringify(r)).join("\n") + "\n");
}
