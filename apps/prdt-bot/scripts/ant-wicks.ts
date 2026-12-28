// ANT (Anthropic, Nasdaq: ANT) perp wick study: are last-price wicks run toward estimated
// liquidation levels beyond what the reference (index) price does? Research only.
// It uses public market data cached by scripts/ant-wicks-fetch.ts. It places no orders and sends no alerts.
//
// Usage: npx tsx scripts/ant-wicks.ts --cache <dir> [--out file] [--from ISO] [--to ISO] [--iters N]
//
// Markets (last price vs that venue's own index price, 1m bars at the same timestamps):
//   OKX ANT, KuCoin ANT, Gate ANT (only the last ~6.9 days exist), WEEX ANT vs the OKX index (if cached)
//   controls: OKX BTC-USDT-SWAP, KuCoin XBTUSDTM, WEEX BTCUSDT vs the OKX BTC index (if cached)
// Tests 1–5 follow the brief in the report. Liquidation bands are ESTIMATES built only from public
// bars (volume nodes as in src/analysis/clusters.ts + swing highs/lows), never from anyone's positions.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { volumeNodes } from "../src/analysis/clusters.js";
import type { Candle } from "../src/feed/binance.js";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1] ?? "");
const cache = args.get("cache") ?? "/tmp/ant-wicks-cache";
const FROM = Date.parse(args.get("from") ?? "2026-12-14T00:00:00Z");
const TO = Date.parse(args.get("to") ?? "2026-12-28T16:00:00Z");
const ITERS = Number(args.get("iters") ?? 2000);
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

interface Bar { t: number; o: number; h: number; l: number; c: number; v: number }
const load = <T>(name: string): T | null => {
  const p = join(cache, `${name}.json`);
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as T) : null;
};

// ---------- small helpers ----------
let seed = 0x5eed;
const rnd = () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pct = (x: number, d = 2) => (Number.isFinite(x) ? `${(x * 100).toFixed(d)}%` : "n/a");
const q = (xs: number[], p: number) => { if (xs.length === 0) return NaN; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.max(0, Math.floor(p * (s.length - 1))))]!; };
const med = (xs: number[]) => q(xs, 0.5);
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const pad = (s: string | number, n: number) => String(s).padStart(n);
const padr = (s: string | number, n: number) => String(s).padEnd(n);
const out: string[] = [];
const say = (s = "") => { out.push(s); };

// ---------- sessions (US/Eastern = UTC−5 in December; Nasdaq holiday Dec 25, early close Dec 24 13:00) ----------
type Session = "rth" | "ext" | "overnight" | "weekend" | "holiday";
const SESSIONS: Session[] = ["rth", "ext", "overnight", "weekend", "holiday"];
function session(t: number): Session {
  const et = new Date(t - 5 * HOUR);
  const y = et.getUTCFullYear(), mo = et.getUTCMonth() + 1, d = et.getUTCDate(), wd = et.getUTCDay();
  const m = et.getUTCHours() * 60 + et.getUTCMinutes();
  const key = `${y}-${mo}-${d}`;
  if (key === "2026-12-24" && m >= 13 * 60) return "holiday";
  if (key === "2026-12-25" || key === "2026-12-26") return "holiday";
  if (wd === 0 || wd === 6) return "weekend";
  if (key === "2026-12-24") return m >= 570 ? "rth" : m >= 240 ? "ext" : "overnight";
  if (m >= 570 && m < 960) return "rth";
  if ((m >= 240 && m < 570) || (m >= 960 && m < 1200)) return "ext";
  return "overnight";
}

