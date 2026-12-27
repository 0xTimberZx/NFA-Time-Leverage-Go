// 8-hour directional edge study, BTCUSDT + ETHUSDT. Research only: reads the
// cache written by scripts/edge-8h-fetch.ts, prints a report, changes nothing.
//
//   npx tsx scripts/edge-8h.ts --cache <dir> > reports/edge-8h-YYYY-MM-DD.txt
//
// Bet UP or DOWN at a bar close, settle on the close 8h later, flat loses; one
// position at a time per cell (cooldown 8h). For each rule × asset × side the
// parameters are picked on the FIRST calendar half only (best 95% Wilson floor,
// ≥ minN events), and the second half is the out-of-sample number. PASS (per
// breakeven) = OOS floor above it AND every half and third headline above it.
// The VERDICT section is a placeholder (@@VERDICT@@) filled in by hand from the table.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Candle } from "../src/feed/binance.js";
import {
  HOUR,
  HOLD_MS,
  clusterSignals,
  closeMap,
  pickOnFirstHalf,
  rallyOiDownTimes,
  randomTimes,
  scoreSignals,
  seriesAt,
  sessionMoves,
  speedMultiple,
  stats,
  verdict,
  type Candidate,
  type Scored,
  type Side,
  type Stats,
  type Verdict,
} from "../src/analysis/edge8h.js";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1] ?? "");
const cache = args.get("cache");
if (!cache) throw new Error("--cache <dir> is required");
const load = <T>(name: string): T => JSON.parse(readFileSync(join(cache, name), "utf8")) as T;
const meta = load<{ end: number; days: number; fetchedAt: number }>("meta.json");
const END = meta.end;
const OI_1H_LAG = HOUR;
const WINDOW_FROM = END - 540 * 24 * HOUR; // candle families use exactly the last 540 days
const ASSETS = (args.get("assets") ?? "BTCUSDT,ETHUSDT").split(",");

// Speed Markets fees read from SpeedMarketsAMM (Arbitrum) by eth_call on 2026-12-27; see report header.
const SPEED_LP_FEE = 0.1163;
const SPEED_SAFEBOX = 0.02;
const SPEED_BE = 1 / speedMultiple(SPEED_LP_FEE, SPEED_SAFEBOX);
const BES = [1 / 1.9, 1 / 1.85, SPEED_BE];
const BE_LABEL = ["52.6% (1.9x)", "54.1% (PRDT Pro 1.85x)", `${(SPEED_BE * 100).toFixed(1)}% (Speed 8h)`];

const pct = (x: number, d = 1) => `${(x * 100).toFixed(d)}%`;
const iso = (t: number) => new Date(t).toISOString().slice(0, 16).replace("T", " ");
const day = (t: number) => new Date(t).toISOString().slice(0, 10);
const sideName = (s: Side) => (s === 1 ? "UP" : "DOWN");
const pad = (s: string, n: number) => (s.length >= n ? s : s + " ".repeat(n - s.length));
const lpad = (s: string, n: number) => (s.length >= n ? s : " ".repeat(n - s.length) + s);
const st = (s: Stats) => (s.n === 0 ? "n=0" : `n=${s.n} ${pct(s.win)} (floor ${pct(s.floor)})`);
const head = (s: Stats) => (s.n === 0 ? "  —  " : `${pct(s.win, 0)}/${s.n}`);

let cellsChecked = 0;
interface Row {
  family: string;
  rule: string;
  asset: string;
  side: string;
  chosen: string;
  window: string;
  v: Verdict;
  grid?: { label: string; is: Stats; oos: Stats }[];
}
const rows: Row[] = [];
const details: string[] = [];

/** Run a grid for one rule × asset × side: pick on the first half, verdict on the window. */
function runCell(family: string, rule: string, asset: string, side: string, cands: Candidate[], from: number, to: number, minN: number): Row {
  cellsChecked += cands.length;
  const mid = from + (to - from) / 2;
  const chosen = pickOnFirstHalf(cands, from, mid, minN)!;
  const v = verdict(chosen.scored, from, to, BES);
  const grid = cands.map((c) => {
    const inWin = c.scored.filter((x) => x.t >= from && x.t < to);
    return { label: c.label, is: stats(inWin.filter((x) => x.t < mid)), oos: stats(inWin.filter((x) => x.t >= mid)) };
  });
  const row: Row = { family, rule, asset, side, chosen: cands.length > 1 ? chosen.label : "—", window: `${day(from)} → ${day(to)}`, v, grid: cands.length > 1 ? grid : undefined };
  rows.push(row);
  return row;
}

