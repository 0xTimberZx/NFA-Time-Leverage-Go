// Alt basket (LTC, ZEC, BCH) as a clue for BTCUSDT / ETHUSDT — research only
// (no watcher, alert, workflow or default changes; no trades).
//
// Tests (all on OKX 5m closes; entry = a 5m close, settle = the close H minutes later;
// flat loses; one position at a time per asset, cooldown = hold):
//   T1  basket joint move as a lead: all 3 (or ≥2 of 3) move ≥ X over 30m the same way,
//       and the target moved ≥ 0.15% that way too → bet fade (against) or cont (with).
//   T2  basket moves together, target flat (|30m move| < 0.1%) → bet the target follows
//       (follow) or not (against).
//   T3  the existing fade calls (findFadeEvents, DEFAULT_FADE_PARAMS, CORE lead) split by
//       whether the basket joined the dump (all 3 / ≥2 of 3 down ≥ 0.5% over the same 30m);
//       backtest + the live journal (reports/fade-journal-rebuilt.jsonl, scored like
//       fadewatch --report: alert price → last 1m close at or before settleAt).
//   T4  the fade's rule shape with the basket in CORE's place: lead down ≥ X over 30m and
//       target down ≥ 0.15% → bet UP. Leads: basket average, LTC, ZEC, BCH (all-3 / 2-of-3
//       leads are T1's dump+fade cells). CORE in the same scanner is the baseline.
//   Controls: random 5m closes (seeded, 2,000 per asset) for UP and DOWN; plain up-rate.
// Thresholds are picked on the first calendar half; the second half is out-of-sample.
//
// Usage:
//   FEED_SOURCE=okx npx tsx scripts/alt-basket-fetch.ts --days 540 --cache <dir>
//   FEED_SOURCE=okx npx tsx scripts/alt-basket.ts --days 540 --cache <dir> [--end ISO] \
//     [--out report.txt] [--verdict verdict.txt]

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fetchHistory, type Candle } from "../src/feed/binance.js";
import { DEFAULT_FADE_PARAMS, findFadeEvents } from "../src/analysis/fade.js";
import { alignSeries } from "../src/analysis/leadLag.js";
import {
  MIN,
  bucket,
  countSameWay,
  moveOver,
  passes,
  permutationP,
  sampleIndices,
  scan,
  scoreBet,
  splits,
  type Bucket,
  type CloseMap,
  type Trade,
} from "../src/analysis/altBasket.js";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1] ?? "");
const days = Number(args.get("days") ?? 540);
const cacheDir = args.get("cache") ?? "/tmp/alt-basket-cache";
const end = Date.parse(args.get("end") ?? "2026-12-27T00:00:00Z");
const BASKET = ["LTCUSDT", "ZECUSDT", "BCHUSDT"] as const;
const TARGETS = ["BTCUSDT", "ETHUSDT"] as const;
const LEAD = "COREUSDT";
const HOLDS = [15, 30, 60] as const;
const XS = [0.005, 0.01, 0.015, 0.02] as const;
const OWN = DEFAULT_FADE_PARAMS.ownMovePct; // 0.15%
const FLAT = 0.001; // T2: |target 30m move| < 0.1%
const JOIN = 0.005; // T3: basket "joined the dump" at ≥ 0.5% down
const WIN = 30; // signal window, minutes
const CONTROL_N = 2000;
const SEED = 20261227;
const BES = [
  { label: "52.6", p: 1 / 1.9 },
  { label: "54.1", p: 1 / 1.85 },
  { label: "56.7", p: 0.567 },
];
const FIVE = 5 * MIN;

// ───────────────────────── data ─────────────────────────
const bars: Record<string, Candle[] | null> = {};
for (const s of [...BASKET, ...TARGETS, LEAD]) {
  const p = join(cacheDir, `${s}-5m-${days}d-${end}.json`);
  bars[s] = existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Candle[]) : null;
}
const missing = Object.entries(bars).filter(([, v]) => v === null || v.length === 0).map(([k]) => k);
if (missing.length) {
  console.error(`Could not load 5m data for: ${missing.join(", ")} (run scripts/alt-basket-fetch.ts first). Stopping — no data is invented.`);
  process.exit(1);
}
const closeMap = (cs: readonly Candle[], barMs: number): Map<number, number> => {
  const m = new Map<number, number>();
  for (const c of cs) m.set(c.openTime + barMs, c.close);
  return m;
};
const C: Record<string, Map<number, number>> = {};
for (const [s, cs] of Object.entries(bars)) C[s] = closeMap(cs!, FIVE);

