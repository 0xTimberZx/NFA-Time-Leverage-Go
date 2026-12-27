// Data pull for the 8-hour edge study (scripts/edge-8h.ts). Research only:
// public, free, unauthenticated endpoints; nothing is written outside --cache.
//
//   FEED_SOURCE=okx npx tsx scripts/edge-8h-fetch.ts --cache <dir> [--days 540] [--end ms]
//
// Writes, per asset (BTCUSDT, ETHUSDT):
//   <A>-1h.json, <A>-15m.json, <A>-5m.json   OKX spot candles (src/feed fetchHistory)
//   <A>-oi-okx-1h.json   OKX rubik open-interest-history, period 1H (as deep as it serves)
//   <A>-oi-okx-1d.json   OKX rubik open-interest-history, period 1D
//   <A>-oi-gate-1h.json  Gate USDT-perp contract_stats, interval 1h (180-day API limit)
//   <A>-oi-gate-5m.json  Gate contract_stats 5m, last 3 days only (timestamp-semantics check)
//   <A>-oi-okx-5m.json   OKX rubik 5m, last 100 points only (timestamp-semantics check)
//   <A>-fund-okx.json, <A>-fund-gate.json  funding-rate history
// Every series is stored as ascending [{ t, ... }] with t in ms. Bybit v5 was tried
// and is geo-blocked from this network (CloudFront 403), so it is not used.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fetchHistory, type Interval } from "../src/feed/binance.js";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1] ?? "");
const cache = args.get("cache");
if (!cache) throw new Error("--cache <dir> is required");
const days = Number(args.get("days") ?? 540);
const H = 3_600_000;
const end = Number(args.get("end") ?? Math.floor(Date.now() / H) * H);
const assets = (args.get("assets") ?? "BTCUSDT,ETHUSDT").split(",");
const skip5m = args.get("skip5m") === "1";
mkdirSync(cache, { recursive: true });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function getJson(url: string): Promise<unknown> {
  for (let a = 0; a < 7; a++) {
    const r = await fetch(url, { headers: { "user-agent": "research-script" } });
    if (r.status === 429 || r.status >= 500) {
      await sleep(600 * 2 ** a);
      continue;
    }
    const j = (await r.json()) as { code?: string };
    if (j && typeof j === "object" && "code" in j && (j.code === "50011" || j.code === "50013")) {
      await sleep(600 * 2 ** a);
      continue;
    }
    return j;
  }
  throw new Error(`gave up on ${url}`);
}
function save(name: string, data: unknown): void {
  writeFileSync(join(cache!, name), JSON.stringify(data));
  console.error(`[edge-8h-fetch] wrote ${name} (${Array.isArray(data) ? data.length : "?"} rows)`);
}
const have = (name: string) => existsSync(join(cache!, name));

async function okxOi(inst: string, period: "1H" | "1D"): Promise<{ t: number; oiCcy: number; oiUsd: number }[]> {
  const step = period === "1H" ? H : 24 * H;
  const out = new Map<number, { t: number; oiCcy: number; oiUsd: number }>();
  let cursor = end + step;
  for (let page = 0; page < 400; page++) {
    const j = (await getJson(`https://www.okx.com/api/v5/rubik/stat/contracts/open-interest-history?instId=${inst}&period=${period}&end=${cursor}&limit=100`)) as { code: string; data: string[][] };
    if (j.code !== "0" || j.data.length === 0) break;
    for (const r of j.data) out.set(Number(r[0]), { t: Number(r[0]), oiCcy: Number(r[2]), oiUsd: Number(r[3]) });
    const oldest = Math.min(...j.data.map((r) => Number(r[0])));
    if (oldest >= cursor) break;
    cursor = oldest;
    await sleep(120);
  }
  return [...out.values()].sort((a, b) => a.t - b.t);
}

async function okxFunding(inst: string): Promise<{ t: number; rate: number }[]> {
  const out = new Map<number, { t: number; rate: number }>();
  let after = end + 1;
  for (let page = 0; page < 100; page++) {
    const j = (await getJson(`https://www.okx.com/api/v5/public/funding-rate-history?instId=${inst}&after=${after}&limit=100`)) as { code: string; data: { fundingTime: string; realizedRate: string; fundingRate: string }[] };
    if (j.code !== "0" || j.data.length === 0) break;
    for (const r of j.data) out.set(Number(r.fundingTime), { t: Number(r.fundingTime), rate: Number(r.realizedRate || r.fundingRate) });
    after = Math.min(...j.data.map((r) => Number(r.fundingTime)));
    await sleep(120);
  }
  return [...out.values()].sort((a, b) => a.t - b.t);
}

