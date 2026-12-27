// Fade vol / sentiment gauges — research only (no watcher, alert, workflow or default changes).
//
// Question: does a crypto volatility index or a short-horizon sentiment gauge separate the
// 30m fade's winning calls from its losing ones well enough to lift the win rate toward 70%?
//
// Calls: findFadeEvents(DEFAULT_FADE_PARAMS) on OKX 5m bars (lead COREUSDT, targets BTCUSDT
// and ETHUSDT), the same calls as the `fade` backtest. Every feature is read strictly from
// data published before the call's entry (the signal bar's close).
//
// Method, per feature: split the calls that have the feature into terciles and a bottom/top
// 20%, with the cut points taken from the FIRST calendar half of that feature's coverage
// only; the second half is out-of-sample. The "picked" cell is the one with the best
// first-half win rate (≥30 first-half calls); its second half is the OOS score. Permutation
// tests (10,000 shuffles) ask whether the win-rate spread across the cells beats random
// relabelling, in each half. A best two-feature combo is picked on the first half and scored
// on the second. Live: reports/fade-journal-rebuilt.jsonl (286 alerts), scored from the
// alert price to the last 1m close ≤ settleAt, with the first-half cuts applied.
//
// Usage (after scripts/alt-basket-fetch.ts and scripts/fade-vol-sentiment-fetch.ts):
//   FEED_SOURCE=okx npx tsx scripts/fade-vol-sentiment.ts --days 540 --cache <dir> \
//     [--end 2026-12-27T00:00:00Z] [--out reports/fade-vol-sentiment-2026-12-27.txt]

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Candle } from "../src/feed/binance.js";
import { DEFAULT_FADE_PARAMS, findFadeEvents } from "../src/analysis/fade.js";
import { alignSeries } from "../src/analysis/leadLag.js";
import { cellOf, evPerCall, nOneSample, nTwoSample, percentileRank, permutationP, quantile, realizedVol, type Cell } from "../src/analysis/fadeGauges.js";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1] ?? "");
const days = Number(args.get("days") ?? 540);
const cacheDir = args.get("cache") ?? "/tmp/fade-vol-cache";
const end = Date.parse(args.get("end") ?? "2026-12-27T00:00:00Z");
const outPath = args.get("out") ?? "reports/fade-vol-sentiment-2026-12-27.txt";
const SHUFFLES = Number(args.get("shuffles") ?? 10_000);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const MONTH = 30.44 * DAY;
const BE = [
  { label: "1.9x", p: 1 / 1.9 },
  { label: "PRDT 1.85x", p: 1 / 1.85 },
  { label: "Speed after fees", p: 0.567 },
];
const TARGETS = ["BTCUSDT", "ETHUSDT"] as const;
type Target = (typeof TARGETS)[number];
const CUR: Record<Target, "BTC" | "ETH"> = { BTCUSDT: "BTC", ETHUSDT: "ETH" };

const readJson = <T>(f: string): T | null => (existsSync(join(cacheDir, f)) ? (JSON.parse(readFileSync(join(cacheDir, f), "utf8")) as T) : null);
const fetchLog = readJson<Record<string, string>>("fetch-log.json") ?? {};
const bars = (s: string): Candle[] => readJson<Candle[]>(`${s}-5m-${days}d-${end}.json`)!;

/** Index of the last element with key(x) ≤ v, or -1. */
function lastLE<T>(xs: readonly T[], key: (x: T) => number, v: number): number {
  let lo = 0;
  let hi = xs.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (key(xs[m]!) <= v) {
      ans = m;
      lo = m + 1;
    } else hi = m - 1;
  }
  return ans;
}

// ───────── calls ─────────
interface Call {
  source: "backtest" | "live";
  target: Target;
  t: number; // entry boundary (ms, minute-rounded)
  won: boolean;
  f: Record<string, number>;
}
const core = bars("COREUSDT");
const aligned: Record<Target, Candle[]> = {} as Record<Target, Candle[]>;
const calls: Call[] = [];
for (const target of TARGETS) {
  const { lead, btc: tgt } = alignSeries(core, bars(target));
  aligned[target] = tgt;
  for (const e of findFadeEvents(lead, tgt, DEFAULT_FADE_PARAMS)) {
    calls.push({ source: "backtest", target, t: Math.round(e.time / MIN) * MIN, won: e.won, f: { coreDrop: -e.leadPct * 100, ownDrop: -e.ownPct * 100 } });
  }
}