const pct = (x: number, d = 1): string => `${(x * 100).toFixed(d)}%`;
const iso = (t: number): string => new Date(t).toISOString().slice(0, 16).replace("T", " ");
const day = (t: number): string => new Date(t).toISOString().slice(0, 10);
const ranges: string[] = [];
for (const [s, cs] of Object.entries(bars)) {
  const xs = cs!;
  const span = (xs[xs.length - 1]!.closeTime + 1 - xs[0]!.openTime) / FIVE;
  ranges.push(
    `  ${s.padEnd(9)} ${iso(xs[0]!.openTime)} → ${iso(xs[xs.length - 1]!.closeTime + 1)} UTC  ${String(xs.length).padStart(6)} bars` +
      ` (${(xs.length / span * 100).toFixed(2)}% of the 5m slots in that span)`
  );
}

const basketMoves = (t: number): (number | undefined)[] => BASKET.map((s) => moveOver(C[s]!, t, WIN));
const avg3 = (t: number): number | undefined => {
  const m = basketMoves(t);
  return m.some((x) => x === undefined) ? undefined : (m as number[]).reduce((a, b) => a + b, 0) / 3;
};

// ───────────────────────── cells ─────────────────────────
type Memb = "all3" | "2of3";
type Side = "dump" | "pump";
interface Cell {
  test: "T1" | "T2" | "T4" | "CORE" | "own" | "random" | "uprate";
  asset: string;
  H: number;
  memb: string; // T1/T2: all3|2of3; T4: lead name
  X: number;
  side: Side | "-";
  bet: string; // fade|cont|follow|against|UP|DOWN
  trades: Trade[];
  all: Bucket;
  halves: Bucket[];
  thirds: Bucket[];
  pass: boolean[];
}
const cells: Cell[] = [];
const rng: Record<string, { from: number; to: number; grid: number[] }> = {};
// The study window is where the target AND all three basket coins have history (a
// shorter basket history — ZEC on OKX — shrinks it; the report prints every range).
const basketStart = Math.max(...BASKET.map((s) => bars[s]![0]!.openTime));
for (const a of TARGETS) {
  const from = Math.max(bars[a]![0]!.openTime, basketStart);
  const grid = [...C[a]!.keys()].filter((t) => t >= from + WIN * MIN).sort((x, y) => x - y);
  rng[a] = { from, to: grid[grid.length - 1]!, grid };
}
function mk(base: Omit<Cell, "all" | "halves" | "thirds" | "pass">): Cell {
  const { from, to } = rng[base.asset]!;
  const halves = splits(base.trades, from, to, 2);
  const thirds = splits(base.trades, from, to, 3);
  const c: Cell = { ...base, all: bucket(base.trades), halves, thirds, pass: BES.map((b) => passes(halves, thirds, b.p)) };
  cells.push(c);
  return c;
}
const memberOk = (k: number | undefined, memb: Memb): boolean => k !== undefined && (memb === "all3" ? k === 3 : k >= 2);

