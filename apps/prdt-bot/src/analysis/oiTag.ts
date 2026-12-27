// Silent "OI falling" tag on fade alerts: the change in perp open interest over the
// last CLOSED clock hour before the alert, from OKX (rubik 1H) and Gate (5m stats,
// the same closed hour). Recorded on every alert, never shown in it, scored in
// `fadewatch --report`. The idea under test (reports/fade-vol-sentiment-2026-12-27.txt):
// when OI fell ≥ 0.54% in the hour before a dump call, longs were already flushed
// and the bounce wins more often. Backtest: OKX 70% (60 OOS calls, 60 days only);
// Gate, same hours, ~62%. Judge it at 180 tagged calls.

export interface OiTag {
  /** OKX OI change over the last closed hour, in % (null = no data). */
  okx: number | null;
  /** Gate OI change over the same closed hour, in % (null = no data). */
  gate: number | null;
}

/** OI change at or below this (in %) counts as "falling". */
export const OI_FALL_PCT = -0.54;
const HOUR = 3_600_000;

type Get = (url: string) => Promise<unknown>;
const defaultGet: Get = async (url) => {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 8000);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
};

const base = (symbol: string): string => symbol.replace(/USDT$/, "");

/** OKX rubik 1H rows are [startTs, oi, …], newest first. Uses only hours that closed by `at`. */
export function okxHourChange(rows: readonly (readonly string[])[], at: number): number | null {
  const closed = rows
    .map((r) => ({ t: Number(r[0]), oi: Number(r[1]) }))
    .filter((r) => Number.isFinite(r.t) && r.oi > 0 && r.t + HOUR <= at)
    .sort((a, b) => b.t - a.t);
  const [last, prev] = closed;
  if (!last || !prev || last.t - prev.t !== HOUR || last.t + HOUR <= at - 2 * HOUR) return null;
  return (last.oi / prev.oi - 1) * 100;
}

/** Gate 5m stats rows {time (s, bar start), open_interest}. Change from the close of H−1h to the close of H. */
export function gateHourChange(rows: readonly { time: number; open_interest: number }[], at: number): number | null {
  const H = Math.floor(at / HOUR) * HOUR;
  const endAt = (t: number) => rows.find((r) => r.time * 1000 + 300_000 === t);
  const a = endAt(H), b = endAt(H - HOUR);
  if (!a || !b || !(a.open_interest > 0) || !(b.open_interest > 0)) return null;
  return (a.open_interest / b.open_interest - 1) * 100;
}

export async function oiTag(symbol: string, at: number, get: Get = defaultGet): Promise<OiTag> {
  const s = base(symbol);
  const okx = get(`https://www.okx.com/api/v5/rubik/stat/contracts/open-interest-history?instId=${s}-USDT-SWAP&period=1H&limit=4`)
    .then((j) => {
      const d = j as { code?: string; data?: string[][] };
      return d.code === "0" && Array.isArray(d.data) ? okxHourChange(d.data, at) : null;
    })
    .catch(() => null);
  const from = Math.floor((Math.floor(at / HOUR) * HOUR - 2 * HOUR) / 1000);
  const gate = get(`https://api.gateio.ws/api/v4/futures/usdt/contract_stats?contract=${s}_USDT&interval=5m&from=${from}&limit=40`)
    .then((j) => (Array.isArray(j) ? gateHourChange(j as { time: number; open_interest: number }[], at) : null))
    .catch(() => null);
  return { okx: await okx, gate: await gate };
}

/** "falling" / "not" / null (no reading). OKX first; Gate when OKX is missing. */
export function oiGroup(t: OiTag | null | undefined, source: "okx" | "gate" | "either" = "either"): "falling" | "not" | null {
  if (!t) return null;
  const v = source === "okx" ? t.okx : source === "gate" ? t.gate : (t.okx ?? t.gate);
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  return v <= OI_FALL_PCT ? "falling" : "not";
}