function hourTimes(from: number, to: number): number[] {
  const out: number[] = [];
  for (let t = Math.ceil(from / HOUR) * HOUR; t < to; t += HOUR) out.push(t);
  return out;
}
function coverage(name: string, ts: number[]): string {
  if (ts.length === 0) return `  ${pad(name, 34)} none`;
  return `  ${pad(name, 34)} ${iso(ts[0]!)} → ${iso(ts[ts.length - 1]!)}  (${ts.length} points, ${((ts[ts.length - 1]! - ts[0]!) / 86_400_000).toFixed(1)} days)`;
}

const coverageLines: string[] = [];
const semanticsLines: string[] = [];
const fundingLines: string[] = [];
const aggLines: string[] = [];

for (const asset of ASSETS) {
  const base = asset.replace(/USDT$/, "");
  const bars1h = load<Candle[]>(`${asset}-1h.json`);
  const bars15 = load<Candle[]>(`${asset}-15m.json`);
  let bars5: Candle[] = [];
  try {
    bars5 = load<Candle[]>(`${asset}-5m.json`);
  } catch {
    /* optional */
  }
  const okx1h = load<{ t: number; oiCcy: number }[]>(`${asset}-oi-okx-1h.json`);
  const okx1d = load<{ t: number; oiCcy: number }[]>(`${asset}-oi-okx-1d.json`);
  const gate1h = load<{ t: number; oi: number }[]>(`${asset}-oi-gate-1h.json`);
  const gate5m = load<{ t: number; oi: number }[]>(`${asset}-oi-gate-5m.json`);
  const fundOkx = load<{ t: number; rate: number }[]>(`${asset}-fund-okx.json`);
  const fundGate = load<{ t: number; rate: number }[]>(`${asset}-fund-gate.json`);
  const c1h = closeMap(bars1h);
  const c15 = closeMap(bars15);
  let okx5m: { t: number; oiCcy: number }[] = [];
  try {
    okx5m = load<{ t: number; oiCcy: number }[]>(`${asset}-oi-okx-5m.json`);
  } catch {
    /* optional */
  }

  coverageLines.push(`${asset}`);
  coverageLines.push(coverage("OKX spot 1h candles", bars1h.map((b) => b.openTime)));
  coverageLines.push(coverage("OKX spot 15m candles", bars15.map((b) => b.openTime)));
  coverageLines.push(coverage("OKX spot 5m candles", bars5.map((b) => b.openTime)));
  coverageLines.push(coverage("OI  OKX rubik 1H (swap)", okx1h.map((p) => p.t)));
  coverageLines.push(coverage("OI  OKX rubik 1D (swap)", okx1d.map((p) => p.t)));
  coverageLines.push(coverage("OI  Gate contract_stats 1h (perp)", gate1h.map((p) => p.t)));
  coverageLines.push(coverage("Funding OKX (8h)", fundOkx.map((p) => p.t)));
  coverageLines.push(coverage("Funding Gate (8h)", fundGate.map((p) => p.t)));

  // --- timestamp semantics checks (no look-ahead) ---
  {
    const g5 = new Map(gate5m.map((p) => [p.t, p.oi]));
    let same0 = 0;
    let same55 = 0;
    let n = 0;
    for (const p of gate1h) {
      if (!g5.has(p.t) || !g5.has(p.t + 55 * 60_000)) continue;
      n++;
      if (g5.get(p.t) === p.oi) same0++;
      if (g5.get(p.t + 55 * 60_000) === p.oi) same55++;
    }
    semanticsLines.push(`  ${asset} Gate 1h vs 5m (last 3 days, ${n} hours): 1h value equals the 5m value at the SAME stamp ${same0}/${n}, at stamp+55m ${same55}/${n}.`);
    {
      const o5 = new Map(okx5m.map((p) => [p.t, p.oiCcy]));
      let a0 = 0;
      let a55 = 0;
      let an = 0;
      for (const p of okx1h) {
        if (!o5.has(p.t) || !o5.has(p.t + 55 * 60_000)) continue;
        an++;
        if (o5.get(p.t) === p.oiCcy) a0++;
        if (o5.get(p.t + 55 * 60_000) === p.oiCcy) a55++;
      }
      semanticsLines.push(`  ${asset} OKX 1H vs 5m (${an} hours): 1H value equals the 5m value at the SAME stamp ${a0}/${an}, at stamp+55m ${a55}/${an}.`);
    }
    const o1 = new Map(okx1h.map((p) => [p.t, p.oiCcy]));
    let d0 = 0;
    let d23 = 0;
    let dn = 0;
    for (const p of okx1d) {
      if (!o1.has(p.t) || !o1.has(p.t + 23 * HOUR)) continue;
      dn++;
      if (Math.abs(o1.get(p.t)! / p.oiCcy - 1) < 1e-9) d0++;
      if (Math.abs(o1.get(p.t + 23 * HOUR)! / p.oiCcy - 1) < 1e-9) d23++;
    }
    semanticsLines.push(`  ${asset} OKX 1D vs 1H (${dn} days): 1D value equals the 1H value at the SAME stamp ${d0}/${dn}, at stamp+23h ${d23}/${dn}. Daily stamps fall at ${new Date(okx1d[0]!.t).toISOString().slice(11, 16)} UTC.`);
    (globalThis as Record<string, unknown>)[`okx1dLag_${asset}`] = d23 > d0 ? 24 * HOUR : 0;
  }

  // ===================== Family 1: shorts-closing rally (Gate 1h OI) =====================
  // An hourly OI stamp T holds the END-of-hour reading (checked above), so it is first usable at T + 1h.
  const gateAt = seriesAt(gate1h.map((p) => ({ t: p.t + OI_1H_LAG, v: p.oi })), 0);
  const f1from = gate1h[0]!.t + OI_1H_LAG + 48 * HOUR;
  const f1to = END - HOLD_MS;
  const f1times = hourTimes(f1from, f1to);
  const Ns = [12, 24, 48];
  const Xs = [0.01, 0.02, 0.03];
  const Ys = [0.03, 0.05, 0.08];
  const f1Chosen: Record<string, { n: number; x: number; y: number }> = {};
  for (const side of [-1, 1] as Side[]) {
    const cands: (Candidate & { n: number; x: number; y: number })[] = [];
    for (const n of Ns) for (const x of Xs) for (const y of Ys) {
      const ts = rallyOiDownTimes(f1times, c1h, gateAt, n, x, y);
      cands.push({ label: `N=${n}h X=${x * 100}% Y=${y * 100}%`, scored: scoreSignals(ts.map((t) => ({ t, side })), c1h), n, x, y });
    }
    const row = runCell("1 shorts-closing (Gate OI 1h)", side === -1 ? "rally+OI↓ → fade" : "rally+OI↓ → continue", asset, sideName(side), cands, f1from, f1to, 10);
    const ch = cands.find((c) => c.label === row.chosen) ?? cands[0]!;
    f1Chosen[sideName(side)] = { n: ch.n, x: ch.x, y: ch.y };
    // Funding split on the chosen parameters (descriptive, whole window).
    const fAt = seriesAt(fundGate.map((p) => ({ t: p.t, v: p.rate })), 9 * HOUR);
    const groups: Record<string, Scored[]> = { "funding ≤ 0.005% (near zero/neg)": [], "funding > 0.005% (positive)": [], "funding unknown": [] };
    for (const s of ch.scored) {
      const f = fAt(s.t);
      groups[f === undefined ? "funding unknown" : f > 0.00005 ? "funding > 0.005% (positive)" : "funding ≤ 0.005% (near zero/neg)"]!.push(s);
    }
    cellsChecked += 2;
    fundingLines.push(`  ${asset} ${sideName(side)} (${ch.label}): ` + Object.entries(groups).filter(([, v]) => v.length).map(([k, v]) => `${k}: ${st(stats(v))} [halves ${verdict(v, f1from, f1to, BES).halves.map(head).join(" ")}]`).join(" | "));
  }
  // Aggregate OI (OKX + Gate, in coins) over OKX 1H's depth, chosen params applied as a check.
  {
    const gc = base === "BTC" ? 0.0001 : 0.01; // Gate quanto_multiplier (contracts → coins), read from /futures/usdt/contracts/<C> on 2026-12-27
    const okAt = seriesAt(okx1h.map((p) => ({ t: p.t + OI_1H_LAG, v: p.oiCcy })), 0);
    const aggAt = (t: number) => {
      const a = okAt(t);
      const g = gateAt(t);
      return a === undefined || g === undefined ? undefined : a + g * gc;
    };
    const from = Math.max(okx1h[0]!.t, gate1h[0]!.t) + OI_1H_LAG + 48 * HOUR;
    const times = hourTimes(from, f1to);
    for (const side of [-1, 1] as Side[]) {
      const p = f1Chosen[sideName(side)]!;
      const ts = rallyOiDownTimes(times, c1h, aggAt, p.n, p.x, p.y);
      const sc = scoreSignals(ts.map((t) => ({ t, side })), c1h);
      cellsChecked += 1;
      const v = verdict(sc, from, f1to, BES);
      aggLines.push(`  ${asset} ${pad(sideName(side), 4)} N=${p.n}h X=${p.x * 100}% Y=${p.y * 100}%  ${day(from)} → ${day(f1to)}: ${st(v.full)}; halves ${v.halves.map(head).join(" ")}`);
      // Same window, Gate-only OI, for a like-for-like comparison.
      const ts2 = rallyOiDownTimes(times, c1h, gateAt, p.n, p.x, p.y);
      const v2 = verdict(scoreSignals(ts2.map((t) => ({ t, side })), c1h), from, f1to, BES);
      aggLines.push(`  ${" ".repeat(asset.length)} ${pad("", 4)} same window, Gate-only OI:                 ${st(v2.full)}`);
    }
  }

  // ===================== Family 1d: shorts-closing rally on OKX daily OI (540d) =====================
  {
    const lag = (globalThis as Record<string, unknown>)[`okx1dLag_${asset}`] as number;
    // A 1D point is usable from (stamp + lag): if it equals the end-of-day 1H value, it is only known a day later.
    const pts = okx1d.map((p) => ({ t: p.t + lag, v: p.oiCcy }));
    const dAt = seriesAt(pts, 0);
    const from = Math.max(pts[0]!.t + 48 * HOUR, bars1h[0]!.openTime + 48 * HOUR, WINDOW_FROM);
    const times = pts.map((p) => p.t).filter((t) => t >= from && t < END - HOLD_MS);
    for (const side of [-1, 1] as Side[]) {
      const cands: Candidate[] = [];
      for (const n of [24, 48]) for (const x of Xs) for (const y of Ys) {
        const ts = rallyOiDownTimes(times, c1h, dAt, n, x, y);
        cands.push({ label: `N=${n}h X=${x * 100}% Y=${y * 100}%`, scored: scoreSignals(ts.map((t) => ({ t, side })), c1h) });
      }
      runCell("1d shorts-closing (OKX OI 1D, once a day)", side === -1 ? "rally+OI↓ → fade" : "rally+OI↓ → continue", asset, sideName(side), cands, from, END - HOLD_MS, 10);
    }
  }

  // ===================== Family 2: volume clusters (15m) =====================
  {
    const cs = clusterSignals(bars15);
    const from = Math.max(bars15[288]!.closeTime + 1, WINDOW_FROM);
    const to = END - HOLD_MS;
    const one = (rule: string, side: Side, sigs: { t: number; side: Side }[]) =>
      runCell("2 volume clusters (15m, top-3 nodes, 3d)", rule, asset, sideName(side), [{ label: "fixed", scored: scoreSignals(sigs, c15) }], from, to, 10);
    one("(a) node touched from above → bounce", 1, cs.fromAbove.map((t) => ({ t, side: 1 })));
    one("(a) node touched from above → break", -1, cs.fromAbove.map((t) => ({ t, side: -1 })));
    one("(b) node touched from below → reject", -1, cs.fromBelow.map((t) => ({ t, side: -1 })));
    one("(b) node touched from below → break", 1, cs.fromBelow.map((t) => ({ t, side: 1 })));
    const toward = scoreSignals(cs.magnet, c15);
    runCell("2 volume clusters (15m, top-3 nodes, 3d)", "(c) magnet: nearest node 1–3% → toward", asset, "toward", [{ label: "fixed", scored: toward }], from, to, 10);
    const away = scoreSignals(cs.magnet.map((s) => ({ t: s.t, side: (s.side * -1) as Side })), c15);
    runCell("2 volume clusters (15m, top-3 nodes, 3d)", "(c) magnet: nearest node 1–3% → away", asset, "away", [{ label: "fixed", scored: away }], from, to, 10);
    details.push(`  ${asset}: raw signals (before cooldown) — from above ${cs.fromAbove.length}, from below ${cs.fromBelow.length}, magnet bars ${cs.magnet.length} (toward UP ${cs.magnet.filter((s) => s.side === 1).length} / DOWN ${cs.magnet.filter((s) => s.side === -1).length}).`);
  }

  // ===================== Family 3: session moves (1h) =====================
  {
    const from = Math.max(bars1h[0]!.openTime, WINDOW_FROM);
    const to = END - HOLD_MS;
    for (const [name, s0, s1] of [["Asia 00–08 → bet 08–16", 0, 8], ["London 08–13 → bet 13–21", 8, 13]] as const) {
      const moves = sessionMoves(bars1h, s0, s1);
      for (const mode of ["continue", "reverse"] as const) {
        const cands: Candidate[] = [0.005, 0.01, 0.015, 0.02].map((x) => ({
          label: `|move| ≥ ${x * 100}%`,
          scored: scoreSignals(moves.filter((m) => Math.abs(m.move) >= x).map((m) => ({ t: m.t, side: ((m.move > 0 ? 1 : -1) * (mode === "continue" ? 1 : -1)) as Side })), c1h),
        }));
        runCell("3 session moves (1h)", `${name}, ${mode}`, asset, mode, cands, from, to, 15);
      }
    }
  }

  // ===================== Family 4: control =====================
  {
    const from = Math.max(bars1h[0]!.openTime + HOUR, WINDOW_FROM);
    const to = END - HOLD_MS;
    const times = hourTimes(from, to).filter((t) => c1h.has(t) && c1h.has(t + HOLD_MS));
    const rnd = randomTimes(times, 2000, 20261227);
    runCell("4 control", "random hours (seed 20261227, 2,000 draws), cooldown 8h", asset, "UP", [{ label: "fixed", scored: scoreSignals(rnd.map((t) => ({ t, side: 1 })), c1h) }], from, to, 10);
    runCell("4 control", "random hours (2,000 draws), no cooldown", asset, "UP", [{ label: "fixed", scored: scoreSignals(rnd.map((t) => ({ t, side: 1 })), c1h, HOLD_MS, 0) }], from, to, 10);
    runCell("4 control", "plain 8h up-rate, every hour (overlapping)", asset, "UP", [{ label: "fixed", scored: scoreSignals(times.map((t) => ({ t, side: 1 })), c1h, HOLD_MS, 0) }], from, to, 10);
    const blocks = times.filter((t) => (t / HOUR) % 8 === 0);
    runCell("4 control", "plain 8h up-rate, 00/08/16 UTC blocks (non-overlapping)", asset, "UP", [{ label: "fixed", scored: scoreSignals(blocks.map((t) => ({ t, side: 1 })), c1h) }], from, to, 10);
  }
}

