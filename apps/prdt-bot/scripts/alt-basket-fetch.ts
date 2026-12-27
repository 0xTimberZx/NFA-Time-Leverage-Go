// Fetch + cache 5m bars for the alt-basket study (research only).
//
// Usage: FEED_SOURCE=okx npx tsx scripts/alt-basket-fetch.ts --days 540 --cache <dir> [--end ISO] [--symbols A,B]
// Writes <cache>/<SYMBOL>-5m-<days>d-<end>.json (same naming as flip-after-loss.ts).

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fetchHistory } from "../src/feed/binance.js";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1] ?? "");
const days = Number(args.get("days") ?? 540);
const cacheDir = args.get("cache") ?? "/tmp/alt-basket-cache";
const end = Date.parse(args.get("end") ?? "2026-12-27T00:00:00Z");
const symbols = (args.get("symbols") ?? "LTCUSDT,ZECUSDT,BCHUSDT,BTCUSDT,ETHUSDT,COREUSDT").split(",");
mkdirSync(cacheDir, { recursive: true });

await Promise.all(
  symbols.map(async (symbol) => {
    const path = join(cacheDir, `${symbol}-5m-${days}d-${end}.json`);
    if (existsSync(path)) return console.error(`[fetch] ${symbol} cached`);
    console.error(`[fetch] ${symbol}: ${days}d of 5m…`);
    try {
      const c = await fetchHistory({ symbol, interval: "5m", count: Math.ceil((days * 1440) / 5), endTime: end });
      writeFileSync(path, JSON.stringify(c));
      console.error(`[fetch] ${symbol}: ${c.length} bars ${new Date(c[0]!.openTime).toISOString()} → ${new Date(c[c.length - 1]!.closeTime).toISOString()}`);
    } catch (e) {
      console.error(`[fetch] ${symbol} FAILED: ${(e as Error).message}`);
    }
  })
);
