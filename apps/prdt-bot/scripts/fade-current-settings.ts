// Backtest of the fade alerts with the settings live on 2026-12-30, on OKX 5m candles.
// Uses the bot's own signal (findFadeEvents) and 24h band (bandAt), so the rules match.
//   current: CORE ≥1.5% + BTC/ETH ≥0.15% dump over 30m → UP 30m, one position per coin,
//            calls at the top of the 24h range (pos ≥ 0.8) not sent.
// Compared with: every call (before 2026-12-30), the weak-CORE skip, and both skips.
// Scored at PRDT's 1.85x: a win pays +0.85 stake, a loss (or flat) costs 1 stake.
// Usage: npx tsx scripts/fade-current-settings.ts <dir with OKX json> [stake]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { findFadeEvents, DEFAULT_FADE_PARAMS } from "../src/analysis/fade.js";
import { bandAt } from "../src/analysis/band.js";
import { NEAR_LOW_FILTER, TOP_OF_RANGE } from "../src/watch/fadeWatch.js";
import { wilsonLower } from "../src/analysis/leadLag.js";
import type { Candle } from "../src/feed/binance.js";

const dir = process.argv[2] ?? ".";
const stake = Number(process.argv[3] ?? 10);
const BAR = 300_000;
const load = (files: string[]): Map<number, Candle> => {
  const m = new Map<number, Candle>();
  for (const f of files)
    for (const [t, [o, h, l, c]] of JSON.parse(readFileSync(join(dir, f), "utf8")) as [number, number[]][])
      m.set(t, { openTime: t, open: o!, high: h!, low: l!, close: c!, volume: 1, closeTime: t + BAR - 1 });
  return m;
};
const core = load(["y1_CORE.json", "c_CORE-USDT_5m.json"]);
const tgt = { BTCUSDT: load(["y1_BTC.json", "c_BTC-USDT_5m.json"]), ETHUSDT: load(["y1_ETH.json", "c_ETH-USDT_5m.json"]) };

interface Call { sym: string; t: number; won: boolean; lead: number; top: boolean }
const calls: Call[] = [];
for (const [sym, m] of Object.entries(tgt)) {
  // Align on bars both series have; split into contiguous runs so index windows are real time.
  const ts = [...m.keys()].filter((t) => core.has(t)).sort((a, b) => a - b);
  let run: number[] = [];
  const flush = () => {
    if (run.length < 400) { run = []; return; }
    const L = run.map((t) => core.get(t)!), T = run.map((t) => m.get(t)!);
    const idx = new Map(T.map((c, i) => [c.closeTime, i]));
    for (const e of findFadeEvents(L, T, DEFAULT_FADE_PARAMS)) {
      const i = idx.get(e.time)!;
      const b = bandAt(T, i, NEAR_LOW_FILTER.band);
      calls.push({ sym, t: e.time, won: e.won, lead: Math.abs(e.leadPct), top: b !== null && b.pos >= TOP_OF_RANGE.minPos });
    }
    run = [];
  };
  for (const t of ts) {
    if (run.length && t - run[run.length - 1]! !== BAR) flush();
    run.push(t);
  }
  flush();
}
calls.sort((a, b) => a.t - b.t);
const t0 = calls[0]!.t, t1 = calls[calls.length - 1]!.t, months = (t1 - t0) / (30.44 * 864e5);
const day = (t: number) => new Date(t).toISOString().slice(0, 10);
console.log(`${calls.length} fade setups ${day(t0)} → ${day(t1)} (${months.toFixed(1)} months), OKX 5m. Stake $${stake} at 1.85x.`);
console.log(`(One position per coin at a time; top of range = pos ≥ ${TOP_OF_RANGE.minPos} of the 24h band.)\n`);

const units = (g: Call[]) => g.reduce((s, c) => s + (c.won ? 0.85 : -1), 0);
const row = (label: string, g: Call[]) => {
  const n = g.length, w = g.filter((c) => c.won).length, u = units(g);
  const mid = (t0 + t1) / 2, a = g.filter((c) => c.t < mid), b = g.filter((c) => c.t >= mid);
  const pct = (x: Call[]) => (x.length ? `${((x.filter((c) => c.won).length / x.length) * 100).toFixed(1)}%` : "—");
  // Worst drawdown in stakes, walking the calls in order.
  let eq = 0, peak = 0, dd = 0;
  for (const c of g) { eq += c.won ? 0.85 : -1; peak = Math.max(peak, eq); dd = Math.min(dd, eq - peak); }
  console.log(
    `${label.padEnd(34)} n=${String(n).padStart(4)} (${(n / months).toFixed(0).padStart(3)}/mo)  win ${((w / n) * 100).toFixed(1)}% (floor ${(wilsonLower(w, n) * 100).toFixed(1)}%)  ` +
      `${u >= 0 ? "+" : ""}${u.toFixed(1)} stakes = ${u >= 0 ? "+" : "−"}$${Math.abs(u * stake).toFixed(0)} (${((u * stake) / months >= 0 ? "+" : "−")}$${Math.abs((u * stake) / months).toFixed(0)}/mo)  ` +
      `worst drawdown ${dd.toFixed(1)} stakes  halves ${pct(a)} / ${pct(b)}`
  );
};
const weak = (c: Call) => c.lead < 0.0167;
for (const [title, f] of [["BTC + ETH (the alerts)", (_: Call) => true], ["BTC only (the executor)", (c: Call) => c.sym === "BTCUSDT"]] as const) {
  const g = calls.filter(f);
  console.log(title);
  row("  every call (before Dec 30)", g);
  row("  CURRENT: skip top of range", g.filter((c) => !c.top));
  row("  skip weak CORE only", g.filter((c) => !weak(c)));
  row("  skip both", g.filter((c) => !c.top && !weak(c)));
  row("    the top-of-range calls alone", g.filter((c) => c.top));
  row("    the weak-CORE calls alone", g.filter(weak));
  console.log("");
}

// Month by month: the alerts as set now (BTC+ETH, skip top of range) at PRDT's 1.85x, and
// the executor as set now (BTC only, skip both) at Speed Markets' 1.76x.
const month = (t: number) => new Date(t).toISOString().slice(0, 7);
const alerts = calls.filter((c) => !c.top);
const exec = calls.filter((c) => c.sym === "BTCUSDT" && !c.top && !weak(c));
const months_ = [...new Set(calls.map((c) => month(c.t)))].sort();
const m = (g: Call[], mo: string, pay: number) => {
  const x = g.filter((c) => month(c.t) === mo), w = x.filter((c) => c.won).length;
  return { n: x.length, w, u: w * (pay - 1) - (x.length - w) };
};
console.log("Month     | alerts (BTC+ETH, skip top) @1.85x      | executor (BTC, both skips) @1.76x");
let la = 0, le = 0;
for (const mo of months_) {
  const a = m(alerts, mo, 1.85), e = m(exec, mo, 1.76);
  if (a.u < 0) la++;
  if (e.u < 0) le++;
  const f = (r: { n: number; w: number; u: number }) =>
    `n=${String(r.n).padStart(3)} ${r.n ? ((r.w / r.n) * 100).toFixed(0).padStart(3) : "  —"}%  ${r.u >= 0 ? "+" : "−"}$${Math.abs(r.u * stake).toFixed(0).padStart(3)}${r.u < 0 ? " ✗" : "  "}`;
  console.log(`${mo}   | ${f(a).padEnd(38)} | ${f(e)}`);
}
console.log(`\nLosing months: alerts ${la} of ${months_.length} · executor ${le} of ${months_.length} (first and last months are partial).`);