// Live journal, scored like fadewatch --report: alert price → last 1m close ≤ settleAt.
interface LiveRow { ts: number; symbol: Target; bet: "UP" | "DOWN"; barClose: number; alertPrice: number; settleAt: number; leadPct: number; ownPct: number }
const liveRows = readFileSync("reports/fade-journal-rebuilt.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l) as LiveRow);
const liveInfo: string[] = [];
for (const target of TARGETS) {
  const m1 = readJson<Candle[]>(`${target}-1m-live.json`);
  if (!m1) {
    liveInfo.push(`${target}: no 1m bars (${fetchLog[`${target}-1m-live.json`] ?? "not fetched"}) — live calls not scored`);
    continue;
  }
  const closes = [...m1].sort((a, b) => a.openTime - b.openTime);
  let scored = 0;
  for (const r of liveRows.filter((x) => x.symbol === target)) {
    const k = lastLE(closes, (c) => c.openTime + MIN, r.settleAt);
    if (k < 0 || closes[k]!.openTime + MIN < r.settleAt - 2 * MIN) continue;
    const px = closes[k]!.close;
    const won = r.bet === "UP" ? px > r.alertPrice : px < r.alertPrice;
    calls.push({ source: "live", target, t: Math.round(r.barClose / MIN) * MIN, won, f: { coreDrop: -r.leadPct * 100, ownDrop: -r.ownPct * 100 } });
    scored++;
  }
  liveInfo.push(`${target}: ${scored} live alerts scored on OKX 1m closes`);
}

// ───────── features ─────────
interface FeatureDef { key: string; label: string; source: string }
const FEATURES: FeatureDef[] = [];
const def = (key: string, label: string, source: string): void => void FEATURES.push({ key, label, source });

// Baseline: the fade's own context.
def("rv1h", "realized vol 1h (ann. %)", "baseline");
def("rv24h", "realized vol 24h (ann. %)", "baseline");
def("coreDrop", "CORE 30m drop %", "baseline");
def("ownDrop", "own 30m drop %", "baseline");
for (const c of calls) {
  const tgt = aligned[c.target];
  const i = lastLE(tgt, (b) => b.closeTime + 1, c.t);
  if (i < 0) continue;
  if (i >= 12) c.f.rv1h = realizedVol(tgt.slice(i - 12, i + 1).map((b) => b.close));
  if (i >= 288) c.f.rv24h = realizedVol(tgt.slice(i - 288, i + 1).map((b) => b.close));
}

// Deribit implied-vol proxy (DVOL stand-in).
def("iv", "IV proxy level (ATM 5–60d)", "deribit");
def("ivPct30", "IV proxy 30d percentile", "deribit");
def("ivChg1h", "IV proxy change 1h (vol pts)", "deribit");
def("ivChg24h", "IV proxy change 24h (vol pts)", "deribit");
def("ivMinusRv", "IV proxy − 24h realized vol", "deribit");
const ivInfo: string[] = [];
for (const target of TARGETS) {
  const cur = CUR[target];
  const raw = readJson<Record<string, { iv: number | null; n: number; trades: number }>>(`deribit-iv-${cur}.json`);
  if (!raw) {
    ivInfo.push(`${cur}: not fetched (${fetchLog[`deribit-iv-${cur}.json`] ?? "no cache"})`);
    continue;
  }
  const iv = new Map<number, number>();
  for (const [k, v] of Object.entries(raw)) if (v.iv !== null) iv.set(Number(k), v.iv);
  const grid = [...iv.entries()].filter(([t]) => t % (4 * HOUR) === 0).sort((a, b) => a[0] - b[0]);
  const ts = [...iv.keys()].sort((a, b) => a - b);
  ivInfo.push(
    `${cur}: ${Object.keys(raw).length} hourly windows fetched, ${iv.size} with ≥3 qualifying trades; ${ts.length ? `${new Date(ts[0]!).toISOString().slice(0, 10)} → ${new Date(ts[ts.length - 1]!).toISOString().slice(0, 10)}` : "none"}`
  );
  for (const c of calls.filter((x) => x.target === target)) {
    const v = iv.get(c.t);
    if (v === undefined) continue;
    c.f.iv = v;
    const a = lastLE(grid, (g) => g[0], c.t - 30 * DAY);
    const b = lastLE(grid, (g) => g[0], c.t);
    const win = grid.slice(a + 1, b + 1).map((g) => g[1]);
    if (win.length >= 60) c.f.ivPct30 = percentileRank([...win, v], v);
    const h1 = iv.get(c.t - HOUR);
    if (h1 !== undefined) c.f.ivChg1h = v - h1;
    const d1 = iv.get(c.t - DAY);
    if (d1 !== undefined) c.f.ivChg24h = v - d1;
    if (c.f.rv24h !== undefined) c.f.ivMinusRv = v - c.f.rv24h;
  }
}

// Gate contract_stats (5m, 180 days). A row is used only from its time + 5m.
def("gTaker30", "Gate taker long/short size, last 30m", "gate");
def("gTakerChg", "Gate taker ratio change vs prior 30m", "gate");
def("gLsr", "Gate account long/short ratio", "gate");
def("gLsrChg60", "Gate account L/S change 60m", "gate");
def("gOiChg1h", "Gate OI change 1h %", "gate");
def("gLongLiq30", "Gate long liquidations 30m (USD)", "gate");
def("gFunding", "Gate funding rate (last settled, bp)", "gate");
interface GateRow { time: number; lsr_account: number; open_interest: number; long_taker_size: number; short_taker_size: number; long_liq_usd: number }
const gateInfo: string[] = [];
for (const target of TARGETS) {
  const c0 = target === "BTCUSDT" ? "BTC_USDT" : "ETH_USDT";
  const rows = readJson<GateRow[]>(`gate-stats-${c0}-5m.json`);
  const fund = readJson<{ t: number; r: string }[]>(`gate-funding-${c0}.json`);
  gateInfo.push(`${c0}: stats ${fetchLog[`gate-stats-${c0}-5m.json`] ?? "not fetched"}; funding ${fetchLog[`gate-funding-${c0}.json`] ?? "not fetched"}`);
  for (const c of calls.filter((x) => x.target === target)) {
    if (rows && rows.length) {
      const k = lastLE(rows, (r) => r.time * 1000 + 5 * MIN, c.t);
      if (k >= 12 && rows[k]!.time * 1000 + 5 * MIN > c.t - 10 * MIN && rows[k - 12]!.time * 1000 >= rows[k]!.time * 1000 - 65 * MIN) {
        const sum = (a: number, b: number, f: (r: GateRow) => number): number => rows.slice(a, b).reduce((s, r) => s + f(r), 0);
        const ratio = (a: number, b: number): number => sum(a, b, (r) => r.long_taker_size) / Math.max(1, sum(a, b, (r) => r.short_taker_size));
        c.f.gTaker30 = ratio(k - 5, k + 1);
        c.f.gTakerChg = c.f.gTaker30 - ratio(k - 11, k - 5);
        c.f.gLsr = rows[k]!.lsr_account;
        c.f.gLsrChg60 = rows[k]!.lsr_account - rows[k - 12]!.lsr_account;
        c.f.gOiChg1h = (rows[k]!.open_interest / rows[k - 12]!.open_interest - 1) * 100;
        c.f.gLongLiq30 = sum(k - 5, k + 1, (r) => r.long_liq_usd);
      }
      // Cross-check only (not a tested feature): Gate OI change over the last two CLOSED
      // clock hours, the same alignment the OKX 1H series has.
      const H = Math.floor(c.t / HOUR) * HOUR;
      const a = lastLE(rows, (r) => r.time * 1000 + 5 * MIN, H);
      const b = lastLE(rows, (r) => r.time * 1000 + 5 * MIN, H - HOUR);
      if (a >= 0 && b >= 0 && rows[a]!.time * 1000 + 5 * MIN === H && rows[b]!.time * 1000 + 5 * MIN === H - HOUR)
        c.f.xGOiHr = (rows[a]!.open_interest / rows[b]!.open_interest - 1) * 100;
    }
    if (fund && fund.length) {
      const k = lastLE(fund, (r) => r.t * 1000, c.t);
      if (k >= 0 && fund[k]!.t * 1000 > c.t - 9 * HOUR) c.f.gFunding = Number(fund[k]!.r) * 1e4;
    }
  }
}

// OKX rubik 1H (60 days) and funding history (~96 days). A 1H row (stamped at its start)
// is used only once the hour has closed.
def("okTaker1h", "OKX taker buy/sell, last closed 1h", "okx1h");
def("okTakerChg", "OKX taker buy/sell change vs prior 1h", "okx1h");
def("okLsr", "OKX account long/short ratio (1h)", "okx1h");
def("okLsrChg", "OKX account L/S change 1h", "okx1h");
def("okOiChg1h", "OKX OI change 1h %", "okx1h");
def("okFunding", "OKX funding rate (last settled, bp)", "okxfund");
const okxInfo: string[] = [];
for (const target of TARGETS) {
  const inst = target === "BTCUSDT" ? "BTC-USDT-SWAP" : "ETH-USDT-SWAP";
  const oi = readJson<string[][]>(`okx-oi-${inst}-1H.json`);
  const tk = readJson<string[][]>(`okx-taker-${inst}-1H.json`);
  const ls = readJson<string[][]>(`okx-lsr-${inst}-1H.json`);
  const fu = readJson<{ fundingTime: string; fundingRate: string }[]>(`okx-funding-${inst}.json`);
  for (const p of ["5m", "1H"]) for (const n of ["oi", "taker", "lsr"]) okxInfo.push(`${inst} ${n} ${p}: ${fetchLog[`okx-${n}-${inst}-${p}.json`] ?? "not fetched"}`);
  okxInfo.push(`${inst} funding: ${fetchLog[`okx-funding-${inst}.json`] ?? "not fetched"}`);
  const at = (rows: string[][] | null, t: number): number => (rows ? lastLE(rows, (r) => Number(r[0]) + HOUR, t) : -1);
  for (const c of calls.filter((x) => x.target === target)) {
    const a = at(tk, c.t);
    if (a >= 1 && Number(tk![a]![0]) + HOUR > c.t - HOUR) {
      const r = (k: number): number => Number(tk![k]![2]) / Math.max(1e-9, Number(tk![k]![1]));
      c.f.okTaker1h = r(a);
      c.f.okTakerChg = r(a) - r(a - 1);
    }
    const b = at(ls, c.t);
    if (b >= 1 && Number(ls![b]![0]) + HOUR > c.t - HOUR) {
      c.f.okLsr = Number(ls![b]![1]);
      c.f.okLsrChg = Number(ls![b]![1]) - Number(ls![b - 1]![1]);
    }
    const o = at(oi, c.t);
    if (o >= 1 && Number(oi![o]![0]) + HOUR > c.t - HOUR) c.f.okOiChg1h = (Number(oi![o]![1]) / Number(oi![o - 1]![1]) - 1) * 100;
    if (fu && fu.length) {
      const k = lastLE(fu, (r) => Number(r.fundingTime), c.t);
      if (k >= 0 && Number(fu[k]!.fundingTime) > c.t - 9 * HOUR) c.f.okFunding = Number(fu[k]!.fundingRate) * 1e4;
    }
  }
}
// OKX rubik 5m: count the calls it could cover.
const ok5 = readJson<string[][]>("okx-taker-BTC-USDT-SWAP-5m.json");
const ok5From = ok5 && ok5.length ? Number(ok5[0]![0]) : Infinity;
const ok5Calls = calls.filter((c) => c.t >= ok5From + 5 * MIN);

// ───────── per-feature splits ─────────
const bt = calls.filter((c) => c.source === "backtest");
const live = calls.filter((c) => c.source === "live");
const pct = (x: number, d = 1): string => (Number.isFinite(x) ? `${(x * 100).toFixed(d)}%` : "—");
const iso = (t: number): string => new Date(t).toISOString().slice(0, 10);
const short = (c: Cell): string => (c.n === 0 ? "—" : `${pct(c.win, 0)} (${c.n})`);
const marks = (c: Cell): string => BE.map((b) => (c.n === 0 ? "·" : c.floor > b.p ? "▲" : c.win > b.p ? "+" : "·")).join("");
const fmtNum = (x: number): string => (Math.abs(x) >= 1000 ? x.toExponential(2) : Math.abs(x) >= 10 ? x.toFixed(1) : Math.abs(x) >= 0.1 ? x.toFixed(3) : x.toPrecision(3));

const CELLS = ["T1 low", "T2 mid", "T3 high", "bottom 20%", "top 20%"] as const;
type CellName = (typeof CELLS)[number];
interface Split {
  feat: FeatureDef;
  xs: Call[];
  from: number;
  to: number;
  mid: number;
  cuts: { q33: number; q67: number; q20: number; q80: number };
  inCell: (c: Call, cell: CellName) => boolean;
  rows: { cell: CellName; all: Cell; h1: Cell; h2: Cell; thirds: Cell[]; perMonth: number; perMonthH2: number }[];
  pTerH1: number;
  pTerH2: number;
  pTailH1: number;
  pTailH2: number;
  picked: CellName | null;
  live: { cell: Cell; rest: Cell; all: Cell } | null;
}
function cellsFor(xs: Call[], from: number, to: number, pred: (c: Call) => boolean): { all: Cell; h1: Cell; h2: Cell; thirds: Cell[] } {
  const mid = from + (to - from) / 2;
  const k = xs.filter(pred);
  const third = (to - from) / 3;
  return {
    all: cellOf(k.map((c) => c.won)),
    h1: cellOf(k.filter((c) => c.t < mid).map((c) => c.won)),
    h2: cellOf(k.filter((c) => c.t >= mid).map((c) => c.won)),
    thirds: [0, 1, 2].map((j) => cellOf(k.filter((c) => c.t >= from + j * third && (j === 2 ? c.t <= to : c.t < from + (j + 1) * third)).map((c) => c.won))),
  };
}
function splitFeature(feat: FeatureDef, seed: number): Split | null {
  const xs = bt.filter((c) => Number.isFinite(c.f[feat.key])).sort((a, b) => a.t - b.t);
  if (xs.length < 60) return null;
  const from = xs[0]!.t;
  const to = xs[xs.length - 1]!.t;
  const mid = from + (to - from) / 2;
  const h1v = xs.filter((c) => c.t < mid).map((c) => c.f[feat.key]!);
  const cuts = { q33: quantile(h1v, 1 / 3), q67: quantile(h1v, 2 / 3), q20: quantile(h1v, 0.2), q80: quantile(h1v, 0.8) };
  const inCell = (c: Call, cell: CellName): boolean => {
    const v = c.f[feat.key];
    if (!Number.isFinite(v)) return false;
    switch (cell) {
      case "T1 low": return v! <= cuts.q33;
      case "T2 mid": return v! > cuts.q33 && v! <= cuts.q67;
      case "T3 high": return v! > cuts.q67;
      case "bottom 20%": return v! <= cuts.q20;
      case "top 20%": return v! > cuts.q80;
    }
  };
  const months = (to - from) / MONTH;
  const rows = CELLS.map((cell) => {
    const r = cellsFor(xs, from, to, (c) => inCell(c, cell));
    return { cell, ...r, perMonth: r.all.n / months, perMonthH2: r.h2.n / (months / 2) };
  });
  const ter = (c: Call): number => (inCell(c, "T1 low") ? 0 : inCell(c, "T2 mid") ? 1 : 2);
  const tail = (c: Call): number => (inCell(c, "bottom 20%") ? 0 : inCell(c, "top 20%") ? 1 : -1);
  const H1 = xs.filter((c) => c.t < mid);
  const H2 = xs.filter((c) => c.t >= mid);
  const perm = (set: Call[], g: (c: Call) => number, groups: number, s: number): number =>
    permutationP(set.map((c) => c.won), set.map(g), groups, SHUFFLES, s).p;
  let picked: CellName | null = null;
  let best = -1;
  for (const r of rows) if (r.h1.n >= 30 && r.h1.win > best) (best = r.h1.win), (picked = r.cell);
  const lv = live.filter((c) => Number.isFinite(c.f[feat.key]));
  const liveRes =
    picked && lv.length
      ? { cell: cellOf(lv.filter((c) => inCell(c, picked!)).map((c) => c.won)), rest: cellOf(lv.filter((c) => !inCell(c, picked!)).map((c) => c.won)), all: cellOf(lv.map((c) => c.won)) }
      : null;
  return {
    feat, xs, from, to, mid, cuts, inCell, rows,
    pTerH1: perm(H1, ter, 3, seed), pTerH2: perm(H2, ter, 3, seed + 1),
    pTailH1: perm(H1, tail, 2, seed + 2), pTailH2: perm(H2, tail, 2, seed + 3),
    picked, live: liveRes,
  };
}

console.error(`[study] ${bt.length} backtest calls, ${live.length} live; running ${FEATURES.length} features × 4 permutation tests × ${SHUFFLES} shuffles…`);
const splits: Split[] = [];
const missing: string[] = [];
FEATURES.forEach((f, k) => {
  const s = splitFeature(f, 1000 + k * 10);
  if (s) splits.push(s);
  else missing.push(`${f.key} (${f.label}): ${bt.filter((c) => Number.isFinite(c.f[f.key])).length} backtest calls with a value — too few to split`);
});

// ───────── two-feature combos (picked on first half only) ─────────
interface Combo { a: Split; ca: CellName; b: Split; cb: CellName; h1: Cell; h2: Cell; all: Cell; perMonthH2: number; live: Cell }
function bestCombo(group: Split[], minH1: number): { best: Combo | null; tested: number } {
  let best: Combo | null = null;
  let tested = 0;
  for (let i = 0; i < group.length; i++)
    for (let j = i + 1; j < group.length; j++) {
      const A = group[i]!;
      const B = group[j]!;
      const xs = bt.filter((c) => Number.isFinite(c.f[A.feat.key]) && Number.isFinite(c.f[B.feat.key])).sort((x, y) => x.t - y.t);
      if (xs.length < 100) continue;
      const from = xs[0]!.t;
      const to = xs[xs.length - 1]!.t;
      const mid = from + (to - from) / 2;
      for (const ca of CELLS)
        for (const cb of CELLS) {
          tested++;
          const k = xs.filter((c) => A.inCell(c, ca) && B.inCell(c, cb));
          const h1 = cellOf(k.filter((c) => c.t < mid).map((c) => c.won));
          if (h1.n < minH1) continue;
          if (!best || h1.win > best.h1.win) {
            const h2c = k.filter((c) => c.t >= mid);
            best = {
              a: A, ca, b: B, cb, h1,
              h2: cellOf(h2c.map((c) => c.won)),
              all: cellOf(k.map((c) => c.won)),
              perMonthH2: h2c.length / ((to - mid) / MONTH),
              live: cellOf(live.filter((c) => A.inCell(c, ca) && B.inCell(c, cb)).map((c) => c.won)),
            };
          }
        }
    }
  return { best, tested };
}
const groupFull = splits.filter((s) => s.feat.source === "baseline" || s.feat.source === "deribit");
const groupGate = splits.filter((s) => s.feat.source === "baseline" || s.feat.source === "deribit" || s.feat.source === "gate");
const comboFull = bestCombo(groupFull, 40);
const comboGate = bestCombo(groupGate, 25);

// ───────── baseline numbers ─────────
const btFrom = Math.min(...bt.map((c) => c.t));
const btTo = Math.max(...bt.map((c) => c.t));
const baseAll = cellsFor(bt, btFrom, btTo, () => true);
const btMonths = (btTo - btFrom) / MONTH;
const baseLive = cellOf(live.map((c) => c.won));
// Overlap: live alerts that the backtest also called (same asset, same entry bar).
const btKey = new Set(bt.map((c) => `${c.target}:${c.t}`));
const overlap = live.filter((c) => btKey.has(`${c.target}:${c.t}`)).length;
const liveFrom = live.length ? Math.min(...live.map((c) => c.t)) : NaN;
const liveTo = live.length ? Math.max(...live.map((c) => c.t)) : NaN;
const btInLive = bt.filter((c) => c.t >= liveFrom && c.t <= liveTo);

// ───────── report ─────────
const L: string[] = [];
const say = (s = ""): void => void L.push(s);
const totalCells = splits.length * CELLS.length;
const totalPerm = splits.length * 4;
const ev = (w: number): number => evPerCall(w, 1.85);
const evMonth = (w: number, perMonth: number): number => ev(w) * perMonth;

say("FADE CALL × VOLATILITY / SENTIMENT GAUGES — research only (no alert, watcher, workflow or default changed; no trades)");
say(`Generated by scripts/fade-vol-sentiment.ts · ${new Date().toISOString().slice(0, 16)}Z`);
say(`Fade call = DEFAULT_FADE_PARAMS: CORE ≥1.5% and BTC/ETH ≥0.15% down over 30m → bet UP for 30m (flat loses). OKX 5m, ${days}d, ${iso(btFrom)} → ${iso(btTo)}.`);
say(`Backtest calls: ${bt.length} (BTC ${bt.filter((c) => c.target === "BTCUSDT").length}, ETH ${bt.filter((c) => c.target === "ETHUSDT").length}), win ${pct(baseAll.all.win)} floor ${pct(baseAll.all.floor)}, ${(bt.length / btMonths).toFixed(1)} calls/month. Halves ${short(baseAll.h1)} / ${short(baseAll.h2)}; thirds ${baseAll.thirds.map(short).join(" ")}.`);
say(`Live: reports/fade-journal-rebuilt.jsonl, ${live.length} of 286 rows scored (309 alerts were sent; the other 23 are not in any journal readable here). Live win ${pct(baseLive.win)} floor ${pct(baseLive.floor)}.`);
say(`Breakevens: 52.6% (1.9x) · 54.1% (PRDT 1.85x) · 56.7% (Speed after fees). Marks (1.9/1.85/Speed): ▲ Wilson floor above, + point estimate above, · below.`);
say("Each feature's cuts come from the FIRST calendar half of its own coverage; H2 = out-of-sample. \"picked\" = best H1 cell (≥30 H1 calls).");
say("");
say("SUMMARY — one line per feature: the picked cell, scored out-of-sample (H2), next to the unfiltered fade in the same H2 window");
say("feature                                 cover   n(H2) | picked cell  H1 win (n)   | H2 OOS win (n)  floor   marks | H2 all calls | kept | perm p terc H1/H2 · tails H1/H2 | live picked vs rest");
for (const s of splits) {
  const r = s.rows.find((x) => x.cell === s.picked);
  const h2all = cellOf(s.xs.filter((c) => c.t >= s.mid).map((c) => c.won));
  const kept = r ? r.h2.n / Math.max(1, h2all.n) : NaN;
  const lv = s.live ? `${short(s.live.cell)} vs ${short(s.live.rest)}` : "—";
  say(
    `${s.feat.label.padEnd(39)} ${String(Math.round((s.to - s.from) / DAY)).padStart(4)}d ${String(h2all.n).padStart(6)} | ${(s.picked ?? "—").padEnd(11)} ${r ? short(r.h1).padStart(11) : "—"}  | ${r ? short(r.h2).padStart(11) : "—"}  ${r ? pct(r.h2.floor).padStart(6) : ""}   ${r ? marks(r.h2) : "   "} | ${short(h2all).padStart(11)}  | ${pct(kept, 0).padStart(4)} | ${s.pTerH1.toFixed(3)}/${s.pTerH2.toFixed(3)} · ${s.pTailH1.toFixed(3)}/${s.pTailH2.toFixed(3)} | ${lv}`
  );
}
for (const m of missing) say(`  not split: ${m}`);
say("");
const comboLine = (name: string, cb: { best: Combo | null; tested: number }): void => {
  const b = cb.best;
  if (!b) return void say(`${name}: no combo with enough first-half calls (${cb.tested} tested)`);
  say(
    `${name}: ${b.a.feat.key} ${b.ca} & ${b.b.feat.key} ${b.cb} — H1 ${short(b.h1)} → H2 OOS ${short(b.h2)} floor ${pct(b.h2.floor)} ${marks(b.h2)} · ${b.perMonthH2.toFixed(1)} calls/month · live ${short(b.live)}  (best of ${cb.tested} combo cells)`
  );
};
comboLine("Best 2-feature combo, 540d set (baseline + IV proxy)", comboFull);
comboLine("Best 2-feature combo, 180d set (+ Gate gauges)     ", comboGate);
say("");

// 70% target.
say("THE 70% TARGET");
const allOos: { name: string; c: Cell; kept: number; perMonth: number; h2all: Cell; h2PerMonth: number }[] = [];
for (const s of splits) {
  const h2all = cellOf(s.xs.filter((c) => c.t >= s.mid).map((c) => c.won));
  const months2 = (s.to - s.mid) / MONTH;
  for (const r of s.rows) allOos.push({ name: `${s.feat.key} ${r.cell}`, c: r.h2, kept: r.h2.n / Math.max(1, h2all.n), perMonth: r.h2.n / months2, h2all, h2PerMonth: h2all.n / months2 });
}
const hit70 = allOos.filter((o) => o.c.n >= 20 && o.c.win >= 0.7);
const pickedHit = splits.filter((s) => {
  const r = s.rows.find((x) => x.cell === s.picked);
  return r && r.h2.win >= 0.7;
});
say(`- Picked cells (chosen on H1) reaching ≥70% out-of-sample: ${pickedHit.length ? pickedHit.map((s) => s.feat.key).join(", ") : "none"}.`);
say(`- Any of the ${allOos.length} single-feature cells with ≥70% in H2 (n≥20, i.e. even un-picked, which is hindsight): ${hit70.length ? "" : "none"}`);
for (const o of hit70) say(`    ${o.name}: H2 ${short(o.c)} floor ${pct(o.c.floor)}, keeps ${pct(o.kept, 0)} of H2 calls (${o.perMonth.toFixed(1)}/month)`);
for (const [nm, cb] of [["540d combo", comboFull], ["180d combo", comboGate]] as const)
  if (cb.best) say(`- ${nm}: H2 ${short(cb.best.h2)} floor ${pct(cb.best.h2.floor)} ${cb.best.h2.win >= 0.7 ? "(≥70%)" : "(below 70%)"}.`);
const best2 = [...allOos].filter((o) => o.c.n >= 30).sort((a, b) => b.c.win - a.c.win)[0];
if (best2) say(`- Highest H2 cell with n≥30 (hindsight, after ${allOos.length} looks): ${best2.name} ${short(best2.c)} floor ${pct(best2.c.floor)}.`);
say(`- Calls needed to tell 70% from 60%: one filtered sample against a known 60% — ${nOneSample(0.6, 0.7)} (two-sided α 0.05, power 80%), ${nOneSample(0.6, 0.7, 0.05, 0.8, false)} one-sided;`);
say(`  filtered vs unfiltered, both estimated — ${nTwoSample(0.6, 0.7)} calls in EACH group. Telling 65% from 60%: ${nOneSample(0.6, 0.65)} one-sample, ${nTwoSample(0.6, 0.65)} per group.`);
say("");
say("PROFIT PER MONTH at 1.85x, 1-unit stakes, out-of-sample (H2) win rate × H2 calls/month:");
say("  EV per call = 0.85·win − (1 − win); breakeven 54.1%.");
{
  const h2 = cellOf(bt.filter((c) => c.t >= btFrom + (btTo - btFrom) / 2).map((c) => c.won));
  const pm = h2.n / ((btTo - btFrom) / 2 / MONTH);
  say(`  unfiltered fade (540d H2): win ${pct(h2.win)} × ${pm.toFixed(1)} calls/month → ${evMonth(h2.win, pm).toFixed(2)} units/month (${ev(h2.win).toFixed(3)}/call)`);
  say(`  at the same call rate, 60% → ${evMonth(0.6, pm).toFixed(2)}/month; a 70% filter keeping k% of calls earns ${ev(0.7).toFixed(3)}·k·${pm.toFixed(1)} — it beats unfiltered only if k > ${pct(ev(h2.win) / ev(0.7), 0)}.`);
}
for (const s of splits) {
  const r = s.rows.find((x) => x.cell === s.picked);
  if (!r) continue;
  const h2all = cellOf(s.xs.filter((c) => c.t >= s.mid).map((c) => c.won));
  const m2 = (s.to - s.mid) / MONTH;
  const f = r.h2.n ? evMonth(r.h2.win, r.h2.n / m2) : 0;
  const u = evMonth(h2all.win, h2all.n / m2);
  say(`  ${s.feat.key.padEnd(11)} picked ${r.cell.padEnd(10)} ${pct(r.h2.win).padStart(6)} × ${(r.h2.n / m2).toFixed(1).padStart(5)}/mo → ${f.toFixed(2).padStart(6)} u/mo   vs unfiltered same window ${pct(h2all.win).padStart(6)} × ${(h2all.n / m2).toFixed(1).padStart(5)}/mo → ${u.toFixed(2).padStart(6)} u/mo   ${f > u ? "filter earns more" : "filter earns less"}`);
}
for (const [nm, cb] of [["540d combo", comboFull], ["180d combo", comboGate]] as const)
  if (cb.best) say(`  ${nm.padEnd(18)} ${pct(cb.best.h2.win).padStart(6)} × ${cb.best.perMonthH2.toFixed(1).padStart(5)}/mo → ${evMonth(cb.best.h2.win, cb.best.perMonthH2).toFixed(2).padStart(6)} u/mo`);
say("");
say("MULTIPLE TESTING");
say(`  ${splits.length} features × ${CELLS.length} cells = ${totalCells} single-feature cells (each scored in H1 and H2), ${totalPerm} permutation tests,`);
say(`  plus ${comboFull.tested} + ${comboGate.tested} two-feature combo cells. At p<0.05, ~${(totalPerm * 0.05).toFixed(1)} of the ${totalPerm} permutation tests would pass by chance alone;`);
say(`  Bonferroni for ${totalPerm} tests needs p < ${(0.05 / totalPerm).toFixed(4)}. Permutation p < 0.05 in H1: ${splits.flatMap((s) => [s.pTerH1, s.pTailH1]).filter((p) => p < 0.05).length}; in H2 (OOS): ${splits.flatMap((s) => [s.pTerH2, s.pTailH2]).filter((p) => p < 0.05).length}; Bonferroni-significant: ${splits.flatMap((s) => [s.pTerH1, s.pTailH1, s.pTerH2, s.pTailH2]).filter((p) => p < 0.05 / totalPerm).length}.`);
say("  Calls on BTC and ETH often fire on the same bar (one CORE dump), so the pooled calls are not independent;");
say("  the shuffles treat them as if they were, which makes the p-values somewhat too small, not too large.");
say("");
say("@@VERDICT@@");
say("");
say("════════ DETAILS ════════");
say("");
say("Sources (free, keyless). History range and resolution:");
say("  OKX 5m candles (BTC, ETH, CORE): 540d, the backtest calls.");
say("  Deribit DVOL (public/get_volatility_index_data): NOT AVAILABLE — www.deribit.com answers HTTP 400, JSON-RPC error 13025");
say("    \"method_switched_off_by_admin\" for every resolution tried (60, 3600, 1D). Only the live DVOL value (get_index_price btcdvol_usdc) works.");
say("    test.deribit.com: HTTP 403 from this session's proxy. Stand-in used instead: history.deribit.com option trades (each carries its IV):");
say("    the median IV of near-the-money (|ln K/S| ≤ 5%), 5–60-day trades among the latest ≤1000 option trades of the 60 minutes before the call.");
say("    One request per window; windows at each call, 1h and 24h before it, and a 4-hour grid for the 30-day percentile.");
for (const s of ivInfo) say(`    ${s}`);
say("    This is NOT DVOL (a 30-day constant-maturity index over the whole smile); it tracks its level and moves, with more noise.");
say("  Volmex BVIV/EVIV: not fetched. I know of no free, keyless Volmex history API (its indices are shown on its own site and on");
say("    charting platforms); I did not probe for one, so this is untested rather than refused.");
say("  OKX rubik (public/rubik/stat/contracts/...), per instrument:");
for (const s of okxInfo) say(`    ${s}`);
say(`    The 5m series reach back only ~5 days: ${ok5Calls.filter((c) => c.source === "backtest").length} backtest calls and ${ok5Calls.filter((c) => c.source === "live").length} live calls fall inside — no 5m rubik test is possible. 1H used instead (~60d).`);
say("  Gate (api.gateio.ws futures/usdt contract_stats 5m + funding_rate; the API refuses anything older than 180 days):");
for (const s of gateInfo) say(`    ${s}`);
say(`  Fear & Greed (api.alternative.me): NOT AVAILABLE — fetch log: "${fetchLog["fng.json"] ?? "not fetched"}"; the agent proxy rejected the connection to`);
say("    api.alternative.me:443 with HTTP 403 (host not allowed by this session's network settings). The regime split is therefore not run.");
say("");
say("Feature timing: every value is from data published before the call's entry. Gate 5m rows are used from their stamp + 5m; OKX 1H rows from");
say("their stamp + 1h (the last CLOSED hour, so \"change over the last 30–60m\" is, for OKX, the change between the last two closed hours).");
say("Funding = the last settled rate before the call. Realized vol = stdev of 5m log returns, annualised (%).");
say("");
say("Per-feature cells (cuts from H1 of the feature's own coverage; thirds = equal calendar thirds of that coverage):");
for (const s of splits) {
  say("");
  say(`── ${s.feat.label} [${s.feat.key}] · ${s.feat.source} · ${s.xs.length} calls ${iso(s.from)} → ${iso(s.to)} (H2 from ${iso(s.mid)})`);
  say(`   H1 cuts: q20 ${fmtNum(s.cuts.q20)} · q33 ${fmtNum(s.cuts.q33)} · q67 ${fmtNum(s.cuts.q67)} · q80 ${fmtNum(s.cuts.q80)}`);
  say(`   perm p (10k shuffles): terciles H1 ${s.pTerH1.toFixed(4)} H2 ${s.pTerH2.toFixed(4)} · bottom-vs-top 20% H1 ${s.pTailH1.toFixed(4)} H2 ${s.pTailH2.toFixed(4)}`);
  say("   cell         n    win    floor  marks | H1          H2 (OOS)    | thirds                       | calls/mo all · H2");
  for (const r of s.rows) {
    say(
      `   ${r.cell.padEnd(11)} ${String(r.all.n).padStart(4)} ${pct(r.all.win).padStart(6)} ${pct(r.all.floor).padStart(6)}  ${marks(r.all)}   | ${short(r.h1).padEnd(11)} ${short(r.h2).padEnd(11)} | ${r.thirds.map(short).join(" ").padEnd(28)} | ${r.perMonth.toFixed(1).padStart(5)} · ${r.perMonthH2.toFixed(1)}${r.cell === s.picked ? "   ← picked on H1" : ""}`
    );
  }
  if (s.live) say(`   live (${s.live.all.n} alerts with a value, win ${pct(s.live.all.win)}): picked cell ${short(s.live.cell)} floor ${pct(s.live.cell.floor)} · rest ${short(s.live.rest)}`);
  else say("   live: no live alerts with this value");
}
say("");
{
  // Cross-check of the OKX 1H OI result with Gate OI on the same closed hours and window.
  const okS = splits.find((s) => s.feat.key === "okOiChg1h");
  if (okS) {
    const xs = okS.xs.filter((c) => Number.isFinite(c.f.xGOiHr));
    const h1 = xs.filter((c) => c.t < okS.mid).map((c) => c.f.xGOiHr!);
    const q20 = quantile(h1, 0.2);
    const sel = (set: Call[]): Cell => cellOf(set.filter((c) => c.f.xGOiHr! <= q20).map((c) => c.won));
    const a = xs.map((c) => c.f.okOiChg1h!);
    const b = xs.map((c) => c.f.xGOiHr!);
    const ma = a.reduce((s, v) => s + v, 0) / a.length;
    const mb = b.reduce((s, v) => s + v, 0) / b.length;
    const cov = a.reduce((s, v, i) => s + (v - ma) * (b[i]! - mb), 0);
    const corr = cov / Math.sqrt(a.reduce((s, v) => s + (v - ma) ** 2, 0) * b.reduce((s, v) => s + (v - mb) ** 2, 0));
    const lv = live.filter((c) => Number.isFinite(c.f.xGOiHr));
    say("Cross-check — the OKX 1H OI-drop cell rebuilt from Gate OI over the SAME closed hours and the SAME 60-day window (not a new test):");
    say(`  ${xs.length} calls; correlation of OKX vs Gate closed-hour OI change ${corr.toFixed(2)}; Gate H1 q20 cut ${fmtNum(q20)}%`);
    say(`  Gate bottom 20%: H1 ${short(sel(xs.filter((c) => c.t < okS.mid)))} · H2 ${short(sel(xs.filter((c) => c.t >= okS.mid)))} · live ${short(sel(lv))}`);
    const longer = bt.filter((c) => Number.isFinite(c.f.xGOiHr) && c.t < okS.from);
    say(`  Same Gate cut (${fmtNum(q20)}%) on the ${longer.length} Gate-covered calls BEFORE the OKX window (2026-07 → 10-28): ${short(sel(longer))} floor ${pct(sel(longer).floor)}`);
  }
}
say("");
say("Live journal:");
for (const s of liveInfo) say(`  ${s}`);
say(`  Live window ${Number.isFinite(liveFrom) ? `${iso(liveFrom)} → ${iso(liveTo)}` : "—"}: it lies inside the backtest's second half (and its last third), so for the`);
say(`  540d features the live alerts are NOT independent of the H2 "out-of-sample" score. ${overlap} of ${live.length} live alerts are the same asset + entry bar`);
say(`  as a backtest call; the backtest itself has ${btInLive.length} calls in that window, win ${pct(cellOf(btInLive.map((c) => c.won)).win)}.`);
say("  For the shorter gauges (Gate 180d, OKX 1H 60d, OKX funding ~96d) the live window sits in or near their H2, so live is again not a fresh sample.");

let text = L.join("\n");
writeFileSync(outPath, text + "\n");
writeFileSync(
  join(cacheDir, "study-summary.json"),
  JSON.stringify(
    {
      base: { all: baseAll.all, h1: baseAll.h1, h2: baseAll.h2, perMonth: bt.length / btMonths, live: baseLive },
      splits: splits.map((s) => ({ key: s.feat.key, from: s.from, to: s.to, n: s.xs.length, picked: s.picked, rows: s.rows, p: [s.pTerH1, s.pTerH2, s.pTailH1, s.pTailH2], live: s.live })),
      comboFull: comboFull.best && { a: comboFull.best.a.feat.key, ca: comboFull.best.ca, b: comboFull.best.b.feat.key, cb: comboFull.best.cb, h1: comboFull.best.h1, h2: comboFull.best.h2, live: comboFull.best.live, tested: comboFull.tested },
      comboGate: comboGate.best && { a: comboGate.best.a.feat.key, ca: comboGate.best.ca, b: comboGate.best.b.feat.key, cb: comboGate.best.cb, h1: comboGate.best.h1, h2: comboGate.best.h2, live: comboGate.best.live, tested: comboGate.tested },
    },
    null,
    1
  )
);
console.error(`[study] wrote ${outPath} (verdict placeholder @@VERDICT@@ is filled from scripts/fade-vol-sentiment-verdict.txt if present)`);
const vPath = "scripts/fade-vol-sentiment-verdict.txt";
if (existsSync(vPath)) {
  text = text.replace("@@VERDICT@@", readFileSync(vPath, "utf8").trimEnd());
  writeFileSync(outPath, text + "\n");
}