async function gateStats(contract: string, interval: "1h" | "5m", fromMs: number): Promise<{ t: number; oi: number; oiUsd: number }[]> {
  const step = interval === "1h" ? H : 300_000;
  const out = new Map<number, { t: number; oi: number; oiUsd: number }>();
  let from = Math.ceil(fromMs / step) * step;
  while (from < end) {
    const to = Math.min(end, from + 99 * step);
    const j = (await getJson(`https://api.gateio.ws/api/v4/futures/usdt/contract_stats?contract=${contract}&interval=${interval}&from=${from / 1000}&to=${to / 1000}&limit=100`)) as { time: number; open_interest: number; open_interest_usd: number }[] | { label: string; message: string };
    if (!Array.isArray(j)) throw new Error(`gate ${contract}: ${j.label} ${j.message}`);
    for (const r of j) out.set(r.time * 1000, { t: r.time * 1000, oi: r.open_interest, oiUsd: r.open_interest_usd });
    from = to + step;
    await sleep(150);
  }
  return [...out.values()].sort((a, b) => a.t - b.t);
}

async function gateFunding(contract: string, fromMs: number): Promise<{ t: number; rate: number }[]> {
  const out = new Map<number, { t: number; rate: number }>();
  let from = fromMs;
  while (from < end) {
    const to = Math.min(end, from + 60 * 24 * H);
    const j = (await getJson(`https://api.gateio.ws/api/v4/futures/usdt/funding_rate?contract=${contract}&from=${Math.floor(from / 1000)}&to=${Math.floor(to / 1000)}&limit=1000`)) as { t: number; r: string }[] | { label: string; message: string };
    if (!Array.isArray(j)) throw new Error(`gate funding ${contract}: ${j.label} ${j.message}`);
    for (const r of j) out.set(r.t * 1000, { t: r.t * 1000, rate: Number(r.r) });
    from = to;
    await sleep(150);
  }
  return [...out.values()].sort((a, b) => a.t - b.t);
}

const PER_DAY: Record<string, number> = { "1h": 24, "15m": 96, "5m": 288 };
for (const a of assets) {
  const base = a.replace(/USDT$/, "");
  for (const iv of ["1h", "15m", ...(skip5m ? [] : ["5m"])] as Interval[]) {
    const name = `${a}-${iv}.json`;
    if (have(name)) continue;
    console.error(`[edge-8h-fetch] ${a} ${iv}…`);
    const c = await fetchHistory({ symbol: a, interval: iv, count: days * PER_DAY[iv]! + 400, endTime: end - 1 });
    save(name, c.filter((x) => x.closeTime < end));
  }
  const inst = `${base}-USDT-SWAP`;
  const contract = `${base}_USDT`;
  if (!have(`${a}-oi-okx-1h.json`)) save(`${a}-oi-okx-1h.json`, await okxOi(inst, "1H"));
  if (!have(`${a}-oi-okx-5m.json`)) {
    // Latest ~8h of OKX 5m OI, only to check what instant a 1H stamp stands for.
    const j = (await getJson(`https://www.okx.com/api/v5/rubik/stat/contracts/open-interest-history?instId=${inst}&period=5m&end=${end}&limit=100`)) as { data: string[][] };
    save(`${a}-oi-okx-5m.json`, j.data.map((r) => ({ t: Number(r[0]), oiCcy: Number(r[2]), oiUsd: Number(r[3]) })).sort((x, y) => x.t - y.t));
  }
  if (!have(`${a}-oi-okx-1d.json`)) save(`${a}-oi-okx-1d.json`, await okxOi(inst, "1D"));
  const gateFrom = end - 179 * 24 * H;
  if (!have(`${a}-oi-gate-1h.json`)) save(`${a}-oi-gate-1h.json`, await gateStats(contract, "1h", gateFrom));
  if (!have(`${a}-oi-gate-5m.json`)) save(`${a}-oi-gate-5m.json`, await gateStats(contract, "5m", end - 3 * 24 * H));
  if (!have(`${a}-fund-okx.json`)) save(`${a}-fund-okx.json`, await okxFunding(inst));
  if (!have(`${a}-fund-gate.json`)) save(`${a}-fund-gate.json`, await gateFunding(contract, gateFrom));
}
if (!have("meta.json")) save("meta.json", { end, days, fetchedAt: Date.now() });
console.error("[edge-8h-fetch] done");