// ---------- markets ----------
interface Market { name: string; asset: "ANT" | "BTC"; last: Bar[]; ref: Bar[]; mark: Bar[] | null; refName: string }
function mk(name: string, asset: "ANT" | "BTC", last: string, ref: string, mark: string | null, refName: string): Market | null {
  const L = load<Bar[]>(last), R = load<Bar[]>(ref);
  if (!L || !R || L.length === 0 || R.length === 0) return null;
  return { name, asset, last: L, ref: R, mark: mark ? load<Bar[]>(mark) : null, refName };
}
const markets = [
  mk("OKX ANT", "ANT", "okx-ant-last", "okx-ant-index", "okx-ant-mark", "OKX ANTHROPIC-USDT index"),
  mk("KuCoin ANT", "ANT", "kc-ant-last", "kc-ant-index", null, "KuCoin .KANTUSDT index"),
  mk("Gate ANT", "ANT", "gate-ant-last", "gate-ant-index", "gate-ant-mark", "Gate index_ANT_USDT"),
  mk("WEEX ANT", "ANT", "weex-ant-last", "weex-ant-index", "weex-ant-mark", "WEEX ANTUSDT index"),
  mk("WEEX ANT vs OKX idx", "ANT", "weex-ant-last", "okx-ant-index", "weex-ant-mark", "OKX ANTHROPIC-USDT index (cross-venue)"),
  // venue vs venue: same-minute last-price high/low against OKX's last-price high/low
  mk("WEEX ANT vs OKX last", "ANT", "weex-ant-last", "okx-ant-last", null, "OKX ANTHROPIC-USDT-SWAP last (cross-venue)"),
  mk("KuCoin ANT vs OKX last", "ANT", "kc-ant-last", "okx-ant-last", null, "OKX ANTHROPIC-USDT-SWAP last (cross-venue)"),
  mk("WEEX BTC vs OKX last (ctl)", "BTC", "weex-btc-last", "okx-btc-last", null, "OKX BTC-USDT-SWAP last (cross-venue)"),
  mk("OKX BTC (ctl)", "BTC", "okx-btc-last", "okx-btc-index", "okx-btc-mark", "OKX BTC-USDT index"),
  mk("KuCoin BTC (ctl)", "BTC", "kc-btc-last", "kc-btc-index", null, "KuCoin .KXBTUSDT index"),
  mk("WEEX BTC (ctl)", "BTC", "weex-btc-last", "weex-btc-index", "weex-btc-mark", "WEEX BTCUSDT index"),
].filter((m): m is Market => m !== null);

interface Row { t: number; s: Session; L: Bar; R: Bar; M: Bar | null; up: number; dn: number; wick: number; side: 1 | -1 }
function align(m: Market, step: 1 | 5): Row[] {
  const agg = (bars: Bar[]) => {
    if (step === 1) return new Map(bars.map((b) => [b.t, b]));
    const g = new Map<number, Bar[]>();
    for (const b of bars) { const k = Math.floor(b.t / (5 * MIN)) * 5 * MIN; (g.get(k) ?? g.set(k, []).get(k)!).push(b); }
    const r = new Map<number, Bar>();
    for (const [k, bs] of g) {
      if (bs.length !== 5) continue;
      bs.sort((a, b) => a.t - b.t);
      r.set(k, { t: k, o: bs[0]!.o, c: bs[4]!.c, h: Math.max(...bs.map((b) => b.h)), l: Math.min(...bs.map((b) => b.l)), v: bs.reduce((a, b) => a + b.v, 0) });
    }
    return r;
  };
  const L = agg(m.last), R = agg(m.ref), M = m.mark ? agg(m.mark) : null;
  const rows: Row[] = [];
  for (const [t, l] of L) {
    const r = R.get(t);
    if (!r || t < FROM || t >= TO || !(r.h > 0 && r.l > 0 && l.l > 0)) continue;
    const up = l.h / r.h - 1, dn = r.l / l.l - 1;
    rows.push({ t, s: session(t), L: l, R: r, M: M?.get(t) ?? null, up, dn, wick: Math.max(up, dn), side: up >= dn ? 1 : -1 });
  }
  return rows.sort((a, b) => a.t - b.t);
}