for (const a of TARGETS) {
  const tc = C[a]!;
  const { grid } = rng[a]!;
  for (const H of HOLDS) {
    for (const memb of ["all3", "2of3"] as const) {
      for (const X of XS) {
        for (const side of ["dump", "pump"] as const) {
          const d: 1 | -1 = side === "dump" ? -1 : 1;
          // T1: basket ≥ X same way AND target ≥ 0.15% same way.
          const t1 = (t: number): boolean => {
            const o = moveOver(tc, t, WIN);
            return o !== undefined && o * d >= OWN && memberOk(countSameWay(basketMoves(t), d, X), memb);
          };
          for (const bet of ["fade", "cont"] as const) {
            const b: 1 | -1 = bet === "fade" ? (-d as 1 | -1) : d;
            mk({ test: "T1", asset: a, H, memb, X, side, bet, trades: scan(grid, (t) => (t1(t) ? b : null), tc, H) });
          }
          // T2: basket ≥ X same way AND target flat (< 0.1%).
          const t2 = (t: number): boolean => {
            const o = moveOver(tc, t, WIN);
            return o !== undefined && Math.abs(o) < FLAT && memberOk(countSameWay(basketMoves(t), d, X), memb);
          };
          for (const bet of ["follow", "against"] as const) {
            const b: 1 | -1 = bet === "follow" ? d : (-d as 1 | -1);
            mk({ test: "T2", asset: a, H, memb, X, side, bet, trades: scan(grid, (t) => (t2(t) ? b : null), tc, H) });
          }
        }
      }
    }
    // T4: fade rule shape, lead = basket average / single coin; CORE as the baseline.
    const leads: [string, (t: number) => number | undefined][] = [
      ["avg3", avg3],
      ...BASKET.map((s) => [s.replace("USDT", ""), (t: number) => moveOver(C[s]!, t, WIN)] as [string, (t: number) => number | undefined]),
      ["CORE", (t: number) => moveOver(C[LEAD]!, t, WIN)],
    ];
    for (const [name, lm] of leads) {
      for (const X of name === "CORE" ? [...XS] : XS) {
        const sig = (t: number): 1 | null => {
          const o = moveOver(tc, t, WIN);
          const l = lm(t);
          return o !== undefined && l !== undefined && o <= -OWN && l <= -X ? 1 : null;
        };
        mk({ test: name === "CORE" ? "CORE" : "T4", asset: a, H, memb: name, X, side: "dump", bet: "UP", trades: scan(grid, sig, tc, H) });
      }
    }
    // Control: the target's own 30m move alone (no lead at all), both ways, bet against it.
    for (const side of ["dump", "pump"] as const) {
      const d: 1 | -1 = side === "dump" ? -1 : 1;
      const sig = (t: number): 1 | -1 | null => {
        const o = moveOver(tc, t, WIN);
        return o !== undefined && o * d >= OWN ? (-d as 1 | -1) : null;
      };
      mk({ test: "own", asset: a, H, memb: "own≥0.15%", X: 0, side, bet: "fade", trades: scan(grid, sig, tc, H) });
    }
    // Controls.
    const slots = grid.filter((t) => tc.has(t + H * MIN));
    for (const [k, bet] of [[0, 1], [1, -1]] as const) {
      const idx = sampleIndices(slots.length, CONTROL_N, SEED + H * 10 + k + (a === "ETHUSDT" ? 1000 : 0));
      const trades = idx.map((i) => scoreBet(tc, slots[i]!, bet, H)!).filter(Boolean);
      mk({ test: "random", asset: a, H, memb: "-", X: 0, side: "-", bet: bet === 1 ? "UP" : "DOWN", trades });
    }
    mk({ test: "uprate", asset: a, H, memb: "-", X: 0, side: "-", bet: "UP", trades: slots.map((t) => scoreBet(tc, t, 1, H)!) });
  }
}

// Cross-check: the time-keyed CORE scanner at 1.5% / 30m vs findFadeEvents.
const checks: string[] = [];
const fadeCalls: Record<string, { t: number; won: boolean; move: number }[]> = {};
for (const a of TARGETS) {
  const { lead: L, btc: T } = alignSeries(bars[LEAD]!, bars[a]!);
  const ev = findFadeEvents(L, T, DEFAULT_FADE_PARAMS);
  fadeCalls[a] = ev.map((e) => ({ t: e.time + 1, won: e.won, move: e.holdPct }));
  const mine = cells.find((c) => c.test === "CORE" && c.asset === a && c.H === 30 && c.X === 0.015)!;
  const mt = new Set(mine.trades.map((x) => x.time));
  const both = ev.filter((e) => mt.has(e.time + 1)).length;
  checks.push(
    `${a}: findFadeEvents ${ev.length} calls, win ${pct(ev.filter((e) => e.won).length / ev.length)}; time-keyed scanner ${mine.all.n} calls, win ${pct(mine.all.win)}; same entry time on ${both}`
  );
}

