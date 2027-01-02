// Silent options-gamma tag on fade alerts (BTC and ETH, from Deribit's public book summary).
// CORE and MSTR, the other coins the alerts read, have no free options data.
//
// For every listed option: Black-Scholes gamma from Deribit's mark IV (rate 0), times open
// interest. Dealer gamma exposure (GEX) uses the common convention that dealers are long the
// calls and short the puts customers trade, so calls count + and puts −. It's an estimate:
// Deribit doesn't say who holds what.
// The idea under test: with dealers long gamma (net GEX > 0) they sell rallies and buy dips,
// so a dump should bounce more often; with net GEX < 0 they hedge with the move and dumps
// can run. Recorded after each alert is sent, never shown, scored in `fadewatch --report`.
// There is no free history of Deribit positioning, so it can only be judged from live calls.

const api = (cur: string): string => `https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=${cur}&kind=option`;
const YEAR_MS = 365 * 24 * 3_600_000;
const MONTHS: Record<string, number> = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };

export interface GammaRow {
  instrument_name: string;
  open_interest?: number;
  mark_iv?: number;
  underlying_price?: number;
}

export interface GammaTag {
  /** Price used (Deribit's underlying for the nearest expiry). */
  price: number;
  /** Net dealer GEX, $ per 1% move, all expiries. */
  net: number;
  /** Net GEX from expiries within 2 days. */
  near: number;
  /** Price where net GEX flips sign, searched within ±10% (null = no flip in range). */
  flip: number | null;
  /** Strike with the largest absolute GEX. */
  topStrike: number | null;
}

interface Opt { expiry: number; strike: number; call: boolean; oi: number; iv: number; underlying: number | null }

export function parseOption(name: string, cur: string): { expiry: number; strike: number; call: boolean } | null {
  const m = new RegExp(`^${cur}-(\\d{1,2})([A-Z]{3})(\\d{2})-(\\d+(?:\\.\\d+)?)-([CP])$`).exec(name);
  if (m === null) return null;
  const month = MONTHS[m[2]!];
  if (month === undefined) return null;
  return { expiry: Date.UTC(2000 + Number(m[3]), month, Number(m[1]), 8), strike: Number(m[4]), call: m[5] === "C" };
}

/** Black-Scholes gamma (rate 0). t in years, iv as a fraction. */
export function bsGamma(s: number, k: number, t: number, iv: number): number {
  if (!(s > 0 && k > 0 && t > 0 && iv > 0)) return 0;
  const v = iv * Math.sqrt(t);
  const d1 = (Math.log(s / k) + (iv * iv * t) / 2) / v;
  return Math.exp(-(d1 * d1) / 2) / Math.sqrt(2 * Math.PI) / (s * v);
}

/** Net dealer GEX ($ per 1% move) at price `s`, optionally only expiries before `until`. */
function gexAt(opts: readonly Opt[], s: number, now: number, until = Infinity): number {
  let g = 0;
  for (const o of opts) {
    if (o.expiry > until) continue;
    const t = (o.expiry - now) / YEAR_MS;
    g += (o.call ? 1 : -1) * o.oi * bsGamma(s, o.strike, t, o.iv) * s * s * 0.01;
  }
  return g;
}

export function gammaTag(rows: readonly GammaRow[], cur: string, now: number): GammaTag | null {
  const opts: Opt[] = [];
  for (const r of rows) {
    const p = parseOption(r.instrument_name, cur);
    if (p === null || p.expiry <= now) continue;
    const oi = r.open_interest ?? 0, iv = (r.mark_iv ?? 0) / 100;
    if (!(oi > 0 && iv > 0)) continue;
    opts.push({ ...p, oi, iv, underlying: typeof r.underlying_price === "number" ? r.underlying_price : null });
  }
  if (opts.length === 0) return null;
  const nearestExp = Math.min(...opts.map((o) => o.expiry));
  const price = opts.find((o) => o.expiry === nearestExp && o.underlying !== null)?.underlying ?? opts.find((o) => o.underlying !== null)?.underlying;
  if (price === undefined || price === null) return null;
  const net = gexAt(opts, price, now);
  const near = gexAt(opts, price, now, now + 2 * 24 * 3_600_000);
  // Flip: the price nearest the current one where net GEX changes sign, on a 0.25% grid within ±10%.
  let flip: number | null = null;
  const sign = Math.sign(net);
  for (let step = 1; step <= 40 && flip === null; step++) {
    for (const dir of [-1, 1]) {
      const s = price * (1 + dir * step * 0.0025);
      if (Math.sign(gexAt(opts, s, now)) !== sign) { flip = Math.round(s); break; }
    }
  }
  const byStrike = new Map<number, number>();
  for (const o of opts) {
    const t = (o.expiry - now) / YEAR_MS;
    byStrike.set(o.strike, (byStrike.get(o.strike) ?? 0) + (o.call ? 1 : -1) * o.oi * bsGamma(price, o.strike, t, o.iv) * price * price * 0.01);
  }
  let topStrike: number | null = null, top = 0;
  for (const [k, g] of byStrike) if (Math.abs(g) > top) { top = Math.abs(g); topStrike = k; }
  return { price, net: Math.round(net), near: Math.round(near), flip, topStrike };
}

/** Fetches and computes the tag for BTCUSDT / ETHUSDT; other symbols get null. Cached 10 minutes. */
export class GammaTagger {
  private cache = new Map<string, { at: number; tag: GammaTag | null }>();
  constructor(private readonly fetchImpl: typeof fetch = fetch, private readonly ttlMs = 10 * 60_000) {}

  async tag(symbol: string, now = Date.now()): Promise<GammaTag | null> {
    const cur = symbol.replace(/USDT$/, "");
    if (cur !== "BTC" && cur !== "ETH") return null;
    const hit = this.cache.get(cur);
    if (hit !== undefined && now - hit.at < this.ttlMs) return hit.tag;
    const res = await this.fetchImpl(api(cur), { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`deribit ${res.status} ${res.statusText}`);
    const body = (await res.json()) as { result?: GammaRow[] };
    if (!Array.isArray(body.result)) throw new Error("deribit: no result in response");
    const tag = gammaTag(body.result, cur, now);
    this.cache.set(cur, { at: now, tag });
    return tag;
  }
}

/** Report groups: dealers long gamma (net > 0) or short; and the price above or below the flip. */
export function gammaGroup(t: GammaTag | null | undefined): "long" | "short" | null {
  if (t === null || t === undefined) return null;
  return t.net > 0 ? "long" : "short";
}
