// Flip after a lost fade call — research only (no watcher, alert or default changes).
//
// Question: when a fade call (CORE and the target dump together over 30m → bet UP
// for 30m, DEFAULT_FADE_PARAMS) loses, does a DOWN follow-up entered at the lost
// call's settle win often enough to profit?
//
// Backtest: findFadeEvents on 540d of OKX 5m bars (lead COREUSDT; targets BTCUSDT,
// ETHUSDT), the same events as the `fade` backtest. The call settles on the 5m
// close 30m after entry; the follow-up enters at that close (= the 1m close at the
// settle boundary) or at the next 5m close, and settles on the close H minutes
// later (H = 15/30/60, all 5m multiples, so 5m closes score it exactly). 1m bars
// are pulled only around each call, to tell "was ahead at some point" calls from
// "never ahead" ones, and to cross-check that the 1m and 5m closes agree.
//
// Live: reports/fade-journal-rebuilt.jsonl, each call scored from its alert price
// to the last 1m close at or before settleAt (fadewatch --report's method); the
// follow-up after each live loss is scored on 1m closes.
//
// Usage:
//   FEED_SOURCE=okx npx tsx scripts/flip-after-loss.ts --days 540 --cache <dir> \
//     [--end 2026-12-27T00:00:00Z] [--out report.txt] [--verdict verdict.txt] [--json out.json]

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fetchHistory, type Candle, type Interval } from "../src/feed/binance.js";
import { DEFAULT_FADE_PARAMS, findFadeEvents } from "../src/analysis/fade.js";
import { alignSeries } from "../src/analysis/leadLag.js";
import {
  MIN,
  FLIP_VARIANTS,
  bucket,
  combined,
  followDown,
  nextFiveClose,
  sampleIndices,
  scoreUp,
  splits,
  triggers,
  wasAhead,
  type Bucket,
  type CloseAt,
  type Follow,
  type ScoredCall,
  type Variant,
} from "../src/analysis/flipAfterLoss.js";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1] ?? "");
const days = Number(args.get("days") ?? 540);
const lead = "COREUSDT";
const targets = ["BTCUSDT", "ETHUSDT"];
const cacheDir = args.get("cache") ?? "/tmp/flip-cache";
const end = Date.parse(args.get("end") ?? "2026-12-27T00:00:00Z");
const HOLDS = [15, 30, 60] as const;
const MODES = ["settle", "next5m"] as const;
type Mode = (typeof MODES)[number];
const CONTROL_N = 2000;
const SEED = 20261227;
const BREAKEVENS = [
  { label: "1.9x", p: 1 / 1.9 },
  { label: "PRDT 1.85x", p: 1 / 1.85 },
  { label: "Speed after fees", p: 0.567 },
];
mkdirSync(cacheDir, { recursive: true });

async function cached(file: string, get: () => Promise<Candle[]>): Promise<Candle[]> {
  const path = join(cacheDir, file);
  if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8")) as Candle[];
  const c = await get();
  writeFileSync(path, JSON.stringify(c));
  return c;
}
async function retry<T>(fn: () => Promise<T>, tries = 5): Promise<T> {
  for (let k = 0; ; k++) {
    try {
      return await fn();
    } catch (e) {
      if (k >= tries - 1) throw e;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** k));
    }
  }
}
const load5 = (symbol: string): Promise<Candle[]> =>
  cached(`${symbol}-5m-${days}d-${end}.json`, () => {
    console.error(`[flip] fetching ${days}d of 5m ${symbol}…`);
    return fetchHistory({ symbol, interval: "5m" as Interval, count: Math.ceil((days * 1440) / 5), endTime: end });
  });
/** 1m bars covering each [start, stop] span (boundaries), coalesced into 100-bar pulls. */
async function load1mSpans(symbol: string, tag: string, spans: readonly [number, number][]): Promise<Candle[]> {
  return cached(`${symbol}-1m-${tag}.json`, async () => {
    const sorted = [...spans].sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const s of sorted) {
      const last = merged[merged.length - 1];
      if (last && s[0] <= last[1] + MIN) last[1] = Math.max(last[1], s[1]);
      else merged.push([s[0], s[1]]);
    }
    const out = new Map<number, Candle>();
    let done = 0;
    for (const [a, b] of merged) {
      // Bars opening in [a, b - 1m] close on boundaries (a, b].
      const count = Math.round((b - a) / MIN);
      const got = await retry(() => fetchHistory({ symbol, interval: "1m", count, endTime: b - MIN }));
      for (const c of got) if (c.openTime >= a && c.openTime < b) out.set(c.openTime, c);
      if (++done % 200 === 0) console.error(`[flip] ${symbol} 1m ${tag}: ${done}/${merged.length} spans`);
    }
    return [...out.values()].sort((x, y) => x.openTime - y.openTime);
  });
}
const closeMap = (cs: readonly Candle[], barMs: number): Map<number, number> => {
  const m = new Map<number, number>();
  for (const c of cs) m.set(c.openTime + barMs, c.close);
  return m;
};