// ───────────────────────── T3: fade calls split by basket ─────────────────────────
interface Split {
  label: string;
  inG: Bucket;
  outG: Bucket;
  inHalves: Bucket[];
  outHalves: Bucket[];
  inThirds: Bucket[];
  outThirds: Bucket[];
  gap: number;
  p: number;
  unknown: number;
}
function splitCalls(calls: readonly { t: number; won: boolean; move: number }[], memb: Memb, x: number, from: number, to: number, seed: number): Split {
  const known = calls.map((c) => ({ c, k: countSameWay(basketMoves(c.t), -1, x) })).filter((r) => r.k !== undefined);
  const g = known.map((r) => memberOk(r.k, memb));
  const tr = known.map((r) => ({ time: r.c.t, won: r.c.won, move: r.c.move }));
  const ins = tr.filter((_, i) => g[i]);
  const outs = tr.filter((_, i) => !g[i]);
  const { gap, p } = permutationP(tr.map((x) => x.won), g, 10_000, seed);
  return {
    label: `${memb} down ≥ ${pct(x)}`,
    inG: bucket(ins),
    outG: bucket(outs),
    inHalves: splits(ins, from, to, 2),
    outHalves: splits(outs, from, to, 2),
    inThirds: splits(ins, from, to, 3),
    outThirds: splits(outs, from, to, 3),
    gap,
    p,
    unknown: calls.length - known.length,
  };
}
const t3: { scope: string; s: Split }[] = [];
for (const memb of ["all3", "2of3"] as const) {
  for (const x of [JOIN, 0.01]) {
    const pooled: { t: number; won: boolean; move: number }[] = [];
    for (const a of TARGETS) {
      const { from, to } = rng[a]!;
      t3.push({ scope: `backtest ${a.replace("USDT", "")}`, s: splitCalls(fadeCalls[a]!, memb, x, from, to, SEED + 7) });
      pooled.push(...fadeCalls[a]!);
    }
    const from = Math.min(...TARGETS.map((a) => rng[a]!.from));
    const to = Math.max(...TARGETS.map((a) => rng[a]!.to));
    t3.push({ scope: "backtest BTC+ETH", s: splitCalls(pooled, memb, x, from, to, SEED + 8) });
  }
}

// Live journal.
interface LiveCall { ts: number; symbol: string; bet: "UP" | "DOWN"; barClose: number; alertPrice: number; settleAt: number }
const jpath = "reports/fade-journal-rebuilt.jsonl";
const live = readFileSync(jpath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as LiveCall).sort((a, b) => a.ts - b.ts);
const liveFrom = Math.floor(live[0]!.ts / MIN) * MIN;
const liveTo = Math.max(...live.map((c) => c.settleAt));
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
const liveInfo: string[] = [];
const liveCalls: { t: number; won: boolean; move: number; symbol: string }[] = [];
for (const a of TARGETS) {
  const p = join(cacheDir, `${a}-1m-live-${liveFrom}-${liveTo}.json`);
  let m1: Candle[];
  if (existsSync(p)) m1 = JSON.parse(readFileSync(p, "utf8")) as Candle[];
  else {
    const stop = Math.ceil(liveTo / MIN) * MIN + MIN;
    const start = liveFrom - 10 * MIN;
    console.error(`[alt] fetching 1m ${a} for the live window…`);
    m1 = await retry(() => fetchHistory({ symbol: a, interval: "1m", count: Math.round((stop - start) / MIN), endTime: stop - MIN }));
    m1 = m1.filter((c) => c.openTime >= start && c.openTime < stop);
    writeFileSync(p, JSON.stringify(m1));
  }
  const c1 = closeMap(m1, MIN);
  let skipped = 0;
  let noBasket = 0;
  const mine = live.filter((c) => c.symbol === a);
  for (const c of mine) {
    const S = Math.floor(c.settleAt / MIN) * MIN; // last 1m close at or before settleAt
    const settle = c1.get(S);
    if (settle === undefined || c.bet !== "UP") {
      skipped++;
      continue;
    }
    const t = c.barClose + 1; // the 5m signal boundary the alert fired on
    if (basketMoves(t).some((x) => x === undefined)) noBasket++;
    liveCalls.push({ t, won: settle > c.alertPrice, move: settle / c.alertPrice - 1, symbol: a });
  }
  const sc = liveCalls.filter((x) => x.symbol === a);
  liveInfo.push(
    `${a}: ${mine.length} alerts, ${sc.length} scored (${skipped} skipped: no 1m settle close), won ${sc.filter((x) => x.won).length} (${pct(sc.filter((x) => x.won).length / sc.length)}); ` +
      `${noBasket} with a basket close missing; 1m bars ${m1.length}`
  );
}
for (const memb of ["all3", "2of3"] as const) {
  for (const x of [JOIN, 0.01]) {
    for (const a of TARGETS) t3.push({ scope: `live ${a.replace("USDT", "")}`, s: splitCalls(liveCalls.filter((c) => c.symbol === a), memb, x, liveFrom, liveTo, SEED + 9) });
    t3.push({ scope: "live BTC+ETH", s: splitCalls(liveCalls, memb, x, liveFrom, liveTo, SEED + 10) });
  }
}
// Backtest calls inside the live window (overlap).
const overlap = TARGETS.map((a) => {
  const xs = fadeCalls[a]!.filter((c) => c.t >= liveFrom && c.t <= liveTo);
  return `${a}: ${xs.length} backtest fade calls inside the live window, win ${xs.length ? pct(xs.filter((c) => c.won).length / xs.length) : "—"}`;
});

