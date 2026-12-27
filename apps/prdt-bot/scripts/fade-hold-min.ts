// Fade setup scored at arbitrary hold minutes, settled on the 1m close.
//
// Signals and entries are exactly the 5m `fade` backtest's (findFadeEvents on
// 5m bars, entry at the close of the 5m bar that completes the setup); only the
// settle moves to the 1m close `holdMin` minutes after that entry. This lets a
// 37-minute hold (not a multiple of 5m) be scored by the same method as 30/35.
//
// Two schedules:
//   paired  — one event list for every hold (cooldown = the longest hold, in 5m
//             bars), so each hold is scored on the very same trades;
//   own     — each hold uses its own cooldown (ceil(hold/5) bars), like `fade`.
// Plus, if reports/fade-journal-rebuilt.jsonl exists, the rebuilt live alerts
// scored at each hold from their alert price (fadewatch --report's method).
//
// Research only. Usage:
//   FEED_SOURCE=okx npx tsx scripts/fade-hold-min.ts --days 180 --holds 30,35,37 [--cache dir]

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fetchHistory, type Candle, type Interval } from "../src/feed/binance.js";
import { DEFAULT_FADE_PARAMS, findFadeEvents, type FadeEvent } from "../src/analysis/fade.js";
import { alignSeries, wilsonLower } from "../src/analysis/leadLag.js";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1] ?? "");
const days = Number(args.get("days") ?? 180);
const holds = (args.get("holds") ?? "30,35,37").split(",").map(Number);
const lead = (args.get("lead") ?? "COREUSDT").toUpperCase();
const targets = (args.get("target") ?? "BTCUSDT,ETHUSDT").toUpperCase().split(",");
const cacheDir = args.get("cache");
const end = Number(args.get("end") ?? Date.now());
// --settle 5m: settle on 5m closes instead (holds must be multiples of 5; no 1m pull, live alerts skipped).
const settle5 = args.get("settle") === "5m";
const MIN = 60_000;

async function load(symbol: string, interval: Interval, count: number): Promise<Candle[]> {
  const file = cacheDir ? join(cacheDir, `${symbol}-${interval}-${days}d.json`) : null;
  if (file && existsSync(file)) return JSON.parse(readFileSync(file, "utf8")) as Candle[];
  console.error(`[hold-min] fetching ${count} × ${interval} ${symbol}…`);
  const c = await fetchHistory({ symbol, interval, count, endTime: end });
  if (file) {
    mkdirSync(cacheDir!, { recursive: true });
    writeFileSync(file, JSON.stringify(c));
  }
  return c;
}

interface Scored { time: number; won: boolean; follow: number }
const pct = (x: number, d = 1): string => `${(x * 100).toFixed(d)}%`;
function bucket(xs: readonly Scored[]) {
  const n = xs.length;
  const wins = xs.filter((x) => x.won).length;
  return { n, wins, win: n ? wins / n : 0, floor: wilsonLower(wins, n), avg: n ? xs.reduce((a, x) => a + x.follow, 0) / n : 0 };
}
function fmt(b: ReturnType<typeof bucket>): string {
  return b.n === 0 ? "—" : `n=${String(b.n).padStart(4)} win ${pct(b.win).padStart(6)} floor ${pct(b.floor).padStart(6)} avg ${pct(b.avg, 3).padStart(7)}`;
}
function splits(xs: readonly Scored[], from: number, to: number, k: number) {
  const span = (to - from) / k;
  return Array.from({ length: k }, (_, j) => bucket(xs.filter((x) => x.time >= from + j * span && (j === k - 1 || x.time < from + (j + 1) * span))));
}

const out: string[] = [];
const say = (s = ""): void => {
  out.push(s);
  console.log(s);
};

const count5 = Math.ceil((days * 1440) / 5);
const lead5 = await load(lead, "5m", count5);
const maxHold = Math.max(...holds);
const json: Record<string, unknown> = { days, holds, lead, end: new Date(end).toISOString(), targets: {} };