// ---------- Test 1 ----------
const TH = [0.003, 0.005, 0.01, 0.02];
function dist(rows: Row[]) {
  const w = rows.map((r) => r.wick);
  return `${pad(rows.length, 6)} ${pad(pct(q(w, 0.5), 3), 8)} ${pad(pct(q(w, 0.9), 3), 8)} ${pad(pct(q(w, 0.99), 3), 8)} ${pad(pct(Math.max(...w, -Infinity), 2), 8)}` +
    TH.map((th) => pad(pct(w.filter((x) => x > th).length / Math.max(1, w.length), 3), 9)).join("");
}
const DIST_HDR = `${padr("market / session", 34)} ${pad("bars", 6)} ${pad("p50", 8)} ${pad("p90", 8)} ${pad("p99", 8)} ${pad("max", 8)}${TH.map((t) => pad(`>${(t * 100).toFixed(1)}%`, 9)).join("")}`;

// ---------- events (deduped: biggest wick within any 5-minute run) ----------
function events(rows: Row[], pred: (r: Row) => boolean): number[] {
  const idx: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (!pred(rows[i]!)) continue;
    const j = idx[idx.length - 1];
    if (j !== undefined && rows[i]!.t - rows[j]!.t <= 5 * MIN) { if (rows[i]!.wick > rows[j]!.wick) idx[idx.length - 1] = i; } else idx.push(i);
  }
  return idx;
}
const byT = (rows: Row[]) => new Map(rows.map((r, i) => [r.t, i]));
function later(rows: Row[], map: Map<number, number>, i: number, k: number): Row | null {
  const j = map.get(rows[i]!.t + k * MIN);
  return j === undefined ? null : rows[j]!;
}
const extreme = (r: Row) => (r.side === 1 ? r.L.h : r.L.l);
const refEdge = (r: Row) => (r.side === 1 ? r.R.h : r.R.l);

// ---------- Test 3 bands ----------
interface Bands { long: number[]; short: number[]; entries: number[] }
const LEVS = [10, 20, 50, 100];
const MMR = 0.005;
function bandsAt(lastAll: Bar[], t: number): Bands | null {
  const past = lastAll.filter((b) => b.t < t && b.t >= t - 3 * DAY);
  if (past.length < 3 * 1440 * 0.8) return null;
  const c15: Candle[] = [];
  for (let k = 0; k < past.length; k += 15) {
    const g = past.slice(k, k + 15);
    c15.push({ openTime: g[0]!.t, closeTime: g[g.length - 1]!.t + MIN - 1, open: g[0]!.o, close: g[g.length - 1]!.c, high: Math.max(...g.map((b) => b.h)), low: Math.min(...g.map((b) => b.l)), volume: g.reduce((a, b) => a + b.v, 0) });
  }
  const nodes = volumeNodes(c15);
  const d1 = past.filter((b) => b.t >= t - DAY);
  const entries = [...nodes, Math.max(...past.map((b) => b.h)), Math.min(...past.map((b) => b.l)), Math.max(...d1.map((b) => b.h)), Math.min(...d1.map((b) => b.l))];
  return liq(entries);
}
function liq(entries: number[]): Bands {
  const long: number[] = [], short: number[] = [];
  for (const e of entries) for (const L of LEVS) { long.push(e * (1 - 1 / L + MMR)); short.push(e * (1 + 1 / L - MMR)); }
  return { long, short, entries };
}
const TOL = Number(args.get("tol") ?? 0.0015);
const hitLevels = (x: number, levels: number[]) => levels.some((v) => Math.abs(x / v - 1) <= TOL);
const hitRound = (x: number, R: number, off: number) => { const k = Math.round((x - off) / R); const v = k * R + off; return Math.abs(x / v - 1) <= TOL; };

// ---------- run ----------
const ROUND: Record<string, number[]> = { ANT: [5, 10], BTC: [500, 1000] };
say(`Window ${new Date(FROM).toISOString()} → ${new Date(TO).toISOString()} (bars with open time in it). Iterations for placebo: ${ITERS}.`);
say(`Markets loaded: ${markets.map((m) => `${m.name} [last vs ${m.refName}${m.mark ? ", mark" : ""}]`).join("; ")}`);
const missing = ["weex-ant-last", "weex-ant-index", "weex-btc-last"].filter((n) => !load(n));
if (missing.length) say(`Not available (fetch failed or host refused): ${missing.join(", ")}`);
say();