// ───────────────────────── selection on the first half ─────────────────────────
const eligible = (c: Cell): boolean => c.halves[0]!.n >= 30;
const best = (pool: readonly Cell[]): Cell | undefined => [...pool].filter(eligible).sort((a, b) => b.halves[0]!.win - a.halves[0]!.win || b.halves[0]!.n - a.halves[0]!.n)[0];
const tested = cells.filter((c) => c.test === "T1" || c.test === "T2" || c.test === "T4");
// Within each family (everything but X), pick X on the first half.
const famKey = (c: Cell): string => `${c.test}|${c.asset}|${c.H}|${c.memb}|${c.side}|${c.bet}`;
const fams = new Map<string, Cell[]>();
for (const c of tested) fams.set(famKey(c), [...(fams.get(famKey(c)) ?? []), c]);
const famPicks = [...fams.values()].map((xs) => best(xs)).filter((c): c is Cell => c !== undefined);

// ───────────────────────── report ─────────────────────────
const sh = (b: Bucket): string => (b.n === 0 ? "—" : `${pct(b.win, 0)}(${b.n})`);
const fmtB = (b: Bucket): string =>
  b.n === 0 ? "n=    0" : `n=${String(b.n).padStart(5)} win ${pct(b.win).padStart(6)} floor ${pct(b.floor).padStart(6)} avg ${pct(b.avg, 3).padStart(8)}`;
const passStr = (c: Cell): string => c.pass.map((p, i) => (p ? BES[i]!.label : "·")).join(" ");
const name = (c: Cell): string =>
  c.test === "T4" || c.test === "CORE"
    ? `${c.memb}≥${pct(c.X)}↓ own≥0.15%↓ UP`
    : c.test === "random" || c.test === "uprate"
      ? `${c.test} ${c.bet}`
      : c.test === "own"
        ? `own ${c.side} ≥0.15% only (no lead) fade`
      : `${c.memb} ${c.side} ≥${pct(c.X)} ${c.bet}`;

const out: string[] = [];
const P = (s = ""): void => {
  out.push(s);
};
P(`ALT BASKET (LTC, ZEC, BCH) AS A CLUE FOR BTCUSDT / ETHUSDT — research only`);
P(`(no alert, watcher, workflow or default changed; no trades). Generated by scripts/alt-basket.ts · ${new Date().toISOString().slice(0, 16)}Z`);
P(`Data: OKX 5m (FEED_SOURCE=okx), ${days} days ending ${iso(end)} UTC. History per symbol:`);
for (const r of ranges) P(r);
P(`Entry = a 5m close; settle = the close H minutes later; flat loses; one position at a time per asset (cooldown = hold).`);
P(`Study window (all of BTC/ETH + LTC, ZEC, BCH present): ${iso(rng.BTCUSDT!.from)} → ${iso(rng.BTCUSDT!.to)} UTC (${((rng.BTCUSDT!.to - rng.BTCUSDT!.from) / 86_400_000).toFixed(0)} days).`);
P(`  ZEC's OKX history is the binding limit; earlier fade calls have no basket reading and are left out of T3 (counted below).`);
P(`Signal window 30m for every test. First calendar half (${day(rng.BTCUSDT!.from)} → ${day((rng.BTCUSDT!.from + rng.BTCUSDT!.to) / 2)}) picks; second half is out-of-sample (OOS).`);
P(`Breakevens: 52.6% (1.9x) · 54.1% (PRDT 1.85x) · 56.7% (Speed Markets after fees).`);
P(`PASS@BE = OOS Wilson 95% floor > BE AND every half and every third headline win > BE.`);
P();
P(`SUMMARY — per test × asset × hold: the cell with the best FIRST-HALF win (first-half n ≥ 30, any threshold/variant), then its OOS`);
P(`test asset  H  picked on 1st half                     | 1st half    | OOS (2nd half)                              | thirds               | full n  win   avg     | PASS 52.6/54.1/56.7`);
const sumRow = (c: Cell): string =>
  `${c.test.padEnd(4)} ${c.asset.replace("USDT", "").padEnd(4)} ${String(c.H).padStart(2)}m ${name(c).padEnd(38)} | ${sh(c.halves[0]!).padEnd(11)} | ${fmtB(c.halves[1]!)} | ${c.thirds.map(sh).join(" ").padEnd(20)} | ${String(c.all.n).padStart(5)} ${pct(c.all.win).padStart(5)} ${pct(c.all.avg, 3).padStart(7)} | ${passStr(c)}`;
