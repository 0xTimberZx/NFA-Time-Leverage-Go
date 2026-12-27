// Fade CORE-trigger threshold study (research only — no alert, watcher, workflow or default changed).
//
// Question: should DEFAULT_FADE_PARAMS.leadMovePct rise from 1.5% to ~1.67%?
// The 1.67% edge came from a tercile found AFTER looking at the data
// (reports/fade-vol-sentiment-2026-12-27.txt), so this script tests it with a
// calendar-half split: pick on H1, score on H2.
//
// Uses the real findFadeEvents scanner. Two kinds of rows:
//   - "run ≥T": the scanner re-run with leadMovePct = T (what the watcher would actually
//     fire, incl. the one-position-at-a-time skip), and
//   - "band a–b": calls of the 1.5% run whose CORE drop falls in [a, b) — e.g. the calls a
//     1.67% trigger would cut.
// Live: reports/fade-journal-rebuilt.jsonl (286 alerts), scored alert price → last OKX 1m
// close ≤ settleAt, like fadewatch --report. Live window lies inside the backtest's tail.
//
// Usage (after scripts/alt-basket-fetch.ts --symbols BTCUSDT,ETHUSDT,COREUSDT and
// scripts/fade-vol-sentiment-fetch.ts --part live1m have filled <cache>):
//   FEED_SOURCE=okx npx tsx scripts/fade-core-threshold.ts --days 540 --cache <dir> \
//     [--end 2026-12-27T00:00:00Z] [--out reports/fade-core-threshold-2026-12-27.txt]

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Candle } from "../src/feed/binance.js";
import { DEFAULT_FADE_PARAMS, findFadeEvents } from "../src/analysis/fade.js";
import { alignSeries, wilsonLower } from "../src/analysis/leadLag.js";
import { evPerCall, permutationP } from "../src/analysis/fadeGauges.js";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1] ?? "");
const days = Number(args.get("days") ?? 540);
const cacheDir = args.get("cache") ?? "/tmp/fade-vol-cache";
const end = Date.parse(args.get("end") ?? "2026-12-27T00:00:00Z");
const outPath = args.get("out") ?? "reports/fade-core-threshold-2026-12-27.txt";
const SHUFFLES = Number(args.get("shuffles") ?? 10_000);
const MIN = 60_000;
const DAY = 1440 * MIN;
const MONTH = 30.44 * DAY;
const BE = [1 / 1.9, 1 / 1.85, 0.567]; // 52.6% · 54.1% (PRDT 1.85x) · 56.7% (Speed after fees)
const TARGETS = ["BTCUSDT", "ETHUSDT"] as const;
type Target = (typeof TARGETS)[number];
type Scope = Target | "pooled";
const SCOPES: Scope[] = ["pooled", "BTCUSDT", "ETHUSDT"];
const GRID = [1.5, 1.6, 1.67, 1.75, 1.85, 2.0, 2.25, 2.5];
const BANDS: [number, number][] = [
  [1.5, 1.6],
  [1.5, 1.67],
  [1.6, 1.75],
  [1.67, 2.0],
  [1.6, Infinity],
  [1.67, Infinity],
  [2.0, 2.5],
  [2.5, 3.0],
  [3.0, Infinity],
];

const readJson = <T>(f: string): T | null => (existsSync(join(cacheDir, f)) ? (JSON.parse(readFileSync(join(cacheDir, f), "utf8")) as T) : null);
const bars = (s: string): Candle[] => {
  const b = readJson<Candle[]>(`${s}-5m-${days}d-${end}.json`);
  if (!b) throw new Error(`missing ${s} bars in ${cacheDir} — run scripts/alt-basket-fetch.ts first`);
  return b;
};

interface Call {
  target: Target;
  t: number;
  won: boolean;
  drop: number; // CORE 30m drop, % (positive)
  move: number; // target move over the hold in the bet direction, %
}

