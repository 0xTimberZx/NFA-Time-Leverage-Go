// Fetch + cache public 1m data for the ANT (Anthropic, Nasdaq: ANT) perp wick study.
// Research only: public, keyless market-data endpoints; nothing here trades or alerts.
//
// Usage: npx tsx scripts/ant-wicks-fetch.ts --cache <dir> [--start ISO] [--end ISO]
//
// Series written to <cache>/<name>.json as [{t,o,h,l,c,v}] (t = bar open, ms UTC):
//   okx-ant-last / okx-ant-index / okx-ant-mark     ANTHROPIC-USDT-SWAP, ANTHROPIC-USDT index
//   okx-btc-last / okx-btc-index / okx-btc-mark     control: BTC-USDT-SWAP, BTC-USDT index
//   kc-ant-last / kc-ant-index                      KuCoin ANTUSDTM, .KANTUSDT
//   kc-btc-last / kc-btc-index                      control: KuCoin XBTUSDTM, .KXBTUSDT
//   gate-ant-last / gate-ant-index / gate-ant-mark  Gate ANT_USDT (Gate serves only the last 10,000 1m bars)
//   weex-ant-last / weex-ant-index / weex-ant-mark  WEEX ANTUSDT (futures API v3, priceType LAST/INDEX/MARK)
//   weex-btc-last / weex-btc-index / weex-btc-mark  control: WEEX BTCUSDT
// Funding: okx-ant-funding, okx-btc-funding, kc-ant-funding, gate-ant-funding, weex-ant-funding, weex-btc-funding ([{t, rate}])
// No listed-stock 1m series: Pyth Hermes' historical endpoint (/v2/updates/price/{time}) answered HTTP 401
// "unauthorized" on 2026-12-28, so it is not a keyless source and is not used.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1] ?? "");
const cache = args.get("cache") ?? "/tmp/ant-wicks-cache";
const START = Date.parse(args.get("start") ?? "2026-12-11T00:00:00Z"); // 3 days before Dec 14 for the band lookback
const END = Date.parse(args.get("end") ?? "2026-12-28T16:00:00Z"); // exclusive, bar open < END
mkdirSync(cache, { recursive: true });

export interface Bar { t: number; o: number; h: number; l: number; c: number; v: number }
const MIN = 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function getJson(url: string, tries = 5): Promise<unknown> {
  let last: unknown;
  for (let k = 0; k < tries; k++) {
    try {
      const r = await fetch(url);
      if (r.status === 429) { await sleep(1500 * (k + 1)); continue; }
      const txt = await r.text();
      if (!r.ok) throw new Error(`HTTP ${r.status} ${txt.slice(0, 200)}`);
      return JSON.parse(txt);
    } catch (e) { last = e; await sleep(800 * (k + 1)); }
  }
  throw last instanceof Error ? last : new Error(String(last));
}

function save(name: string, rows: unknown[]) {
  writeFileSync(join(cache, `${name}.json`), JSON.stringify(rows));
  console.error(`[fetch] ${name}: ${rows.length} rows`);
}
const dedupe = (bars: Bar[]) => {
  const m = new Map<number, Bar>();
  for (const b of bars) if (b.t >= START && b.t < END) m.set(b.t, b);
  return [...m.values()].sort((a, b) => a.t - b.t);
};