for (const test of ["T1", "T2", "T4"] as const) {
  for (const a of TARGETS) {
    for (const H of HOLDS) {
      const b = best(tested.filter((c) => c.test === test && c.asset === a && c.H === H));
      if (b) P(sumRow(b));
      else P(`${test.padEnd(4)} ${a.replace("USDT", "").padEnd(4)} ${String(H).padStart(2)}m (no cell with first-half n ≥ 30)`);
    }
  }
}
P(`Reference — the proven fade (CORE ≥1.5%↓ and own ≥0.15%↓ → UP), same scanner, and controls:`);
for (const a of TARGETS) for (const H of HOLDS) P(sumRow(cells.find((c) => c.test === "CORE" && c.asset === a && c.H === H && c.X === 0.015)!).replace(/^CORE/, "fade"));
for (const a of TARGETS) for (const H of HOLDS) for (const side of ["dump", "pump"]) P(sumRow(cells.find((c) => c.test === "own" && c.asset === a && c.H === H && c.side === side)!).replace(/^own /, "ctrl"));
for (const a of TARGETS) for (const H of HOLDS) for (const t of ["random", "uprate"] as const) for (const bet of t === "random" ? ["UP", "DOWN"] : ["UP"]) P(sumRow(cells.find((c) => c.test === t && c.asset === a && c.H === H && c.bet === bet)!).replace(/^(random|uprate)/, "ctrl"));
P();
P(`T3 — fade calls split by whether the basket joined the dump (same 30m window). in = joined, out = did not. p = permutation test (10,000 shuffles) on the win-rate gap.`);
P(`scope              split              | joined: n  win   floor | not: n  win   floor | gap     p      | joined halves / thirds          | not halves / thirds`);
for (const { scope, s } of t3.filter((r) => r.s.label.includes("0.5%")))
  P(
    `${scope.padEnd(18)} ${s.label.padEnd(18)} | ${String(s.inG.n).padStart(5)} ${pct(s.inG.win).padStart(5)} ${pct(s.inG.floor).padStart(5)} | ${String(s.outG.n).padStart(5)} ${pct(s.outG.win).padStart(5)} ${pct(s.outG.floor).padStart(5)} | ` +
      `${((s.gap >= 0 ? "+" : "") + (s.gap * 100).toFixed(1) + "pt").padEnd(7)} ${s.p.toFixed(3).padEnd(6)} | ${s.inHalves.map(sh).join(" ")} / ${s.inThirds.map(sh).join(" ")} | ${s.outHalves.map(sh).join(" ")} / ${s.outThirds.map(sh).join(" ")}`
  );