const rows1 = new Map(markets.map((m) => [m.name, align(m, 1)]));
const rows5 = new Map(markets.map((m) => [m.name, align(m, 5)]));

say("TEST 1 — how far the last-price high/low goes beyond the reference high/low in the same bar");
say("wick = max(lastHigh/refHigh − 1, refLow/lastLow − 1); negative = inside the reference range.");
for (const [label, R] of [["1m", rows1], ["5m", rows5]] as const) {
  say(`\n[${label} bars]`);
  say(DIST_HDR);
  for (const m of markets) {
    const rows = R.get(m.name)!;
    say(`${padr(m.name + " / all", 34)} ${dist(rows)}`);
    for (const s of SESSIONS) { const rs = rows.filter((r) => r.s === s); if (rs.length) say(`${padr("   " + s, 34)} ${dist(rs)}`); }
  }
}

// relative threshold so controls have samples too
const relTh = (rows: Row[]) => q(rows.map((r) => r.wick), 0.998);

say("\nLargest 1m wicks beyond the reference (ANT markets; UTC; mark excess = mark beyond the same index edge, if mark is cached)");
for (const m of markets.filter((x) => x.asset === "ANT")) {
  const rows = rows1.get(m.name)!;
  const top = events(rows, (r) => r.wick >= 0.005).sort((a, b) => rows[b]!.wick - rows[a]!.wick).slice(0, 8);
  for (const i of top) {
    const r = rows[i]!;
    const me = r.M ? (r.side === 1 ? r.M.h / r.R.h - 1 : r.R.l / r.M.l - 1) : NaN;
    say(`  ${padr(m.name, 19)} ${new Date(r.t).toISOString().slice(0, 16)} ${padr(r.s, 9)} ${r.side === 1 ? "up  " : "down"} wick ${pad(pct(r.wick), 6)}  last ${r.side === 1 ? r.L.h : r.L.l}  ref ${r.side === 1 ? r.R.h : r.R.l}${r.M ? `  mark excess ${pct(me)}` : ""}`);
  }
}

say("\nCross-venue coincidence: share of one venue's ≥0.5% wick events where another ANT venue also wicked ≥0.3% beyond its own index,");
say("same side, within ±2 minutes (a venue-specific push should mostly NOT show up elsewhere). Random = same test at random minutes.");
{
  const ants = markets.filter((x) => ["OKX ANT", "KuCoin ANT", "Gate ANT", "WEEX ANT vs OKX idx"].includes(x.name));
  for (const a of ants) for (const b of ants) {
    if (a === b) continue;
    const ra = rows1.get(a.name)!, rb = rows1.get(b.name)!, mb = byT(rb);
    const tb0 = rb[0]?.t ?? Infinity, tb1 = rb[rb.length - 1]?.t ?? -Infinity;
    const ev = events(ra, (r) => r.wick >= 0.005).filter((i) => ra[i]!.t >= tb0 && ra[i]!.t <= tb1);
    if (!ev.length) continue;
    const co = (t: number, side: number) => { for (let d = -2; d <= 2; d++) { const j = mb.get(t + d * MIN); if (j !== undefined) { const r = rb[j]!; if ((side === 1 ? r.up : r.dn) >= 0.003) return true; } } return false; };
    const hit = ev.filter((i) => co(ra[i]!.t, ra[i]!.side)).length;
    let rh = 0, rn = 0;
    for (let n = 0; n < 3000; n++) { const r = ra[Math.floor(rnd() * ra.length)]!; if (r.t < tb0 || r.t > tb1) continue; rn++; if (co(r.t, rnd() < 0.5 ? 1 : -1)) rh++; }
    say(`  ${padr(a.name, 19)} events seen on ${padr(b.name, 19)}: ${hit}/${ev.length} (${pct(hit / ev.length, 0)})  random minutes ${pct(rh / Math.max(1, rn), 1)}`);
  }
}

