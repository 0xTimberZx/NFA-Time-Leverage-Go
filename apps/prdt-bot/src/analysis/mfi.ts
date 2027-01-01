// Silent 15-minute Money Flow Index tag on fade alerts: MFI(14) on the call's own coin,
// read from the last 15m bar that closed at or before the signal bar. Recorded on every
// alert, never shown in it, scored in `fadewatch --report`.
// Backtest (OKX 5m with volume, 2024-12-31 → 2026-12-30, the current rules, BTC+ETH,
// 3,458 calls): MFI under 20 won 59.1% (n=591, halves 60.1/58.1, floor 55.0%) vs 56.5%
// for all calls; no other band stood out. An oversold MFI often follows a hard sell-off,
// so the report also splits it by the 24h-low tag to see whether it adds anything.

import type { Candle } from "../feed/binance.js";

// 5m follow-up (same calls): MFI at lengths 14/20/30/37/60 on 5m bars, read at the signal
// bar. MFI(14) at 60+ won 48.3% (n=333, halves 45.0/50.8), below breakeven; all five lengths
// under 30 won 59.7% (n=491, halves 56.8/62.4). About 30 cells were checked, so both are leads.
export const MFI_BARS = 14;
export const MFI5_LENGTHS = [14, 20, 30, 37, 60] as const;
export const MFI5_HIGH = 60;
export const MFI_OVERSOLD = 20;

/** MFI(n) on the bars that closed before `before`; null without n+1 closed bars or any volume. */
export function mfi(bars: readonly Candle[], before: number, n = MFI_BARS): number | null {
  const past = bars.filter((b) => b.closeTime < before).sort((a, b) => a.openTime - b.openTime).slice(-(n + 1));
  if (past.length < n + 1) return null;
  let pos = 0, neg = 0;
  for (let k = 1; k < past.length; k++) {
    const b = past[k]!, a = past[k - 1]!;
    const tp = (b.high + b.low + b.close) / 3, prev = (a.high + a.low + a.close) / 3;
    const flow = tp * b.volume;
    if (tp > prev) pos += flow;
    else if (tp < prev) neg += flow;
  }
  if (pos + neg === 0) return null;
  return neg === 0 ? 100 : 100 - 100 / (1 + pos / neg);
}

/** 5m MFI at each length, the signal bar included (bars closed before `before`). */
export function mfi5(bars: readonly Candle[], before: number): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const n of MFI5_LENGTHS) {
    const v = mfi(bars, before, n);
    out[String(n)] = v === null ? null : Math.round(v * 10) / 10;
  }
  return out;
}

/** Report bands: the backtest's oversold line, then the rest split at 40. */
export function mfiGroup(v: number | null | undefined): "oversold" | "low" | "rest" | null {
  if (v === null || v === undefined) return null;
  return v < MFI_OVERSOLD ? "oversold" : v < 40 ? "low" : "rest";
}