// OKX: /market/history-*-candles pages backwards with `after` (returns bars older than it), 100 per page.
async function okx(path: string, instId: string): Promise<Bar[]> {
  const out: Bar[] = [];
  let after = END;
  while (after > START) {
    const j = (await getJson(`https://www.okx.com/api/v5/market/${path}?instId=${instId}&bar=1m&after=${after}&limit=100`)) as { code: string; data: string[][]; msg: string };
    if (j.code !== "0") throw new Error(`OKX ${path} ${instId}: ${j.code} ${j.msg}`);
    if (j.data.length === 0) break;
    for (const r of j.data) out.push({ t: +r[0]!, o: +r[1]!, h: +r[2]!, l: +r[3]!, c: +r[4]!, v: path === "history-candles" ? +r[7]! : 0 });
    after = Math.min(...j.data.map((r) => +r[0]!));
    await sleep(120);
  }
  return dedupe(out);
}
async function okxFunding(instId: string) {
  const out: { t: number; rate: number }[] = [];
  let after = END;
  for (let k = 0; k < 20 && after > START; k++) {
    const j = (await getJson(`https://www.okx.com/api/v5/public/funding-rate-history?instId=${instId}&after=${after}&limit=100`)) as { data: { fundingTime: string; realizedRate: string; fundingRate: string }[] };
    if (j.data.length === 0) break;
    for (const r of j.data) out.push({ t: +r.fundingTime, rate: +(r.realizedRate || r.fundingRate) });
    after = Math.min(...j.data.map((r) => +r.fundingTime));
    await sleep(250);
  }
  return out.filter((r) => r.t >= START && r.t < END).sort((a, b) => a.t - b.t);
}

// KuCoin futures: /api/v1/kline/query, granularity minutes, ≤200 bars per call; rows [t,o,h,l,c,vol,turnover].
async function kucoin(symbol: string): Promise<Bar[]> {
  const out: Bar[] = [];
  for (let from = START; from < END; from += 200 * MIN) {
    const to = Math.min(END, from + 199 * MIN);
    const j = (await getJson(`https://api-futures.kucoin.com/api/v1/kline/query?symbol=${encodeURIComponent(symbol)}&granularity=1&from=${from}&to=${to}`)) as { code: string; data: number[][] };
    if (j.code !== "200000") throw new Error(`KuCoin ${symbol}: ${j.code}`);
    for (const r of j.data) out.push({ t: r[0]!, o: r[1]!, h: r[2]!, l: r[3]!, c: r[4]!, v: r[6] ?? 0 });
    await sleep(150);
  }
  return dedupe(out);
}
async function kucoinFunding(symbol: string) {
  const j = (await getJson(`https://api-futures.kucoin.com/api/v1/contract/funding-rates?symbol=${symbol}&from=${START}&to=${END}`)) as { data: { timepoint: number; fundingRate: number }[] };
  return (j.data ?? []).map((r) => ({ t: r.timepoint, rate: r.fundingRate })).sort((a, b) => a.t - b.t);
}

// Gate futures: /futures/usdt/candlesticks, `from`/`to` seconds; only the most recent 10,000 points exist.
async function gate(contract: string): Promise<Bar[]> {
  const out: Bar[] = [];
  const earliest = Math.max(START, Math.floor((Date.now() - 9_900 * MIN) / MIN) * MIN);
  for (let from = earliest; from < END; from += 1_000 * MIN) {
    const to = Math.min(END - MIN, from + 999 * MIN);
    const j = (await getJson(`https://api.gateio.ws/api/v4/futures/usdt/candlesticks?contract=${contract}&interval=1m&from=${from / 1000}&to=${to / 1000}`)) as { t: number; o: string; h: string; l: string; c: string; sum?: string }[];
    for (const r of j) out.push({ t: r.t * 1000, o: +r.o, h: +r.h, l: +r.l, c: +r.c, v: +(r.sum ?? 0) });
    await sleep(200);
  }
  return dedupe(out);
}
async function gateFunding(contract: string) {
  const j = (await getJson(`https://api.gateio.ws/api/v4/futures/usdt/funding_rate?contract=${contract}&limit=1000`)) as { t: number; r: string }[];
  return j.map((r) => ({ t: r.t * 1000, rate: +r.r })).filter((r) => r.t >= START && r.t < END).sort((a, b) => a.t - b.t);
}