const pct = (x: number, d = 1): string => `${(x * 100).toFixed(d)}%`;
const iso = (t: number): string => new Date(t).toISOString().slice(0, 10);
const fmtB = (b: Bucket): string =>
  b.n === 0 ? "n=   0" : `n=${String(b.n).padStart(4)} win ${pct(b.win).padStart(6)} floor ${pct(b.floor).padStart(6)} avg ${pct(b.avg, 3).padStart(8)}`;
const short = (b: Bucket): string => (b.n === 0 ? "—" : `${pct(b.win, 0)} (${b.n})`);
const vsBe = (b: Bucket): string =>
  b.n === 0 ? "" : BREAKEVENS.map((be) => (b.floor > be.p ? "▲" : b.win > be.p ? "+" : "·")).join("");

// ───────────────────────── backtest ─────────────────────────
interface Row {
  source: "backtest" | "live";
  variant: Variant | "random";
  asset: string;
  hold: number;
  mode: Mode;
  all: Bucket;
  halves: Bucket[];
  thirds: Bucket[];
  pnl?: ReturnType<typeof combined>;
}
const rows: Row[] = [];
const detail: string[] = [];
const say = (s = ""): void => {
  detail.push(s);
  console.error(s);
};

const lead5 = await load5(lead);
const perAsset: Record<string, { calls: ScoredCall[]; close5: CloseAt; times: number[]; from: number; to: number }> = {};
let btFrom = Infinity;
let btTo = -Infinity;
const checks: string[] = [];

for (const target of targets) {
  const t5 = await load5(target);
  const { lead: L, btc: T } = alignSeries(lead5, t5);
  const events = findFadeEvents(L, T, DEFAULT_FADE_PARAMS);
  const c5 = closeMap(T, 5 * MIN);
  const close5: CloseAt = (b) => c5.get(b);
  const from = T[0]!.openTime;
  const to = T[T.length - 1]!.closeTime + 1;
  btFrom = Math.min(btFrom, from);
  btTo = Math.max(btTo, to);
  const boundary = (t: number): number => Math.round((t + 1) / MIN) * MIN;
  const spans = events.map((e) => [boundary(e.time), boundary(e.time) + 35 * MIN] as [number, number]);
  const m1 = await load1mSpans(target, `calls-${days}d-${end}`, spans);
  const c1 = closeMap(m1, MIN);
  const close1: CloseAt = (b) => c1.get(b);

  let wonAgree = 0;
  let pxAgree = 0;
  let pxChecked = 0;
  const calls: ScoredCall[] = [];
  for (const e of events) {
    const E = boundary(e.time);
    const entry = close5(E)!;
    const S = E + 30 * MIN;
    const settle = close5(S);
    if (settle === undefined) continue;
    const { move, won } = scoreUp(entry, settle);
    if (won === e.won) wonAgree++;
    for (const b of [E, S]) {
      const one = close1(b);
      if (one !== undefined) {
        pxChecked++;
        if (Math.abs(one / close5(b)! - 1) < 1e-9) pxAgree++;
      }
    }
    calls.push({ asset: target, time: E, entry, settleBoundary: S, settle, move, won, everAhead: wasAhead(close1, E, S, entry) });
  }
  checks.push(
    `${target}: ${events.length} fade calls ${iso(from)} → ${iso(to)}; win/loss agrees with findFadeEvents on ${wonAgree}/${calls.length}; ` +
      `1m close = 5m close at entry/settle boundaries on ${pxAgree}/${pxChecked}; ` +
      `path known on ${calls.filter((c) => c.everAhead !== null).length}/${calls.length}`
  );
  perAsset[target] = { calls, close5, times: T.map((c) => c.closeTime + 1), from, to };
}