// ============================== report ==============================
const out: string[] = [];
const P = (s = "") => out.push(s);
P(`# 8-hour directional edge study — BTCUSDT, ETHUSDT — generated ${new Date().toISOString().slice(0, 16)}Z (data end ${iso(END)} UTC)`);
P(`# Research only: no alert, watcher, workflow, default or trade was touched. Script: scripts/edge-8h.ts (data: scripts/edge-8h-fetch.ts).`);
P(`# Bet UP/DOWN at a bar close, settle on the bar close exactly 8h later (OKX spot), flat loses. One position at a time per`);
P(`# cell, cooldown 8h. Parameters picked on the FIRST calendar half only (best Wilson 95% floor among grid points with`);
P(`# ≥ minN first-half events); the SECOND half is the out-of-sample (OOS) number. PASS = OOS floor > breakeven AND every`);
P(`# half and third headline (calendar slices of the rule's window) > breakeven.`);
P(`# Breakevens: ${BE_LABEL.join(" · ")}.`);
P(`#   Speed Markets: SpeedMarketsAMM 0x02D0…4FA3 on Arbitrum, eth_call via arb1.arbitrum.io on 2026-12-27:`);
P(`#   timeThresholdsForFees = [1,3,10,15,30] (minutes) → lpFees = [9.11%, 11.63%, 11.63%, 11.63%, 11.63%]; default lpFee`);
P(`#   11.63% beyond the last threshold, so delta 28800s (480 min) pays 11.63% + safeBoxImpact 2% = 13.63% on top of the`);
P(`#   buy-in → 2/1.1363 = 1.760x → breakeven ${pct(SPEED_BE, 2)} (the brief's 56.7% rounds the same thing; maxSkewImpact 10%`);
P(`#   can only add to it). maximalTimeToMaturity = 86400s, so an 8h market is allowed.`);
P(`# Cells checked (every grid point × asset × side, plus checks/splits): ${cellsChecked}.`);
P();
P(`═══════ SUMMARY TABLE (chosen parameters; OOS = second half; halves/thirds = win%/events) ═══════`);
P(
  `${pad("family · rule", 62)} ${pad("asset", 7)} ${pad("side", 8)} ${pad("chosen (1st half)", 22)} ${pad("IS (1st half)", 26)} ${pad("OOS (2nd half)", 26)} ${pad("halves", 15)} ${pad("thirds", 22)} ${lpad("avg", 7)} ${lpad("median", 7)}  PASS 52.6/54.1/${(SPEED_BE * 100).toFixed(1)}`
);
for (const r of rows) {
  P(
    `${pad(`${r.family.split(" ")[0]} ${r.rule}`, 62)} ${pad(r.asset, 7)} ${pad(r.side, 8)} ${pad(r.chosen, 22)} ${pad(st(r.v.is), 26)} ${pad(st(r.v.oos), 26)} ${pad(r.v.halves.map(head).join(" "), 15)} ${pad(r.v.thirds.map(head).join(" "), 22)} ${lpad(pct(r.v.full.avg, 2), 7)} ${lpad(pct(r.v.full.median, 2), 7)}  ${r.v.pass.map((p) => (p ? "PASS" : " -  ")).join(" ")}`
  );
}
P();
const passes = rows.filter((r) => r.v.pass[0] && !r.family.startsWith("4"));
const oosAbove = rows.filter((r) => !r.family.startsWith("4") && r.v.oos.n > 0 && r.v.oos.floor > BES[0]!);
P(`═══════ VERDICT ═══════`);
P(`@@VERDICT@@`);
P(`(computed: ${passes.length} non-control rows PASS at 52.6%: ${passes.map((r) => `${r.rule} ${r.asset} ${r.side}`).join("; ") || "none"}; ${oosAbove.length} non-control rows have an OOS floor above 52.6%.)`);
P();
P(`═══════ DATA COVERAGE (how far back each source goes) ═══════`);
out.push(...coverageLines);
P(`  Bybit v5 (open-interest intervalTime=1h, funding history): NOT reachable from this network — api.bybit.com answers`);
P(`  "CloudFront … block access from your country" (403). Skipped. Binance futures data is refused by this session's proxy.`);
P(`  OKX 1H OI only reaches back ~2 months, so the 1h OI family uses Gate's 1h OI (the deepest free hourly OI reachable:`);
P(`  its API caps history at 180 days) as the main series; the OKX+Gate aggregate is a check on the ~2-month overlap; and a`);
P(`  once-a-day variant uses OKX 1D OI across the full 540 days. "Aggregate OI" in the brief is therefore at best two venues.`);
P(`  5m candles were fetched as asked but are not needed: every entry and settle sits on a 1h or 15m boundary and is read`);
P(`  exactly from those bars.`);
P();
P(`  Timestamp checks (to rule out look-ahead):`);
out.push(...semanticsLines);
P(`  → Hourly OI stamps (Gate and OKX) hold the END-of-hour reading, so every 1h OI point is used only from stamp + 1h`);
P(`    (using them at their own stamp would peek ~1h ahead; the newest, still-forming hour is never used).`);
P(`  → OKX 1D points are used only from stamp + lag, where lag = 24h if the 1D value equals the END-of-day 1H value.`);
P();
P(`═══════ DETAILS ═══════`);
P(`Family 1 funding split (chosen parameters, whole Gate window; Gate funding at the latest settlement ≤ entry):`);
out.push(...fundingLines);
P();
P(`Family 1 aggregate-OI check (OKX + Gate open interest in coins; chosen parameters from the Gate-only first half):`);
out.push(...aggLines);
P();
P(`Family 2 signal counts:`);
out.push(...details);
P();
P(`Full grids (IS = first half, OOS = second half; picks use IS only):`);
for (const r of rows) {
  if (!r.grid) continue;
  P(`  ${r.family} · ${r.rule} · ${r.asset} · ${r.side} · window ${r.window} · chosen ${r.chosen}`);
  for (const g of r.grid) P(`    ${pad(g.label, 24)} IS ${pad(st(g.is), 26)} OOS ${st(g.oos)}`);
}
P();
P(`Per-row windows and full-window numbers:`);
for (const r of rows) P(`  ${pad(`${r.family} · ${r.rule}`, 100)} ${pad(r.asset, 7)} ${pad(r.side, 8)} ${r.window}  full ${st(r.v.full)}`);
process.stdout.write(out.join("\n") + "\n");