// WEEX futures API v3 (public, keyless): /capi/v3/market/historyKlines, ≤100 bars per call, startTime/endTime
// inclusive, priceType LAST | INDEX | MARK; rows [openTime, o, h, l, c, baseVol, closeTime, quoteVol, ...].
async function weex(symbol: string, priceType: "LAST" | "INDEX" | "MARK"): Promise<Bar[]> {
  const out: Bar[] = [];
  for (let start = START; start < END; start += 100 * MIN) {
    const end = Math.min(END - MIN, start + 99 * MIN);
    const j = (await getJson(`https://api-contract.weex.com/capi/v3/market/historyKlines?symbol=${symbol}&interval=1m&startTime=${start}&endTime=${end}&limit=100&priceType=${priceType}`)) as (string | number)[][];
    for (const r of j) out.push({ t: +r[0]!, o: +r[1]!, h: +r[2]!, l: +r[3]!, c: +r[4]!, v: +(r[7] ?? 0) });
    await sleep(130); // 500 weight / 10 s, weight 5 per call
  }
  return dedupe(out);
}
// /capi/v3/market/fundingRate: span ≤ 7 days per call.
async function weexFunding(symbol: string) {
  const out: { t: number; rate: number }[] = [];
  for (let start = START; start < END; start += 7 * 24 * 60 * MIN) {
    const end = Math.min(END - 1, start + 7 * 24 * 60 * MIN - 1);
    const j = (await getJson(`https://api-contract.weex.com/capi/v3/market/fundingRate?symbol=${symbol}&startTime=${start}&endTime=${end}&limit=1000`)) as { fundingTime: number; fundingRate: string }[];
    for (const r of j) out.push({ t: +r.fundingTime, rate: +r.fundingRate });
    await sleep(200);
  }
  const m = new Map(out.map((r) => [r.t, r]));
  return [...m.values()].filter((r) => r.t >= START && r.t < END).sort((a, b) => a.t - b.t);
}

const jobs: [string, () => Promise<unknown[]>][] = [
  ["okx-ant-last", () => okx("history-candles", "ANTHROPIC-USDT-SWAP")],
  ["okx-ant-index", () => okx("history-index-candles", "ANTHROPIC-USDT")],
  ["okx-ant-mark", () => okx("history-mark-price-candles", "ANTHROPIC-USDT-SWAP")],
  ["okx-btc-last", () => okx("history-candles", "BTC-USDT-SWAP")],
  ["okx-btc-index", () => okx("history-index-candles", "BTC-USDT")],
  ["okx-btc-mark", () => okx("history-mark-price-candles", "BTC-USDT-SWAP")],
  ["okx-ant-funding", () => okxFunding("ANTHROPIC-USDT-SWAP")],
  ["okx-btc-funding", () => okxFunding("BTC-USDT-SWAP")],
  ["kc-ant-last", () => kucoin("ANTUSDTM")],
  ["kc-ant-index", () => kucoin(".KANTUSDT")],
  ["kc-btc-last", () => kucoin("XBTUSDTM")],
  ["kc-btc-index", () => kucoin(".KXBTUSDT")],
  ["kc-ant-funding", () => kucoinFunding("ANTUSDTM")],
  ["gate-ant-last", () => gate("ANT_USDT")],
  ["gate-ant-index", () => gate("index_ANT_USDT")],
  ["gate-ant-mark", () => gate("mark_ANT_USDT")],
  ["gate-ant-funding", () => gateFunding("ANT_USDT")],
  ["weex-ant-last", () => weex("ANTUSDT", "LAST")],
  ["weex-ant-index", () => weex("ANTUSDT", "INDEX")],
  ["weex-ant-mark", () => weex("ANTUSDT", "MARK")],
  ["weex-btc-last", () => weex("BTCUSDT", "LAST")],
  ["weex-btc-index", () => weex("BTCUSDT", "INDEX")],
  ["weex-btc-mark", () => weex("BTCUSDT", "MARK")],
  ["weex-ant-funding", () => weexFunding("ANTUSDT")],
  ["weex-btc-funding", () => weexFunding("BTCUSDT")],
];
const only = args.get("only")?.split(",");
for (const [name, fn] of jobs) {
  if (only && !only.includes(name)) continue;
  if (existsSync(join(cache, `${name}.json`))) { console.error(`[fetch] ${name} cached`); continue; }
  try { save(name, await fn()); } catch (e) { console.error(`[fetch] ${name} FAILED: ${(e as Error).message} ${(e as { cause?: Error }).cause?.message ?? ""}`); }
}
