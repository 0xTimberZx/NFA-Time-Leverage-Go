import { describe, expect, it } from "vitest";
import { gateHourChange, oiGroup, oiTag, okxHourChange, OI_FALL_PCT } from "./oiTag.js";

const H = 3_600_000;
const at = Date.UTC(2026, 11, 27, 14, 20); // 14:20 → last closed hour is 13:00–14:00

describe("okxHourChange", () => {
  it("uses the last closed hour vs the one before, never the open hour", () => {
    const rows = [
      [String(Date.UTC(2026, 11, 27, 14)), "900"], // still open at 14:20: ignored
      [String(Date.UTC(2026, 11, 27, 13)), "990"],
      [String(Date.UTC(2026, 11, 27, 12)), "1000"],
    ];
    expect(okxHourChange(rows, at)).toBeCloseTo(-1, 6);
  });
  it("is null when the hours are not consecutive or stale", () => {
    expect(okxHourChange([[String(Date.UTC(2026, 11, 27, 13)), "990"], [String(Date.UTC(2026, 11, 27, 11)), "1000"]], at)).toBeNull();
    expect(okxHourChange([[String(Date.UTC(2026, 11, 27, 9)), "990"], [String(Date.UTC(2026, 11, 27, 8)), "1000"]], at)).toBeNull();
  });
});

describe("gateHourChange", () => {
  it("compares the 5m bars closing at 13:00 and 14:00", () => {
    const bar = (end: number, oi: number) => ({ time: (end - 300_000) / 1000, open_interest: oi });
    const rows = [bar(Date.UTC(2026, 11, 27, 13), 2000), bar(Date.UTC(2026, 11, 27, 13, 30), 1990), bar(Date.UTC(2026, 11, 27, 14), 1980)];
    expect(gateHourChange(rows, at)).toBeCloseTo(-1, 6);
    expect(gateHourChange(rows.slice(1), at)).toBeNull();
  });
});

describe("oiTag", () => {
  it("fetches both venues and survives one failing", async () => {
    const get = async (url: string) => {
      if (url.includes("okx.com")) {
        expect(url).toContain("instId=BTC-USDT-SWAP");
        return { code: "0", data: [[String(Date.UTC(2026, 11, 27, 13)), "994"], [String(Date.UTC(2026, 11, 27, 12)), "1000"]] };
      }
      throw new Error("blocked");
    };
    const t = await oiTag("BTCUSDT", at, get);
    expect(t.okx).toBeCloseTo(-0.6, 6);
    expect(t.gate).toBeNull();
    expect(oiGroup(t)).toBe("falling");
  });
  it("groups by threshold, OKX first then Gate", () => {
    expect(OI_FALL_PCT).toBe(-0.54);
    expect(oiGroup({ okx: -0.2, gate: -2 })).toBe("not");
    expect(oiGroup({ okx: null, gate: -0.6 })).toBe("falling");
    expect(oiGroup({ okx: null, gate: null })).toBeNull();
    expect(oiGroup({ okx: -0.6, gate: -0.1 }, "gate")).toBe("not");
    expect(oiGroup(undefined)).toBeNull();
  });
});