function poolPnl(parts: readonly ReturnType<typeof combined>[]): ReturnType<typeof combined> {
  const sum = (k: "calls" | "flips" | "flipWins" | "fadeUnits" | "combinedUnits"): number => parts.reduce((a, p) => a + p[k], 0);
  const n = sum("calls");
  const fl = sum("flips");
  return {
    calls: n,
    flips: fl,
    flipWins: sum("flipWins"),
    fadeUnits: sum("fadeUnits"),
    combinedUnits: sum("combinedUnits"),
    fadePerCall: n ? sum("fadeUnits") / n : 0,
    combinedPerCall: n ? sum("combinedUnits") / n : 0,
    fadeRoi: n ? sum("fadeUnits") / n : 0,
    combinedRoi: n + fl ? sum("combinedUnits") / (n + fl) : 0,
  };
}

function followsFor(calls: readonly ScoredCall[], close: CloseAt, hold: number, mode: Mode): (Follow | null)[] {
  return calls.map((c) => followDown(close, mode === "settle" ? c.settleBoundary : nextFiveClose(c.settleBoundary), hold, c.time));
}

const ASSETS = [...targets, "both"];
const VARIANTS: Variant[] = [...FLIP_VARIANTS, "after-win"];
for (const variant of VARIANTS) {
  for (const hold of HOLDS) {
    for (const mode of MODES) {
      const pooled: Follow[] = [];
      const pnlParts: ReturnType<typeof combined>[] = [];
      for (const target of targets) {
        const { calls, close5 } = perAsset[target]!;
        const trig = triggers(calls, variant);
        const fol = followsFor(calls, close5, hold, mode);
        const xs = fol.filter((f, i): f is Follow => trig[i]! && f !== null);
        pooled.push(...xs);
        const pnl = combined(calls, trig, fol, 1.85);
        pnlParts.push(pnl);
        rows.push({ source: "backtest", variant, asset: target, hold, mode, all: bucket(xs), halves: splits(xs, btFrom, btTo, 2), thirds: splits(xs, btFrom, btTo, 3), pnl });
      }
      const pnl = poolPnl(pnlParts);
      rows.push({ source: "backtest", variant, asset: "both", hold, mode, all: bucket(pooled), halves: splits(pooled, btFrom, btTo, 2), thirds: splits(pooled, btFrom, btTo, 3), pnl });
    }
  }
}
// Random 5m-close control (entry mode is moot: every entry is a 5m close).
for (const hold of HOLDS) {
  const pooled: Follow[] = [];
  targets.forEach((target, k) => {
    const { close5, times } = perAsset[target]!;
    const idx = sampleIndices(times.length - Math.ceil(hold / 5) - 1, CONTROL_N, SEED + k);
    const xs = idx.map((i) => followDown(close5, times[i]!, hold)).filter((f): f is Follow => f !== null);
    pooled.push(...xs);
    rows.push({ source: "backtest", variant: "random", asset: target, hold, mode: "settle", all: bucket(xs), halves: splits(xs, btFrom, btTo, 2), thirds: splits(xs, btFrom, btTo, 3) });
  });
  rows.push({ source: "backtest", variant: "random", asset: "both", hold, mode: "settle", all: bucket(pooled), halves: splits(pooled, btFrom, btTo, 2), thirds: splits(pooled, btFrom, btTo, 3) });
}