say("\n\nTEST 2 — snap-back after a 1m wick ≥ 0.5% beyond the reference (events deduped within 5 min)");
say("retraced = share of the excess beyond the reference given back by the close k minutes later (100% = back at the ref edge);");
say("pullback = move from the wick extreme back toward the open by close t+k, as % of price; random = same metric on random bars, random side;");
say("prem after = |last − ref| close-to-close k minutes later.");
for (const m of markets) {
  const rows = rows1.get(m.name)!; const map = byT(rows);
  for (const [lab, th] of [["≥0.5%", 0.005], [`top 0.2% (≥${pct(relTh(rows), 3)})`, relTh(rows)]] as const) {
    const ev = events(rows, (r) => r.wick >= th);
    say(`\n${m.name}, events ${lab}: n=${ev.length}${ev.length ? `  (sessions: ${SESSIONS.map((s) => `${s} ${ev.filter((i) => rows[i]!.s === s).length}`).join(", ")})` : ""}`);
    if (!ev.length) continue;
    for (const k of [1, 5, 15]) {
      const retr: number[] = [], pb: number[] = [], prem: number[] = [];
      for (const i of ev) {
        const r = rows[i]!, f = later(rows, map, i, k); if (!f) continue;
        const X = extreme(r), E = refEdge(r);
        retr.push(r.side === 1 ? (X - f.L.c) / (X - E) : (f.L.c - X) / (E - X));
        pb.push(r.side === 1 ? (X - f.L.c) / X : (f.L.c - X) / X);
        prem.push(Math.abs(f.L.c / f.R.c - 1));
      }
      const rp: number[] = [];
      for (let n = 0; n < 3000; n++) {
        const i = Math.floor(rnd() * rows.length), f = later(rows, map, i, k); if (!f) continue;
        const r = rows[i]!, up = rnd() < 0.5;
        rp.push(up ? (r.L.h - f.L.c) / r.L.h : (f.L.c - r.L.l) / r.L.l);
      }
      say(`  k=${pad(k, 2)}m  retraced median ${pad(pct(med(retr), 0), 5)} (≥100%: ${pct(retr.filter((x) => x >= 1).length / retr.length, 0)})  pullback median ${pct(med(pb), 3)} vs random ${pct(med(rp), 3)}  prem after median ${pct(med(prem), 3)}`);
    }
  }
}