// ───────── backtest runs ─────────
const core = bars("COREUSDT");
let firstTime = Infinity;
let lastTime = -Infinity;
const aligned: Record<Target, { lead: Candle[]; tgt: Candle[] }> = {} as never;
for (const target of TARGETS) {
  const { lead, btc: tgt } = alignSeries(core, bars(target));
  aligned[target] = { lead, tgt };
  firstTime = Math.min(firstTime, tgt[0]!.openTime);
  lastTime = Math.max(lastTime, tgt[tgt.length - 1]!.closeTime);
}
const run = (thrPct: number): Call[] => {
  const out: Call[] = [];
  for (const target of TARGETS) {
    const { lead, tgt } = aligned[target];
    for (const e of findFadeEvents(lead, tgt, { ...DEFAULT_FADE_PARAMS, leadMovePct: thrPct / 100 })) {
      out.push({ target, t: e.time, won: e.won, drop: -e.leadPct * 100, move: (e.bet === "UP" ? e.holdPct : -e.holdPct) * 100 });
    }
  }
  return out.sort((a, b) => a.t - b.t);
};
const runs = new Map<number, Call[]>(GRID.map((g) => [g, run(g)]));
const base = runs.get(1.5)!;
const mid = firstTime + (lastTime - firstTime) / 2;
const third = (lastTime - firstTime) / 3;
const months = (lastTime - firstTime) / MONTH;
const inScope = (xs: Call[], s: Scope): Call[] => (s === "pooled" ? xs : xs.filter((c) => c.target === s));
const H1 = (xs: Call[]): Call[] => xs.filter((c) => c.t < mid);
const H2 = (xs: Call[]): Call[] => xs.filter((c) => c.t >= mid);
const T3 = (xs: Call[], k: number): Call[] => xs.filter((c) => c.t >= firstTime + k * third && (k === 2 || c.t < firstTime + (k + 1) * third));
const band = (xs: Call[], a: number, b: number): Call[] => xs.filter((c) => c.drop >= a && c.drop < b);