// ───────────────────────── live ─────────────────────────
interface LiveCall { ts: number; symbol: string; bet: "UP" | "DOWN"; alertPrice: number; settleAt: number; holdMin: number }
const jpath = "reports/fade-journal-rebuilt.jsonl";
const live = readFileSync(jpath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as LiveCall).sort((a, b) => a.ts - b.ts);
const liveFrom = Math.floor(live[0]!.ts / MIN) * MIN;
const liveTo = Math.max(...live.map((c) => c.settleAt));
const liveInfo: string[] = [];
const liveCalls: Record<string, ScoredCall[]> = {};
const liveClose: Record<string, CloseAt> = {};
for (const target of targets) {
  const m1 = await load1mSpans(target, `live-${liveFrom}`, [[liveFrom - 10 * MIN, Math.ceil(liveTo / MIN) * MIN + 70 * MIN]]);
  const c1 = closeMap(m1, MIN);
  const close1: CloseAt = (b) => c1.get(b);
  liveClose[target] = close1;
  const mine = live.filter((c) => c.symbol === target);
  const calls: ScoredCall[] = [];
  let skipped = 0;
  for (const c of mine) {
    const S = Math.floor(c.settleAt / MIN) * MIN;
    const settle = close1(S);
    if (settle === undefined || c.bet !== "UP") {
      skipped++;
      continue;
    }
    const { move, won } = scoreUp(c.alertPrice, settle);
    const from = Math.floor(c.ts / MIN) * MIN;
    calls.push({ asset: target, time: c.ts, entry: c.alertPrice, settleBoundary: S, settle, move, won, everAhead: wasAhead(close1, from, S, c.alertPrice) });
  }
  liveCalls[target] = calls;
  liveInfo.push(
    `${target}: ${mine.length} alerts, ${calls.length} scored (${skipped} skipped), fade won ${calls.filter((c) => c.won).length} / lost ${calls.filter((c) => !c.won).length} ` +
      `(${pct(calls.filter((c) => c.won).length / calls.length)}); 1m bars ${m1.length}`
  );
}
for (const variant of VARIANTS) {
  for (const hold of HOLDS) {
    for (const mode of MODES) {
      const pooled: Follow[] = [];
      const parts: ReturnType<typeof combined>[] = [];
      for (const target of targets) {
        const calls = liveCalls[target]!;
        const trig = triggers(calls, variant);
        const fol = followsFor(calls, liveClose[target]!, hold, mode);
        const xs = fol.filter((f, i): f is Follow => trig[i]! && f !== null);
        pooled.push(...xs);
        const pnl = combined(calls, trig, fol, 1.85);
        parts.push(pnl);
        rows.push({ source: "live", variant, asset: target, hold, mode, all: bucket(xs), halves: splits(xs, liveFrom, liveTo, 2), thirds: splits(xs, liveFrom, liveTo, 3), pnl });
      }
      rows.push({ source: "live", variant, asset: "both", hold, mode, all: bucket(pooled), halves: splits(pooled, liveFrom, liveTo, 2), thirds: splits(pooled, liveFrom, liveTo, 3), pnl: poolPnl(parts) });
    }
  }
}
// Live-period random control: random 5m closes inside the live window.
for (const hold of HOLDS) {
  const pooled: Follow[] = [];
  targets.forEach((target, k) => {
    const first = Math.ceil(liveFrom / (5 * MIN)) * 5 * MIN;
    const slots = Math.floor((liveTo - first) / (5 * MIN));
    const xs = sampleIndices(slots, CONTROL_N, SEED + 100 + k)
      .map((i) => followDown(liveClose[target]!, first + i * 5 * MIN, hold))
      .filter((f): f is Follow => f !== null);
    pooled.push(...xs);
    rows.push({ source: "live", variant: "random", asset: target, hold, mode: "settle", all: bucket(xs), halves: splits(xs, liveFrom, liveTo, 2), thirds: splits(xs, liveFrom, liveTo, 3) });
  });
  rows.push({ source: "live", variant: "random", asset: "both", hold, mode: "settle", all: bucket(pooled), halves: splits(pooled, liveFrom, liveTo, 2), thirds: splits(pooled, liveFrom, liveTo, 3) });
}

// ───────────────────────── first-half pick → second-half test ─────────────────────────
const flipCells = rows.filter((r) => r.source === "backtest" && (FLIP_VARIANTS as readonly string[]).includes(r.variant));
const eligible = flipCells.filter((r) => r.asset !== "both" && r.halves[0]!.n >= 30);
const pick = [...eligible].sort((a, b) => b.halves[0]!.win - a.halves[0]!.win)[0];
// Clean threshold picked on the first half (pooled, entry at settle, per hold).
const cleanPicks = HOLDS.map((hold) => {
  const get = (v: Variant) => rows.find((r) => r.source === "backtest" && r.variant === v && r.asset === "both" && r.hold === hold && r.mode === "settle")!;
  const a = get("clean-0.1");
  const b = get("clean-0.2");
  const chosen = b.halves[0]!.win > a.halves[0]!.win ? b : a;
  return { hold, chosen };
});

// ───────────────────────── report ─────────────────────────
const find = (source: Row["source"], variant: Row["variant"], asset: string, hold: number, mode: Mode = "settle"): Row =>
  rows.find((r) => r.source === source && r.variant === variant && r.asset === asset && r.hold === hold && r.mode === (variant === "random" ? "settle" : mode))!;

