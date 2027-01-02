import { describe, it, expect } from "vitest";
import { GammaTagger, bsGamma, gammaGroup, gammaTag, parseOption } from "./deribitGamma.js";

const NOW = Date.UTC(2027, 0, 2, 12);
const row = (name: string, oi: number, iv = 50, u = 50_000) => ({ instrument_name: name, open_interest: oi, mark_iv: iv, underlying_price: u });

describe("deribit gamma", () => {
  it("parses BTC and ETH option names", () => {
    expect(parseOption("BTC-3JAN27-50000-C", "BTC")).toEqual({ expiry: Date.UTC(2027, 0, 3, 8), strike: 50000, call: true });
    expect(parseOption("ETH-29JAN27-1600-P", "ETH")).toMatchObject({ strike: 1600, call: false });
    expect(parseOption("BTC-3JAN27-50000-C", "ETH")).toBeNull();
  });

  it("gamma peaks at the money and shrinks away from it", () => {
    const t = 7 / 365;
    const atm = bsGamma(50_000, 50_000, t, 0.5);
    expect(atm).toBeGreaterThan(bsGamma(50_000, 55_000, t, 0.5));
    expect(atm).toBeGreaterThan(bsGamma(50_000, 45_000, t, 0.5));
    expect(bsGamma(50_000, 50_000, 0, 0.5)).toBe(0);
  });

  it("nets calls against puts and finds the flip between a put wall and a call wall", () => {
    // Big puts below at 48k, big calls above at 52k: net positive at 50k+, negative lower down.
    const rows = [row("BTC-3JAN27-48000-P", 1000), row("BTC-3JAN27-52000-C", 1200), row("BTC-3JAN27-40000-C", 0)];
    const t = gammaTag(rows, "BTC", NOW)!;
    expect(t.price).toBe(50_000);
    expect(t.near).toBe(t.net); // everything expires within 2 days
    expect(gammaGroup(t)).toBe(t.net > 0 ? "long" : "short");
    expect(t.flip).not.toBeNull();
    expect(t.flip!).toBeGreaterThan(46_000);
    expect(t.flip!).toBeLessThan(54_000);
    expect([48000, 52000]).toContain(t.topStrike);
  });

  it("skips expired and empty options, and returns null with nothing left", () => {
    expect(gammaTag([row("BTC-1JAN27-50000-C", 100)], "BTC", NOW)).toBeNull(); // expired
    expect(gammaTag([row("BTC-3JAN27-50000-C", 0)], "BTC", NOW)).toBeNull(); // no OI
    expect(gammaGroup(null)).toBeNull();
  });

  it("fetches BTC and ETH only, and caches", async () => {
    let calls = 0;
    const f = (async (url: string) => {
      calls++;
      expect(url).toContain("currency=BTC");
      return new Response(JSON.stringify({ result: [row("BTC-3JAN27-50000-C", 10)] }));
    }) as unknown as typeof fetch;
    const g = new GammaTagger(f);
    expect(await g.tag("BTCUSDT", NOW)).not.toBeNull();
    await g.tag("BTCUSDT", NOW + 60_000);
    expect(calls).toBe(1);
    expect(await g.tag("COREUSDT", NOW)).toBeNull();
  });
});