// ───────── stats ─────────
function wilsonUpper(w: number, n: number, z = 1.96): number {
  if (n === 0) return 1;
  const p = w / n;
  const d = 1 + (z * z) / n;
  return (p + (z * z) / (2 * n) + z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
}
interface Cell { n: number; w: number; win: number; lo: number; hi: number; avg: number }
function cell(xs: Call[]): Cell {
  const n = xs.length;
  const w = xs.filter((c) => c.won).length;
  return { n, w, win: n ? w / n : NaN, lo: wilsonLower(w, n), hi: wilsonUpper(w, n), avg: n ? xs.reduce((a, c) => a + c.move, 0) / n : NaN };
}
const pct = (x: number, d = 1): string => (Number.isFinite(x) ? `${(x * 100).toFixed(d)}%` : "—");
const marks = (c: Cell): string => BE.map((b) => (c.n === 0 ? " " : c.lo > b ? "▲" : c.win > b ? "+" : "·")).join("");
const wn = (c: Cell): string => (c.n ? `${pct(c.win, 0).padStart(4)} (${String(c.n).padStart(4)})` : "   —      ");
let cellsShown = 0;
function line(label: string, xs: Call[]): string {
  const a = cell(xs);
  const h = [cell(H1(xs)), cell(H2(xs))];
  const t = [0, 1, 2].map((k) => cell(T3(xs, k)));
  cellsShown++;
  return (
    `  ${label.padEnd(22)} n=${String(a.n).padStart(4)} win ${pct(a.win).padStart(6)} floor ${pct(a.lo).padStart(6)} ${marks(a)}` +
    ` avg ${(a.avg >= 0 ? "+" : "") + a.avg.toFixed(3)}% | H1 ${wn(h[0]!)} H2 ${wn(h[1]!)} [H2 floor ${pct(h[1]!.lo)} ${marks(h[1]!)}]` +
    ` | thirds ${t.map(wn).join(" ")}`
  );
}
const EV = (win: number, payout: number): number => evPerCall(win, payout);
const permSplit = (xs: Call[], cut: number): { stat: number; p: number } =>
  permutationP(
    xs.map((c) => c.won),
    xs.map((c) => (c.drop < cut ? 0 : 1)),
    2,
    SHUFFLES,
    7
  );

// ───────── live ─────────
interface LiveRow { ts: number; symbol: Target; bet: "UP" | "DOWN"; barClose: number; alertPrice: number; settleAt: number; leadPct: number }
const liveRows = readFileSync("reports/fade-journal-rebuilt.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l) as LiveRow);
const live: Call[] = [];
const liveNotes: string[] = [];
for (const target of TARGETS) {
  const m1 = readJson<Candle[]>(`${target}-1m-live.json`);
  if (!m1) {
    liveNotes.push(`${target}: no 1m bars cached — live calls not scored`);
    continue;
  }
  const closes = [...m1].sort((a, b) => a.openTime - b.openTime);
  let scored = 0;
  for (const r of liveRows.filter((x) => x.symbol === target)) {
    let lo = 0;
    let hi = closes.length - 1;
    let k = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (closes[m]!.openTime + MIN <= r.settleAt) {
        k = m;
        lo = m + 1;
      } else hi = m - 1;
    }
    if (k < 0 || closes[k]!.openTime + MIN < r.settleAt - 2 * MIN) continue;
    const px = closes[k]!.close;
    const mv = (px / r.alertPrice - 1) * (r.bet === "UP" ? 1 : -1) * 100;
    live.push({ target, t: r.barClose, won: mv > 0, drop: -r.leadPct * 100, move: mv });
    scored++;
  }
  liveNotes.push(`${target}: ${scored} live alerts scored on OKX 1m closes`);
}
live.sort((a, b) => a.t - b.t);

// ───────── report ─────────
const L: string[] = [];
const say = (s = ""): void => void L.push(s);
const day = (t: number): string => new Date(t).toISOString().slice(0, 10);

say("FADE CORE TRIGGER: 1.5% vs 1.67% (and a grid) — research only (no alert, watcher, workflow or default changed; no trades)");
say(`Generated by scripts/fade-core-threshold.ts · ${new Date().toISOString().slice(0, 16)}Z`);
say(`Fade = DEFAULT_FADE_PARAMS with leadMovePct varied: CORE ≥T and BTC/ETH ≥0.15% down over 30m → bet UP for 30m (flat loses). OKX 5m, ${days}d, ${day(firstTime)} → ${day(lastTime)}.`);
say(`Halves split at ${day(mid)} (H1 = in-sample, H2 = out-of-sample). Thirds start ${[0, 1, 2].map((k) => day(firstTime + k * third)).join(", ")}.`);
say(`Breakevens: 52.6% (1.9x) · 54.1% (PRDT 1.85x) · 56.7% (Speed after fees, 1.76x). Marks per cell (52.6/54.1/56.7): ▲ Wilson floor above, + point estimate above, · below.`);
say("");
say("@@VERDICT@@");
say("");

// summary numbers reused below
const months1 = (mid - firstTime) / MONTH;
const months2 = (lastTime - mid) / MONTH;
interface Pick { thr: number; h1Win: number; h1UpM: number; h1n: number }
const h1Table: Pick[] = GRID.map((g) => {
  const c = cell(H1(runs.get(g)!));
  return { thr: g, h1Win: c.win, h1UpM: (c.n * EV(c.win, 1.85)) / months1, h1n: c.n };
});
const pickByUnits = [...h1Table].sort((a, b) => b.h1UpM - a.h1UpM)[0]!;
const pickByWin = [...h1Table].filter((p) => p.h1n >= 100).sort((a, b) => b.h1Win - a.h1Win)[0]!;

say("═════ 1. THRESHOLD GRID — scanner re-run at each trigger (what the watcher would fire) ═════");
for (const s of SCOPES) {
  say(`${s}`);
  for (const g of GRID) say(line(`run CORE ≥${g.toFixed(2)}%`, inScope(runs.get(g)!, s)));
}
say("");
say("Bands of the 1.5% run (calls the 1.5% watcher fires, split by CORE drop) — incl. the cap check");
for (const s of SCOPES) {
  say(`${s}`);
  for (const [a, b] of BANDS) say(line(`band ${a.toFixed(2)}–${Number.isFinite(b) ? b.toFixed(2) : "∞"}%`, band(inScope(base, s), a, b)));
}
const r167 = runs.get(1.67)!;
const kept167 = band(base, 1.67, Infinity);
say("");
say(`Note: the 1.67% re-run fires ${r167.length} calls; the 1.5% run's ≥1.67% band has ${kept167.length}. The difference is the one-position-at-a-time skip:`);
say(`a 1.5–1.67% call can block a later ≥1.67% bar inside its 30m hold. Re-run = what a 1.67% watcher would do; band = the same calls the 1.5% watcher already sends.`);
const baseKeys = new Set(base.map((c) => `${c.target}|${c.t}`));
const late = r167.filter((c) => !baseKeys.has(`${c.target}|${c.t}`));
say("Calls the 1.67% re-run fires that the 1.5% watcher never sends (same dump, CORE crosses 1.67% 5–25m after a 1.5% call):");
for (const s of SCOPES) say(line(`late re-fire ${s}`, inScope(late, s)));
say("");

say("═════ 2. OUT-OF-SAMPLE PICK — best threshold chosen on H1 only, scored on H2 ═════");
say("H1 (in-sample) per threshold, pooled:");
for (const p of h1Table) say(`  ≥${p.thr.toFixed(2)}%  H1 n=${String(p.h1n).padStart(4)}  win ${pct(p.h1Win)}  units/month @1.85x ${p.h1UpM.toFixed(2)}`);
const scoreH2 = (g: number): string => {
  const c = cell(H2(runs.get(g)!));
  return `H2 n=${c.n} win ${pct(c.win)} floor ${pct(c.lo)} upper ${pct(c.hi)} ${marks(c)} · ${(c.n / months2).toFixed(1)} calls/mo · ${((c.n * EV(c.win, 1.85)) / months2).toFixed(2)} u/mo @1.85x`;
};
say(`Pick by H1 units/month (the money objective): ≥${pickByUnits.thr}% → ${scoreH2(pickByUnits.thr)}`);
say(`Pick by H1 win rate (n≥100):                 ≥${pickByWin.thr}% → ${scoreH2(pickByWin.thr)}`);
const filtH1 = GRID.map((g) => {
  const c = cell(H1(band(base, g, Infinity)));
  return { thr: g, h1Win: c.win, h1UpM: (c.n * EV(c.win, 1.85)) / months1, h1n: c.n };
});
say("Variant: keep the 1.5% scanner but SKIP calls with CORE drop < T (a filter — no later re-fire in the same dump). H1, pooled:");
for (const p of filtH1) say(`  skip <${p.thr.toFixed(2)}%  H1 n=${String(p.h1n).padStart(4)}  win ${pct(p.h1Win)}  units/month @1.85x ${p.h1UpM.toFixed(2)}`);
const fPickU = [...filtH1].sort((a, b) => b.h1UpM - a.h1UpM)[0]!;
const fPickW = [...filtH1].filter((p) => p.h1n >= 100).sort((a, b) => b.h1Win - a.h1Win)[0]!;
const scoreF = (g: number): string => {
  const c = cell(H2(band(base, g, Infinity)));
  return `H2 n=${c.n} win ${pct(c.win)} floor ${pct(c.lo)} upper ${pct(c.hi)} ${marks(c)} · ${(c.n / months2).toFixed(1)} calls/mo · ${((c.n * EV(c.win, 1.85)) / months2).toFixed(2)} u/mo @1.85x`;
};
say(`Filter pick by H1 units/month: skip <${fPickU.thr}% → ${scoreF(fPickU.thr)}`);
say(`Filter pick by H1 win rate:    skip <${fPickW.thr}% → ${scoreF(fPickW.thr)}`);
say(`Filter at the user's 1.67%:     skip <1.67% → ${scoreF(1.67)}`);
say(`For reference, 1.5% (today):                  ≥1.5% → ${scoreH2(1.5)}`);
say(`The user's 1.67%:                             ≥1.67% → ${scoreH2(1.67)}`);
say("1.67% on halves and thirds (re-run), per asset:");
for (const s of SCOPES) say(line(`${s} ≥1.67%`, inScope(r167, s)));
say("");

say("═════ 3. THE CUT BUCKET — 1.5% run's calls a higher trigger would drop ═════");
for (const [a, b] of [
  [1.5, 1.67],
  [1.5, 1.6],
  [1.6, 1.75],
] as [number, number][]) {
  for (const s of SCOPES) {
    const xs = band(inScope(base, s), a, b);
    const all = cell(xs);
    const h2 = cell(H2(xs));
    const h1 = cell(H1(xs));
    say(
      `  ${a.toFixed(2)}–${b.toFixed(2)}% ${s.padEnd(8)} full n=${String(all.n).padStart(4)} win ${pct(all.win)} [${pct(all.lo)}, ${pct(all.hi)}] EV/call ${EV(all.win, 1.85).toFixed(3)}` +
        ` | H1 n=${h1.n} ${pct(h1.win)} | H2(OOS) n=${String(h2.n).padStart(3)} win ${pct(h2.win)} [${pct(h2.lo)}, ${pct(h2.hi)}] EV/call @1.85x ${EV(h2.win, 1.85).toFixed(3)} @1.76x ${EV(h2.win, 1.76).toFixed(3)} avg ${h2.avg.toFixed(3)}%`
    );
  }
}
say("Permutation p (two-sided, shuffle win/loss labels between 1.50–1.67 and ≥1.67 within the 1.5% run; " + SHUFFLES + " shuffles):");
for (const s of SCOPES) {
  const xs = inScope(base, s);
  const f = permSplit(xs, 1.67);
  const p1 = permSplit(H1(xs), 1.67);
  const p2 = permSplit(H2(xs), 1.67);
  say(`  ${s.padEnd(8)} full gap ${pct(f.stat)} p=${f.p.toFixed(4)} · H1 gap ${pct(p1.stat)} p=${p1.p.toFixed(4)} · H2 gap ${pct(p2.stat)} p=${p2.p.toFixed(4)}`);
}
say("");

say("═════ 4. LIVE ALERTS (reports/fade-journal-rebuilt.jsonl) — same split ═════");
say(`${liveNotes.join(" · ")}. Window ${live.length ? day(live[0]!.t) : "—"} → ${live.length ? day(live[live.length - 1]!.t) : "—"}: INSIDE the backtest's H2 / newest third — not independent of it.`);
const liveLine = (label: string, xs: Call[]): string => {
  const c = cell(xs);
  cellsShown++;
  return `  ${label.padEnd(24)} n=${String(c.n).padStart(3)} win ${pct(c.win).padStart(6)} floor ${pct(c.lo).padStart(6)} upper ${pct(c.hi).padStart(6)} ${marks(c)} avg ${Number.isFinite(c.avg) ? c.avg.toFixed(3) : "—"}%`;
};
for (const s of SCOPES) {
  const xs = inScope(live, s);
  say(`${s}`);
  say(liveLine("all live (≥1.5%)", xs));
  say(liveLine("cut 1.50–1.67%", band(xs, 1.5, 1.67)));
  say(liveLine("kept ≥1.67%", band(xs, 1.67, Infinity)));
  say(liveLine("cut 1.50–1.60%", band(xs, 1.5, 1.6)));
  say(liveLine("1.60–1.75%", band(xs, 1.6, 1.75)));
  say(liveLine("≥2.0%", band(xs, 2.0, Infinity)));
  say(liveLine("≥3.0%", band(xs, 3.0, Infinity)));
}
{
  const p = permSplit(live, 1.67);
  say(`  live permutation p (cut vs kept, pooled): gap ${pct(p.stat)} p=${p.p.toFixed(4)}`);
}
say("Live grid (alerts whose CORE drop ≥ T; a live 1.67% watcher could also have fired calls the 1.5% one skipped — not counted):");
for (const g of GRID) say(liveLine(`live ≥${g.toFixed(2)}%`, band(live, g, Infinity)));
say("");

say("═════ 5. MONEY — 1-unit stakes, units per month ═════");
say("EV per call = (payout−1)·win − (1−win). 1.85x = PRDT; 1.76x = Speed after fees.");
const money = (label: string, xs: Call[], mo: number, ref: Call[], share = "drops"): string => {
  const c = cell(xs);
  const cpm = c.n / mo;
  return `  ${label.padEnd(30)} ${cpm.toFixed(1).padStart(6)} calls/mo  win ${pct(c.win)}  ${(cpm * EV(c.win, 1.85)).toFixed(2).padStart(6)} u/mo @1.85x  ${(cpm * EV(c.win, 1.76)).toFixed(2).padStart(6)} u/mo @1.76x  ${share === "drops" ? `drops ${pct(1 - c.n / ref.length, 0)}` : `is ${pct(c.n / ref.length, 0)}`} of 1.5% calls`;
};
const picks = [...new Set([1.5, 1.67, pickByUnits.thr, pickByWin.thr])];
say("Full 540d:");
for (const g of picks) say(money(`≥${g}%${g === pickByUnits.thr ? " (H1 money pick)" : ""}${g === pickByWin.thr ? " (H1 win pick)" : ""}`, runs.get(g)!, months, base));
say("H2 only (out-of-sample):");
for (const g of picks) say(money(`≥${g}%`, H2(runs.get(g)!), months2, H2(base)));
say("Filter variant (1.5% scanner, skip calls with CORE drop < T; no re-fire):");
for (const g of [1.6, 1.67]) {
  say(money(`  skip <${g}% full`, band(base, g, Infinity), months, base));
  say(money(`  skip <${g}% H2`, band(H2(base), g, Infinity), months2, H2(base)));
}
say("The cut bucket on its own (1.5% run, 1.50–1.67%):");
say(money("  full", band(base, 1.5, 1.67), months, base, "is"));
say(money("  H2", band(H2(base), 1.5, 1.67), months2, H2(base), "is"));
say("");

say("═════ 6. STABILITY — rolling 90-day win rate, cut (1.50–1.67%) vs kept (≥1.67%), 1.5% run, pooled, step 30d ═════");
let keptAhead = 0;
let windows = 0;
const gaps: number[] = [];
for (let s = firstTime; s + 90 * DAY <= lastTime + DAY; s += 30 * DAY) {
  const xs = base.filter((c) => c.t >= s && c.t < s + 90 * DAY);
  const c = cell(band(xs, 1.5, 1.67));
  const k = cell(band(xs, 1.67, Infinity));
  windows++;
  if (k.win > c.win) keptAhead++;
  gaps.push(k.win - c.win);
  say(`  ${day(s)} → ${day(s + 90 * DAY)}  cut ${wn(c)}  kept ${wn(k)}  gap ${((k.win - c.win) * 100 >= 0 ? "+" : "") + ((k.win - c.win) * 100).toFixed(1)} pts`);
}
const gs = [...gaps].sort((a, b) => a - b);
say(`Kept ahead in ${keptAhead} of ${windows} overlapping windows; median gap ${(gs[Math.floor(gs.length / 2)]! * 100).toFixed(1)} pts, range ${(gs[0]! * 100).toFixed(1)} → ${(gs[gs.length - 1]! * 100).toFixed(1)} pts. (Windows overlap 2/3, so they are not independent.)`);
say("Non-overlapping 90d blocks:");
let blocksAhead = 0;
let blocks = 0;
for (let s = firstTime; s < lastTime; s += 90 * DAY) {
  const xs = base.filter((c) => c.t >= s && c.t < s + 90 * DAY);
  const c = cell(band(xs, 1.5, 1.67));
  const k = cell(band(xs, 1.67, Infinity));
  blocks++;
  if (k.win > c.win) blocksAhead++;
  say(`  ${day(s)}  cut ${wn(c)}  kept ${wn(k)}  gap ${((k.win - c.win) * 100).toFixed(1)} pts`);
}
say(`Kept ahead in ${blocksAhead} of ${blocks} non-overlapping blocks.`);
say("");

say("═════ MULTIPLE TESTING ═════");
say(`${cellsShown} rows printed (each with full/H1/H2/thirds). Main looks: ${GRID.length} thresholds + ${BANDS.length} bands, × 3 scopes = ${(GRID.length + BANDS.length) * 3}.`);
say("At α=0.05 about 1 in 20 rows clears a bar by chance; Bonferroni over the 48 main looks needs p < 0.001.");
say("The 1.67% cut-point itself was picked from the vol/sentiment study's terciles after looking, so its full-sample p is optimistic;");
say("the H2 numbers in section 2 and 3 carry the weight (but note: the tercile edges in that study were cut on H1, so H2 is a fair check).");

const summary = {
  months,
  months2,
  pickByUnits,
  pickByWin,
  grid: GRID.map((g) => ({ g, all: cell(runs.get(g)!), h1: cell(H1(runs.get(g)!)), h2: cell(H2(runs.get(g)!)) })),
  cut: { all: cell(band(base, 1.5, 1.67)), h2: cell(H2(band(base, 1.5, 1.67))) },
  live: { all: cell(live), cut: cell(band(live, 1.5, 1.67)), kept: cell(band(live, 1.67, Infinity)) },
};
writeFileSync(join(cacheDir, "core-threshold-summary.json"), JSON.stringify(summary, null, 1));
let text = L.join("\n");
const vPath = "scripts/fade-core-threshold-verdict.txt";
if (existsSync(vPath)) text = text.replace("@@VERDICT@@", readFileSync(vPath, "utf8").trimEnd());
writeFileSync(outPath, text + "\n");
console.error(`[study] wrote ${outPath}`);