const head: string[] = [];
const H = (s = ""): void => {
  head.push(s);
};
H(`FLIP AFTER A LOST FADE CALL — research only (no alert, watcher, workflow or default changed; no trades)`);
H(`Generated by scripts/flip-after-loss.ts · ${new Date().toISOString().slice(0, 16)}Z`);
H(`Fade call = DEFAULT_FADE_PARAMS (CORE ≥1.5% and target ≥0.15% down over 30m → bet UP 30m). Follow-up = bet DOWN, flat loses.`);
H(`Backtest: OKX 5m, ${days}d, ${iso(btFrom)} → ${iso(btTo)}. Live: ${jpath}, ${live.length} alerts, ${iso(liveFrom)} → ${iso(liveTo)}`);
H(`  (the live window is inside the backtest's last part — the backtest's third tercile contains these same days).`);
H(`Breakevens: 52.6% (1.9x) · 54.1% (PRDT 1.85x) · 56.7% (Speed Markets after fees). Marks: ▲ Wilson floor above it, + point estimate above it, · below.`);
H();
H(`SUMMARY — both assets pooled, follow-up entered at the lost call's settle (1m close = 5m close at settle)`);
H(`variant        H   backtest n  win    floor  avg move | 1st half   2nd half  | thirds                     | 1.9/1.85/Speed | live n win`);
for (const variant of [...FLIP_VARIANTS, "after-win", "random"] as const) {
  for (const hold of HOLDS) {
    const r = find("backtest", variant, "both", hold);
    const l = find("live", variant, "both", hold);
    H(
      `${variant.padEnd(13)} ${String(hold).padStart(2)}m   ${String(r.all.n).padStart(5)}  ${pct(r.all.win).padStart(5)}  ${pct(r.all.floor).padStart(5)}  ${pct(r.all.avg, 3).padStart(7)} | ` +
        `${short(r.halves[0]!).padEnd(10)} ${short(r.halves[1]!).padEnd(9)} | ${r.thirds.map(short).join(" ").padEnd(26)} | ${vsBe(r.all).padEnd(14)} | ${String(l.all.n).padStart(4)} ${l.all.n ? pct(l.all.win) : "—"}`
    );
  }
}
H(`(after-win and random are controls: DOWN after a WON call, and DOWN from ${CONTROL_N} seeded random 5m closes per asset.)`);
H();
H(`Combined P&L per fade call at 1.85x (fade stake 1, then a 1-stake DOWN flip only when the variant triggers), pooled BTC+ETH:`);
H(`variant        H  entry   | BACKTEST calls flips  fade u/call → fade+flip u/call (Δ)   | LIVE calls flips  fade u/call → fade+flip u/call (Δ)`);
const pnlCell = (p: ReturnType<typeof combined>): string =>
  `${String(p.calls).padStart(5)} ${String(p.flips).padStart(5)}  ${p.fadePerCall.toFixed(4).padStart(7)} → ${p.combinedPerCall.toFixed(4).padStart(7)} (${(p.combinedPerCall - p.fadePerCall >= 0 ? "+" : "") + (p.combinedPerCall - p.fadePerCall).toFixed(4)})`;
for (const variant of FLIP_VARIANTS) {
  for (const hold of HOLDS) {
    for (const mode of MODES) {
      H(
        `${variant.padEnd(13)} ${String(hold).padStart(2)}m ${mode.padEnd(7)} | ${pnlCell(find("backtest", variant, "both", hold, mode).pnl!)}        | ${pnlCell(find("live", variant, "both", hold, mode).pnl!)}`
      );
    }
  }
}
H();
H(`Out-of-sample: choices made on the backtest's FIRST half only (${iso(btFrom)} → ${iso((btFrom + btTo) / 2)}), scored on the second half:`);
if (pick)
  H(
    `  best first-half cell (any flip variant × asset × H × entry, first-half n ≥ 30): ${pick.variant} ${pick.asset} ${pick.hold}m ${pick.mode} — ` +
      `1st half ${short(pick.halves[0]!)} → 2nd half ${fmtB(pick.halves[1]!)}`
  );
for (const c of cleanPicks)
  H(`  clean threshold for ${c.hold}m (pooled, at settle): picked ${c.chosen.variant} (1st half ${short(c.chosen.halves[0]!)}) → 2nd half ${fmtB(c.chosen.halves[1]!)}`);
