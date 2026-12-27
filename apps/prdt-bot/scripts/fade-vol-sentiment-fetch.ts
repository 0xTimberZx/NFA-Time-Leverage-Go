// Fetch + cache the gauge histories for the fade vol/sentiment study (research only).
// Keyless public endpoints only. Each source is cached in <cache>/ as JSON; a re-run
// skips what is already there. A source that cannot be fetched is logged with its
// HTTP status / error to <cache>/fetch-log.json, and the study reports it.
//
// Usage (after scripts/alt-basket-fetch.ts has cached BTC/ETH/CORE 5m bars):
//   FEED_SOURCE=okx npx tsx scripts/fade-vol-sentiment-fetch.ts --days 540 --cache <dir> \
//     [--end 2026-12-27T00:00:00Z] [--part all|okx|gate|deribit|fng|live1m]
//
// Sources
//   deribit  history.deribit.com get_last_trades_by_currency_and_time (option trades carry
//            the trade's implied vol). Used as a DVOL proxy because Deribit's own
//            get_volatility_index_data answers "method_switched_off_by_admin" (code 13025).
//            One request per 60-minute window: the latest ≤1000 option trades in it.
//   gate     api.gateio.ws futures/usdt/contract_stats (5m: taker long/short size, account
//            long/short ratio, OI, liquidations) and futures/usdt/funding_rate — 180 days max.
//   okx      rubik/stat/contracts/* (5m and 1H) and public/funding-rate-history.
//   fng      api.alternative.me/fng (daily Fear & Greed).
//   live1m   OKX 1m bars over the live journal window (to score the live alerts).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fetchHistory, type Candle } from "../src/feed/binance.js";
import { DEFAULT_FADE_PARAMS, findFadeEvents } from "../src/analysis/fade.js";
import { alignSeries } from "../src/analysis/leadLag.js";
import { ivProxy, type OptionTrade } from "../src/analysis/fadeGauges.js";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1] ?? "");
const days = Number(args.get("days") ?? 540);
const cacheDir = args.get("cache") ?? "/tmp/fade-vol-cache";
const end = Date.parse(args.get("end") ?? "2026-12-27T00:00:00Z");
const part = args.get("part") ?? "all";
mkdirSync(cacheDir, { recursive: true });
const UA = { "User-Agent": "research-client/1.0", Accept: "application/json" };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const logPath = join(cacheDir, "fetch-log.json");
const log: Record<string, string> = existsSync(logPath) ? JSON.parse(readFileSync(logPath, "utf8")) : {};
const note = (k: string, v: string): void => {
  log[k] = v;
  writeFileSync(logPath, JSON.stringify(log, null, 1));
  console.error(`[fetch] ${k}: ${v}`);
};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

class HttpError extends Error {
  constructor(public status: number, body: string) {
    super(`HTTP ${status} ${body.slice(0, 160)}`);
  }
}
async function getJson(url: string, tries = 5): Promise<unknown> {
  for (let k = 0; ; k++) {
    try {
      const r = await fetch(url, { headers: UA });
      const body = await r.text();
      if (r.status === 429 || r.status >= 500) throw new HttpError(r.status, body);
      if (!r.ok) {
        const e = new HttpError(r.status, body);
        (e as { final?: boolean }).final = true;
        throw e;
      }
      return JSON.parse(body);
    } catch (e) {
      if ((e as { final?: boolean }).final || k >= tries - 1) throw e;
      await sleep(800 * 2 ** k);
    }
  }
}
const cachedJson = async <T>(file: string, get: () => Promise<T>): Promise<T> => {
  const p = join(cacheDir, file);
  if (existsSync(p)) return JSON.parse(readFileSync(p, "utf8")) as T;
  const v = await get();
  writeFileSync(p, JSON.stringify(v));
  return v;
};
const bars = (s: string): Candle[] => JSON.parse(readFileSync(join(cacheDir, `${s}-5m-${days}d-${end}.json`), "utf8")) as Candle[];