say("\n\nTEST 3 — do outsized wick extremes land in ESTIMATED liquidation bands more than chance?");
say(`Bands recomputed every hour from the prior 3 days of that venue's own last-price bars: entries = top-3 volume nodes (clusters.ts volumeNodes on 15m bars)`);
say(`+ 3-day high/low + 24h high/low; isolated liq at ${LEVS.join("/")}x: long = E·(1 − 1/lev + ${MMR * 100}%), short = E·(1 + 1/lev − ${MMR * 100}%).`);
say(`Hit = wick extreme within ±${TOL * 100}% of a same-side level (down-wick → long-liq levels, up-wick → short-liq levels).`);
say(`Placebo: all entries of each hourly set shifted by ±U(1%,3%) (random sign), ${ITERS}×; p = (1 + #placebo ≥ actual) / (1 + ${ITERS}).`);
say(`Round numbers: multiples of R (ANT 5/10 USDT, BTC 500/1000 USDT); placebo shifts the grid by a random offset.`);
say(`"all bars" = the same hit test on every 1m bar's extreme on its larger side (base rate for any bar).`);
interface Ev3 { i: number; hit: boolean }
const ev3 = new Map<string, Ev3[]>();
for (const m of markets) {
  const rows = rows1.get(m.name)!;
  const bandCache = new Map<number, Bands | null>();
  const bandFor = (t: number) => { const h = Math.floor(t / HOUR) * HOUR; if (!bandCache.has(h)) bandCache.set(h, bandsAt(m.last, h)); return bandCache.get(h)!; };
  const test = (r: Row, b: Bands) => hitLevels(extreme(r), r.side === 1 ? b.short : b.long);
  const shiftedHits = (idx: number[]) => {
    const res: number[] = [];
    const hours = [...new Set(idx.map((i) => Math.floor(rows[i]!.t / HOUR) * HOUR))];
    for (let n = 0; n < ITERS; n++) {
      const sh = new Map<number, Bands>();
      for (const h of hours) { const b = bandFor(h); if (b) { const s = (rnd() < 0.5 ? -1 : 1) * (0.01 + 0.02 * rnd()); sh.set(h, liq(b.entries.map((e) => e * (1 + s)))); } }
      let hits = 0, tot = 0;
      for (const i of idx) { const b = sh.get(Math.floor(rows[i]!.t / HOUR) * HOUR); if (!b) continue; tot++; if (test(rows[i]!, b)) hits++; }
      res.push(hits / Math.max(1, tot));
    }
    return res;
  };
  say(`\n${m.name}`);
  for (const [lab, th] of [["≥0.5%", 0.005], ["top 0.2%", relTh(rows)]] as const) {
    const ev = events(rows, (r) => r.wick >= th).filter((i) => bandFor(rows[i]!.t) !== null);
    if (!ev.length) { say(`  events ${lab}: none with bands available`); continue; }
    const hits = ev.map((i) => test(rows[i]!, bandFor(rows[i]!.t)!));
    const act = hits.filter(Boolean).length / ev.length;
    const pl = shiftedHits(ev);
    const p = (1 + pl.filter((x) => x >= act).length) / (1 + ITERS);
    if (lab === "≥0.5%") ev3.set(m.name, ev.map((i, k) => ({ i, hit: hits[k]! })));
    const allIdx = rows.map((_, i) => i).filter((i) => bandFor(rows[i]!.t) !== null);
    const base = allIdx.filter((i) => test(rows[i]!, bandFor(rows[i]!.t)!)).length / Math.max(1, allIdx.length);
    say(`  events ${padr(lab, 9)} n=${pad(ev.length, 4)}  in est. liq band ${pad(pct(act, 1), 6)}  placebo mean ${pct(mean(pl), 1)} (95th ${pct(q(pl, 0.95), 1)})  p=${p.toFixed(3)}  all-bars base ${pct(base, 1)}`);
    for (const R of ROUND[m.asset]!) {
      const ra = ev.filter((i) => hitRound(extreme(rows[i]!), R, 0)).length / ev.length;
      const rp: number[] = [];
      for (let n = 0; n < ITERS; n++) { const off = rnd() * R; rp.push(ev.filter((i) => hitRound(extreme(rows[i]!), R, off)).length / ev.length); }
      const p2 = (1 + rp.filter((x) => x >= ra).length) / (1 + ITERS);
      say(`      round ×${padr(R, 5)} at round level ${pad(pct(ra, 1), 6)}  random-offset grid mean ${pct(mean(rp), 1)}  p=${p2.toFixed(3)}`);
    }
  }
}

say("\n\nTEST 4 — after a ≥0.5% wick: continue (real move) or reverse (stop-run)? split by whether it ended in an est. liq band");
say("cont = signed move from the wick extreme to the close h minutes later, + = further in the wick's direction; beyond = close past the extreme;");
say("back-in = close back inside the reference bar's range edge (≤ ref high for up-wicks, ≥ ref low for down-wicks) at t+h.");
for (const m of markets) {
  const rows = rows1.get(m.name)!; const map = byT(rows); const ev = ev3.get(m.name);
  if (!ev || !ev.length) { say(`\n${m.name}: no events`); continue; }
  say(`\n${m.name}`);
  for (const grp of [true, false]) {
    const g = ev.filter((e) => e.hit === grp);
    const parts: string[] = [];
    for (const h of [5, 15, 60]) {
      const c: number[] = []; let beyond = 0, back = 0, n = 0;
      for (const { i } of g) {
        const r = rows[i]!, f = later(rows, map, i, h); if (!f) continue; n++;
        const X = extreme(r); const s = r.side;
        c.push((s * (f.L.c - X)) / X);
        if (s * (f.L.c - X) > 0) beyond++;
        if (s === 1 ? f.L.c <= r.R.h : f.L.c >= r.R.l) back++;
      }
      parts.push(`h=${h}m n=${n} cont med ${pct(med(c), 2)} beyond ${pct(beyond / Math.max(1, n), 0)} back-in ${pct(back / Math.max(1, n), 0)}`);
    }
    say(`  ${grp ? "in band   " : "not in band"} (${g.length}): ${parts.join(" | ")}`);
  }
}