const cells = flipCells.length;
H(
  `Cells checked: ${FLIP_VARIANTS.length} flip variants × 3 (BTC, ETH, pooled) × ${HOLDS.length} holds × ${MODES.length} entries = ${cells} backtest flip cells ` +
    `(${flipCells.filter((r) => r.asset !== "both").length} per-asset), the same ${cells} live, plus controls (after-win ${3 * HOLDS.length * MODES.length}, random ${3 * HOLDS.length}) in each.`
);
H(`  With this many looks, ~5% of per-asset cells can clear a 95% floor by chance alone.`);

say();
say(`════════ DETAILS ════════`);
say(`Checks:`);
for (const c of checks) say(`  ${c}`);
say(`Live scoring (from alert price, last 1m close ≤ settleAt):`);
for (const c of liveInfo) say(`  ${c}`);
for (const source of ["backtest", "live"] as const) {
  say();
  say(`──── ${source.toUpperCase()} — every cell ────`);
  for (const variant of [...FLIP_VARIANTS, "after-win", "random"] as const) {
    say(`\n  ${variant}`);
    for (const asset of ASSETS) {
      for (const hold of HOLDS) {
        for (const mode of variant === "random" ? (["settle"] as const) : MODES) {
          const r = find(source, variant, asset, hold, mode);
          const m = variant === "random" ? "random5m" : mode;
          let line = `   ${asset.replace("USDT", "").padEnd(4)} ${String(hold).padStart(2)}m ${m.padEnd(8)} ${fmtB(r.all)} ${vsBe(r.all).padEnd(3)} | halves ${r.halves.map(short).join(" / ")} | thirds ${r.thirds.map(short).join(" / ")}`;
          if (r.pnl && asset !== "both" && variant !== "after-win")
            line += ` | u/call fade ${r.pnl.fadePerCall.toFixed(3)} → +flip ${r.pnl.combinedPerCall.toFixed(3)}`;
          say(line);
        }
      }
    }
  }
}
// The backtest's own calls inside the live window (the overlap).
say();
say(`Backtest calls inside the live window (${iso(liveFrom)} → ${iso(liveTo)}), scored on 5m closes — the overlap with the live sample:`);
for (const variant of [...FLIP_VARIANTS, "after-win"] as const) {
  for (const hold of HOLDS) {
    const xs: Follow[] = [];
    for (const target of targets) {
      const { calls, close5 } = perAsset[target]!;
      const trig = triggers(calls, variant);
      followsFor(calls, close5, hold, "settle").forEach((f, i) => {
        if (trig[i] && f && calls[i]!.time >= liveFrom && calls[i]!.time <= liveTo) xs.push(f);
      });
    }
    say(`   ${variant.padEnd(12)} ${String(hold).padStart(2)}m settle  ${fmtB(bucket(xs))}`);
  }
}
for (const target of targets) {
  const cs = perAsset[target]!.calls.filter((c) => c.time >= liveFrom && c.time <= liveTo);
  say(`   ${target} fade calls in window: ${cs.length}, won ${cs.length ? pct(cs.filter((c) => c.won).length / cs.length) : "—"}`);
}

// Base rates that explain the variants.
say();
say(`Fade-call outcome mix (backtest):`);
for (const target of targets) {
  const cs = perAsset[target]!.calls;
  const lost = cs.filter((c) => !c.won);
  say(
    `  ${target}: ${cs.length} calls, won ${pct(cs.filter((c) => c.won).length / cs.length)}; losses ${lost.length}: clean≥0.1% ${lost.filter((c) => c.move <= -0.001).length}, clean≥0.2% ${lost.filter((c) => c.move <= -0.002).length}, ` +
      `gave back ${lost.filter((c) => c.everAhead === true).length}, never ahead ${lost.filter((c) => c.everAhead === false).length}, path unknown ${lost.filter((c) => c.everAhead === null).length}; ` +
      `two-in-a-row ${triggers(cs, "two-losses").filter(Boolean).length}`
  );
}

const verdict = args.get("verdict") && existsSync(args.get("verdict")!) ? readFileSync(args.get("verdict")!, "utf8").trimEnd().split("\n") : ["VERDICT: (not written yet)"];
const text = [...head, "", ...verdict, ...detail].join("\n") + "\n";
if (args.get("out")) writeFileSync(args.get("out")!, text);
else console.log(text);
if (args.get("json")) writeFileSync(args.get("json")!, JSON.stringify(rows, null, 1));