// ───────── OKX rubik + funding ─────────
async function okxPaged(path: string, key: "end" | "after", tsOf: (r: unknown) => number): Promise<unknown[]> {
  const out: unknown[] = [];
  let cur: number | null = null;
  let last = Infinity;
  for (let p = 0; p < 2000; p++) {
    const url = `https://www.okx.com/api/v5/${path}${cur === null ? "" : `&${key}=${cur}`}`;
    const j = (await getJson(url)) as { code: string; msg?: string; data: unknown[] };
    if (j.code !== "0") throw new Error(`OKX code ${j.code} ${j.msg ?? ""}`);
    if (j.data.length === 0) break;
    out.push(...j.data);
    const m = Math.min(...j.data.map(tsOf));
    if (m >= last) break;
    last = m;
    cur = m;
    await sleep(120);
  }
  const seen = new Map<number, unknown>();
  for (const r of out) seen.set(tsOf(r), r);
  return [...seen.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]);
}
async function okx(): Promise<void> {
  const t0 = (r: unknown): number => Number((r as string[])[0]);
  for (const inst of ["BTC-USDT-SWAP", "ETH-USDT-SWAP"]) {
    for (const period of ["5m", "1H"]) {
      for (const [name, ep] of [
        ["oi", "rubik/stat/contracts/open-interest-history"],
        ["taker", "rubik/stat/taker-volume-contract"],
        ["lsr", "rubik/stat/contracts/long-short-account-ratio-contract"],
      ] as const) {
        const file = `okx-${name}-${inst}-${period}.json`;
        try {
          const rows = await cachedJson(file, () => okxPaged(`${ep}?instId=${inst}&period=${period}&limit=100`, "end", t0));
          note(file, `${rows.length} rows ${rows.length ? `${new Date(t0(rows[0])).toISOString()} → ${new Date(t0(rows[rows.length - 1])).toISOString()}` : ""}`);
        } catch (e) {
          note(file, `FAILED ${(e as Error).message}`);
        }
      }
    }
    const file = `okx-funding-${inst}.json`;
    try {
      const ft = (r: unknown): number => Number((r as { fundingTime: string }).fundingTime);
      const rows = await cachedJson(file, () => okxPaged(`public/funding-rate-history?instId=${inst}&limit=100`, "after", ft));
      note(file, `${rows.length} rows ${rows.length ? `${new Date(ft(rows[0])).toISOString()} → ${new Date(ft(rows[rows.length - 1])).toISOString()}` : ""}`);
    } catch (e) {
      note(file, `FAILED ${(e as Error).message}`);
    }
  }
}

// ───────── Gate ─────────
async function gate(): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const from0 = now - 180 * 86400 + 3600; // the API refuses `from` older than 180 days
  for (const c of ["BTC_USDT", "ETH_USDT"]) {
    const file = `gate-stats-${c}-5m.json`;
    try {
      const rows = await cachedJson(file, async () => {
        const out = new Map<number, unknown>();
        let from = from0;
        while (from < now) {
          const j = (await getJson(`https://api.gateio.ws/api/v4/futures/usdt/contract_stats?contract=${c}&interval=5m&from=${from}&limit=100`)) as { time: number }[];
          if (j.length === 0) break;
          for (const r of j) out.set(r.time, r);
          const mx = Math.max(...j.map((r) => r.time));
          if (mx < from) break;
          from = mx + 300;
          if (out.size % 5000 < 100) console.error(`[fetch] gate ${c}: ${out.size} rows`);
          await sleep(110);
        }
        return [...out.values()].sort((a, b) => (a as { time: number }).time - (b as { time: number }).time);
      });
      const t = rows as { time: number }[];
      note(file, `${t.length} rows ${t.length ? `${new Date(t[0]!.time * 1000).toISOString()} → ${new Date(t[t.length - 1]!.time * 1000).toISOString()}` : ""}`);
    } catch (e) {
      note(file, `FAILED ${(e as Error).message}`);
    }
    const ffile = `gate-funding-${c}.json`;
    try {
      const rows = await cachedJson(ffile, async () => {
        const out = new Map<number, unknown>();
        for (let from = from0; from < now; from += 100 * 86400) {
          const j = (await getJson(`https://api.gateio.ws/api/v4/futures/usdt/funding_rate?contract=${c}&limit=1000&from=${from}&to=${Math.min(now, from + 100 * 86400)}`)) as { t: number }[];
          for (const r of j) out.set(r.t, r);
          await sleep(200);
        }
        return [...out.values()].sort((a, b) => (a as { t: number }).t - (b as { t: number }).t);
      });
      const t = rows as { t: number }[];
      note(ffile, `${t.length} rows ${t.length ? `${new Date(t[0]!.t * 1000).toISOString()} → ${new Date(t[t.length - 1]!.t * 1000).toISOString()}` : ""}`);
    } catch (e) {
      note(ffile, `FAILED ${(e as Error).message}`);
    }
  }
}