say("\n\nTEST 5 — last vs index/mark, and whether the MARK followed the last-price wicks");
for (const m of markets) {
  const rows = rows1.get(m.name)!;
  const li = rows.map((r) => Math.abs(r.L.c / r.R.c - 1));
  say(`\n${m.name}: |last − ${m.refName}| at 1m closes: median ${pct(med(li), 3)}, p99 ${pct(q(li, 0.99), 3)}, max ${pct(Math.max(...li), 2)}`);
  for (const s of SESSIONS) { const v = rows.filter((r) => r.s === s).map((r) => Math.abs(r.L.c / r.R.c - 1)); if (v.length) say(`    ${padr(s, 10)} median ${pct(med(v), 3)}  p99 ${pct(q(v, 0.99), 3)}`); }
  const wm = rows.filter((r) => r.M);
  if (wm.length) {
    const lm = wm.map((r) => Math.abs(r.L.c / r.M!.c - 1)), mi = wm.map((r) => Math.abs(r.M!.c / r.R.c - 1));
    say(`  |last − mark| median ${pct(med(lm), 3)} p99 ${pct(q(lm, 0.99), 3)};  |mark − index| median ${pct(med(mi), 3)} p99 ${pct(q(mi, 0.99), 3)}`);
    const ev = events(rows, (r) => r.wick >= 0.005).filter((i) => rows[i]!.M);
    if (ev.length) {
      const ratio = ev.map((i) => { const r = rows[i]!; const me = r.side === 1 ? r.M!.h / r.R.h - 1 : r.R.l / r.M!.l - 1; return me / r.wick; });
      const markEx = ev.map((i) => { const r = rows[i]!; return r.side === 1 ? r.M!.h / r.R.h - 1 : r.R.l / r.M!.l - 1; });
      say(`  on the ${ev.length} last-price wicks ≥0.5%: mark went beyond the index by median ${pct(med(markEx), 3)} (max ${pct(Math.max(...markEx), 3)}); mark/last excess ratio median ${med(ratio).toFixed(2)}; mark ≥0.5% beyond index in ${ev.filter((_, k) => markEx[k]! >= 0.005).length} of them`);
    }
  }
}
for (const [name, f] of [["WEEX ANT", "weex-ant-funding"], ["OKX ANT", "okx-ant-funding"], ["KuCoin ANT", "kc-ant-funding"], ["Gate ANT", "gate-ant-funding"], ["WEEX BTC (ctl)", "weex-btc-funding"], ["OKX BTC (ctl)", "okx-btc-funding"]] as const) {
  const fr = (load<{ t: number; rate: number }[]>(f) ?? []).filter((x) => x.t >= FROM && x.t < TO);
  if (!fr.length) { say(`funding ${name}: none cached`); continue; }
  const r = fr.map((x) => x.rate);
  say(`funding ${padr(name, 14)} n=${pad(fr.length, 3)}  positive ${r.filter((x) => x > 0).length}, negative ${r.filter((x) => x < 0).length}, zero ${r.filter((x) => x === 0).length}; mean ${pct(mean(r), 4)} per period, sum ${pct(r.reduce((a, b) => a + b, 0), 3)}; min ${pct(Math.min(...r), 4)} max ${pct(Math.max(...r), 4)}`);
}

const text = out.join("\n") + "\n";
if (args.get("out")) writeFileSync(args.get("out")!, text);
process.stdout.write(text);