P(`  The live journal (${day(liveFrom)} → ${day(liveTo)}) is inside the backtest's last third — it is not independent of it.`);
P();
const nTested = tested.length;
const passCounts = BES.map((_, i) => tested.filter((c) => c.pass[i]).length);
P(`Cells: T1 ${tested.filter((c) => c.test === "T1").length}, T2 ${tested.filter((c) => c.test === "T2").length}, T4 ${tested.filter((c) => c.test === "T4").length} = ${nTested} tested cells (per asset; fade/cont and follow/against are mirror pairs, so ≈${nTested / 2 + tested.filter((c) => c.test === "T4").length / 2} distinct trade sets),`);
P(`  + ${t3.length} T3 splits (${t3.filter((r) => r.s.label.includes("0.5%")).length} at the 0.5% rule asked for) + ${cells.filter((c) => c.test === "CORE").length} CORE reference + ${cells.filter((c) => c.test === "random" || c.test === "uprate" || c.test === "own").length} control cells.`);
P(`  Cells passing (any of them, not just first-half picks): @52.6 ${passCounts[0]} · @54.1 ${passCounts[1]} · @56.7 ${passCounts[2]} of ${nTested}.`);
P(`  First-half-picked X per family (${famPicks.length} families): PASS @52.6 ${famPicks.filter((c) => c.pass[0]).length} · @54.1 ${famPicks.filter((c) => c.pass[1]).length} · @56.7 ${famPicks.filter((c) => c.pass[2]).length}.`);
P(`  Multiple testing: with ~${nTested} looks, a few cells can clear a 95% floor by luck; the same BTC/ETH minutes appear in both assets' cells (they are not independent).`);

const detail: string[] = [];
const D = (s = ""): void => {
  detail.push(s);
};
D();
D(`════════ DETAILS ════════`);
D(`Checks:`);
for (const c of checks) D(`  ${c}`);
for (const c of overlap) D(`  ${c}`);
D(`Live scoring (alert price → last 1m close at or before settleAt):`);
for (const c of liveInfo) D(`  ${c}`);
D();
D(`Overlap with the CORE fade: share of a cell's entries where CORE was also down ≥ 1.5% over the same 30m (summary picks + every passing tested cell):`);
const coreDown = (t: number): boolean => (moveOver(C[LEAD]!, t, WIN) ?? 0) <= -0.015;
const ovl = new Set<Cell>([
  ...(["T1", "T2", "T4"] as const).flatMap((test) => TARGETS.flatMap((a) => HOLDS.map((H) => best(tested.filter((c) => c.test === test && c.asset === a && c.H === H))))).filter((c): c is Cell => c !== undefined),
  ...tested.filter((c) => c.pass[0]),
]);
for (const c of ovl) {
  const k = c.trades.filter((x) => coreDown(x.time)).length;
  const rest = c.trades.filter((x) => !coreDown(x.time));
  D(`  ${c.test} ${c.asset.replace("USDT", "").padEnd(4)} ${String(c.H).padStart(2)}m ${name(c).padEnd(36)} ${k}/${c.trades.length} (${pct(k / Math.max(1, c.trades.length))}) with CORE ≥1.5%↓; the rest: ${fmtB(bucket(rest))}`);
}
D();
D(`First-half pick of X within each family (family = test × asset × H × variant × side × bet):`);
for (const c of famPicks.sort((a, b) => famKey(a).localeCompare(famKey(b)))) D(`  ${sumRow(c)}`);
D();
D(`Every cell — ${"full"} | halves | thirds | PASS 52.6/54.1/56.7`);
const dRow = (c: Cell): string =>
  `  ${c.test.padEnd(6)} ${c.asset.replace("USDT", "").padEnd(4)} ${String(c.H).padStart(2)}m ${name(c).padEnd(36)} ${fmtB(c.all)} | ${c.halves.map(sh).join(" / ").padEnd(19)} | ${c.thirds.map(sh).join(" / ").padEnd(28)} | ${passStr(c)}`;
for (const test of ["T1", "T2", "T4", "CORE", "own", "random", "uprate"] as const) {
  D();
  D(`  ── ${test} ──`);
  for (const c of cells.filter((x) => x.test === test)) D(dRow(c));
}
D();
D(`T3 — every split (0.5% asked for; 1.0% shown for context only):`);
for (const { scope, s } of t3)
  D(
    `  ${scope.padEnd(18)} ${s.label.padEnd(18)} joined ${fmtB(s.inG)} | not ${fmtB(s.outG)} | gap ${(s.gap * 100).toFixed(1)}pt p=${s.p.toFixed(3)}` +
      (s.unknown ? ` | ${s.unknown} calls without basket data` : "")
  );

const verdict = args.get("verdict") && existsSync(args.get("verdict")!) ? readFileSync(args.get("verdict")!, "utf8").trimEnd().split("\n") : ["VERDICT: (not written yet)"];
const text = [...out, "", ...verdict, ...detail].join("\n") + "\n";
if (args.get("out")) writeFileSync(args.get("out")!, text);
else console.log(text);