// ───────── Fear & Greed ─────────
async function fng(): Promise<void> {
  try {
    const rows = await cachedJson("fng.json", async () => (await getJson("https://api.alternative.me/fng/?limit=0&format=json", 1)) as unknown);
    note("fng.json", `${((rows as { data?: unknown[] }).data ?? []).length} rows`);
  } catch (e) {
    note("fng.json", `FAILED ${(e as Error).message}`);
  }
}

// ───────── live 1m ─────────
interface LiveRow { ts: number; settleAt: number }
async function live1m(): Promise<void> {
  const live = readFileSync("reports/fade-journal-rebuilt.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l) as LiveRow);
  const from = Math.min(...live.map((r) => r.ts)) - 30 * 60_000;
  const to = Math.max(...live.map((r) => r.settleAt)) + 10 * 60_000;
  for (const s of ["BTCUSDT", "ETHUSDT"]) {
    const file = `${s}-1m-live.json`;
    try {
      const c = await cachedJson(file, () => fetchHistory({ symbol: s, interval: "1m", count: Math.ceil((to - from) / 60_000), endTime: to }));
      note(file, `${c.length} bars`);
    } catch (e) {
      note(file, `FAILED ${(e as Error).message}`);
    }
  }
}

// ───────── Deribit IV proxy ─────────
/** Window end times (ms) needed for one currency: each call/alert at T, T-1h, T-24h, plus a 4h grid for percentiles. */
function deribitTimes(target: string): number[] {
  const { lead, btc: tgt } = alignSeries(bars("COREUSDT"), bars(target));
  const ev = findFadeEvents(lead, tgt, DEFAULT_FADE_PARAMS);
  const live = readFileSync("reports/fade-journal-rebuilt.jsonl", "utf8").trim().split("\n").map((l) => JSON.parse(l) as { symbol: string; barClose: number });
  const callT = [...ev.map((e) => e.time), ...live.filter((r) => r.symbol === target).map((r) => r.barClose)].map((t) => Math.round(t / 60_000) * 60_000);
  const out = new Set<number>();
  for (const t of callT) for (const off of [0, HOUR, DAY]) out.add(t - off);
  const first = Math.floor((Math.min(...callT) - 31 * DAY) / (4 * HOUR)) * 4 * HOUR;
  const last = Math.max(...callT);
  for (let t = first; t <= last; t += 4 * HOUR) out.add(t);
  return [...out].sort((a, b) => a - b);
}
async function deribit(): Promise<void> {
  for (const [cur, target] of [["BTC", "BTCUSDT"], ["ETH", "ETHUSDT"]] as const) {
    const file = join(cacheDir, `deribit-iv-${cur}.json`);
    const have: Record<string, { iv: number | null; n: number; trades: number }> = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    const need = deribitTimes(target).filter((t) => !(String(t) in have));
    console.error(`[fetch] deribit ${cur}: ${Object.keys(have).length} cached, ${need.length} to fetch`);
    let done = 0;
    let fails = 0;
    let lastErr = "";
    const worker = async (): Promise<void> => {
      for (;;) {
        const t = need.pop();
        if (t === undefined) return;
        try {
          const j = (await getJson(
            `https://history.deribit.com/api/v2/public/get_last_trades_by_currency_and_time?currency=${cur}&kind=option&start_timestamp=${t - HOUR}&end_timestamp=${t}&count=1000&sorting=desc`
          )) as { result: { trades: OptionTrade[] } };
          const trades = j.result.trades;
          const p = ivProxy(trades, cur);
          have[String(t)] = { iv: p.iv, n: p.n, trades: trades.length };
        } catch (e) {
          fails++;
          lastErr = (e as Error).message;
        }
        if (++done % 500 === 0) {
          writeFileSync(file, JSON.stringify(have));
          console.error(`[fetch] deribit ${cur}: ${done} done, ${fails} failed`);
        }
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    writeFileSync(file, JSON.stringify(have));
    const vals = Object.entries(have);
    const ok = vals.filter(([, v]) => v.iv !== null).length;
    note(`deribit-iv-${cur}.json`, `${vals.length} windows, ${ok} with a proxy value, ${fails} request failures${fails ? ` (last: ${lastErr})` : ""}`);
  }
}

if (part === "all" || part === "okx") await okx();
if (part === "all" || part === "gate") await gate();
if (part === "all" || part === "fng") await fng();
if (part === "all" || part === "live1m") await live1m();
if (part === "all" || part === "deribit") await deribit();