for (const target of targets) {
  const t5 = await load(target, "5m", count5);
  const t1 = settle5 ? t5 : await load(target, "1m", days * 1440);
  const barMs = settle5 ? 5 * MIN : MIN;
  const close1 = new Map<number, number>();
  for (const c of t1) close1.set(c.openTime + barMs, c.close); // keyed by the minute boundary the bar closes on
  const { lead: L, btc: T } = alignSeries(lead5, t5);
  const from = T[0]!.openTime;
  const to = T[T.length - 1]!.closeTime;
  // Entry = the close of the 5m signal bar; its boundary = openTime + 5m.
  const score = (e: FadeEvent, hold: number, entryBoundary: number, entryPrice: number): Scored | null => {
    const s = close1.get(entryBoundary + hold * MIN);
    if (s === undefined) return null;
    const move = s / entryPrice - 1;
    return { time: e.time, won: e.bet === "UP" ? move > 0 : move < 0, follow: e.bet === "UP" ? move : -move };
  };
  const boundary = (e: FadeEvent): number => Math.round((e.time + 1) / MIN) * MIN;
  const entryOf = new Map<number, number>();
  for (const c of T) entryOf.set(c.closeTime, c.close);

  say(`\n═══ ${target} · lead ${lead} · ${days}d of 5m signals, ${settle5 ? "5m" : "1m"} settle · ${new Date(from).toISOString().slice(0, 10)} → ${new Date(to).toISOString().slice(0, 10)} ═══`);
  const tj: Record<string, unknown> = {};
  for (const mode of ["paired", "own"] as const) {
    say(`\n  ${mode === "paired" ? `paired schedule (same trades for every hold; cooldown ${Math.ceil(maxHold / 5)} bars)` : "own schedule (cooldown = ceil(hold/5) bars, like `fade`)"}`);
    const pairedEvents = findFadeEvents(L, T, { ...DEFAULT_FADE_PARAMS, holdBars: Math.ceil(maxHold / 5) });
    const perHold: Record<number, Scored[]> = {};
    for (const h of holds) {
      const evs = mode === "paired" ? pairedEvents : findFadeEvents(L, T, { ...DEFAULT_FADE_PARAMS, holdBars: Math.ceil(h / 5) });
      const scored = evs.map((e) => score(e, h, boundary(e), entryOf.get(e.time)!)).filter((x): x is Scored => x !== null);
      perHold[h] = scored;
      const b = bucket(scored);
      const halves = splits(scored, from, to, 2);
      const thirds = splits(scored, from, to, 3);
      say(`   ${String(h).padStart(2)}m  ${fmt(b)}`);
      say(`        halves ${halves.map((x) => `${pct(x.win)} (n=${x.n})`).join(" | ")}   thirds ${thirds.map((x) => `${pct(x.win)} (n=${x.n})`).join(" | ")}`);
      tj[`${mode}-${h}`] = { all: b, halves, thirds };
      if (mode === "own" && h % 5 === 0) {
        // Cross-check: at a 5m multiple the 1m settle must match the 5m backtest's own result.
        const same = evs.filter((e) => {
          const s = score(e, h, boundary(e), entryOf.get(e.time)!);
          return s !== null && s.won === e.won;
        }).length;
        say(`        check vs 5m backtest scoring: ${same}/${evs.length} trades agree`);
      }
    }
    if (mode === "paired") {
      // Discordant pairs vs the 30m hold: how many trades flip between holds.
      const base = holds[0]!;
      for (const h of holds.slice(1)) {
        const a = new Map(perHold[base]!.map((x) => [x.time, x.won]));
        let gain = 0, loss = 0, both = 0;
        for (const x of perHold[h]!) {
          const w0 = a.get(x.time);
          if (w0 === undefined) continue;
          both++;
          if (x.won && !w0) gain++;
          if (!x.won && w0) loss++;
        }
        const z = gain + loss === 0 ? 0 : (gain - loss) / Math.sqrt(gain + loss);
        say(`   ${h}m vs ${base}m on the same ${both} trades: ${gain} loss→win, ${loss} win→loss, net ${gain - loss >= 0 ? "+" : ""}${gain - loss} (${pct((gain - loss) / both)}), sign-test z=${z.toFixed(2)}`);
        tj[`flip-${h}`] = { both, gain, loss, z };
      }
    }
  }
  (json.targets as Record<string, unknown>)[target] = tj;

  // Rebuilt live alerts, if present.
  const jpath = "reports/fade-journal-rebuilt.jsonl";
  if (!settle5 && existsSync(jpath)) {
    const calls = readFileSync(jpath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { ts: number; symbol: string; bet: "UP" | "DOWN"; alertPrice: number; barClose: number; signalClose: number });
    const mine = calls.filter((c) => c.symbol === target);
    say(`\n  rebuilt live alerts (${jpath}), ${mine.length} calls`);
    // Last 1m close at or before a timestamp (what fadewatch --report uses).
    const lastClose = (ts: number): number | undefined => close1.get(Math.floor(ts / MIN) * MIN);
    for (const h of holds) {
      const fromAlert: Scored[] = [];
      const fromBar: Scored[] = [];
      for (const c of mine) {
        const s1 = lastClose(c.ts + h * MIN);
        if (s1 !== undefined) {
          const m = s1 / c.alertPrice - 1;
          fromAlert.push({ time: c.ts, won: c.bet === "UP" ? m > 0 : m < 0, follow: c.bet === "UP" ? m : -m });
        }
        const s2 = close1.get(c.barClose + 1 + h * MIN);
        if (s2 !== undefined) {
          const m = s2 / c.signalClose - 1;
          fromBar.push({ time: c.ts, won: c.bet === "UP" ? m > 0 : m < 0, follow: c.bet === "UP" ? m : -m });
        }
      }
      say(`   ${String(h).padStart(2)}m  from alert price: ${fmt(bucket(fromAlert))}   from 5m close: ${fmt(bucket(fromBar))}`);
      tj[`live-${h}`] = { fromAlert: bucket(fromAlert), fromBar: bucket(fromBar) };
    }
  }
}

if (args.get("json")) writeFileSync(args.get("json")!, JSON.stringify(json, null, 1));
if (args.get("out")) writeFileSync(args.get("out")!, out.join("\n") + "\n");
