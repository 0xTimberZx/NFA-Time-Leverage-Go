import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SubscriberStore, decrypt, encrypt, parseCommand, broadcastText, formatBotRecord, DELIVERY_KEEP_MS } from "./subscribers.js";
import type { FadeCall, FadeWatchConfig } from "./fadeWatch.js";

const tmp = () => join(mkdtempSync(join(tmpdir(), "subs-")), "subs.enc.json");
const OWNER = "42";
const SUB = "777";

describe("encryption", () => {
  it("round-trips, hides the content, and refuses the wrong key", () => {
    const sealed = encrypt('{"chatId":"777"}', "k1");
    expect(sealed).not.toContain("777");
    expect(decrypt(sealed, "k1")).toBe('{"chatId":"777"}');
    expect(() => decrypt(sealed, "k2")).toThrow();
  });
});

describe("SubscriberStore", () => {
  it("adds, stops and purges, and the file never holds a chat id in clear text", () => {
    const p = tmp();
    const s = new SubscriberStore(p, "key");
    expect(s.add(SUB, 1000)).toBe(true);
    expect(s.add(SUB, 2000)).toBe(false);
    s.recordDelivery({ key: "BTCUSDT@1", chatId: SUB, messageId: 5, ts: 1000 }, 1000);
    s.addOutcome(SUB, { ts: 1, symbol: "BTCUSDT", barClose: 1, outcome: "won", text: "won", sourceMessageId: 9 });
    expect(readFileSync(p, "utf8")).not.toContain(SUB);

    const again = new SubscriberStore(p, "key");
    expect(again.list()).toEqual([{ chatId: SUB, joinedAt: 1000, lastContactAt: 1000 }]);
    expect(again.deliveriesOf("BTCUSDT@1")).toHaveLength(1);
    expect(again.outcomesOf(SUB)).toEqual([{ ts: 1, symbol: "BTCUSDT", barClose: 1, outcome: "won", text: "won", sourceMessageId: 9 }]);

    // /stop keeps the record; follow-ups stop because they're no longer subscribed.
    expect(again.remove(SUB)).toBe(true);
    expect(again.deliveriesOf("BTCUSDT@1")).toEqual([]);
    expect(again.outcomesOf(SUB)).toHaveLength(1);

    expect(again.purge(SUB)).toEqual({ subscribed: false, deliveries: 1, outcomes: 1 });
    const after = new SubscriberStore(p, "key");
    expect(after.list()).toEqual([]);
    expect(after.outcomesOf(SUB)).toEqual([]);
    expect(after.messagesOf(SUB).size).toBe(0);
  });

  it("refuses to open with the wrong key rather than starting empty", () => {
    const p = tmp();
    new SubscriberStore(p, "key").add(SUB, 1);
    expect(() => new SubscriberStore(p, "other")).toThrow(/SUBSCRIBER_KEY/);
  });

  it("drops deliveries older than two weeks", () => {
    const s = new SubscriberStore(tmp(), "key");
    s.add(SUB, 0);
    s.recordDelivery({ key: "old", chatId: SUB, messageId: 1, ts: 0 }, 0);
    s.recordDelivery({ key: "new", chatId: SUB, messageId: 2, ts: DELIVERY_KEEP_MS + 1 }, DELIVERY_KEEP_MS + 1);
    expect([...s.messagesOf(SUB).values()]).toEqual(["new"]);
  });
});

describe("parseCommand", () => {
  it.each([
    ["/start", "start"], ["/start _tgr_5sJHKpUyODk5", "start"], ["/START", "start"], ["/start@TPeeper_bot", "start"],
    ["/stop", "stop"], ["/unsubscribe", "stop"], ["/purge", "purge"], ["/delete", "purge"], ["/purge confirm", "purge-confirm"],
    ["/purge_confirm", "purge-confirm"], ["/help", "help"], ["won", null], ["/whatever", null], ["start", null],
    ["/record", "record"], ["/status", "record"], ["/stats@TPeeper_bot", "record"], ["/subs", "subs"],
    ["/broadcast", "broadcast"], ["/broadcast Hello\nall", "broadcast"], ["record", null],
  ])("%s → %s", (text, want) => expect(parseCommand(text)).toBe(want));
});

const cfg = (dir: string): FadeWatchConfig => ({
  lead: "COREUSDT", targets: ["BTCUSDT"], interval: "5m", params: { windowBars: 6, holdBars: 6, leadMovePct: 0.015, ownMovePct: 0.0015, side: "dump" },
  maxLateSec: 120, wakeOffsetSec: 3, statePath: join(dir, "s.json"), journalPath: join(dir, "j.jsonl"),
  outcomesPath: join(dir, "o.jsonl"), reviewsPath: null, backtestBlowoutRate: {}, backtest: {}, breakeven: 0.526, autoMissAfterMin: 120, againstPct: 0,
  shadowRules: [], shadowJournalPath: null, confidence: { window: 50, minSettled: 50, upAt: 0.55, downBelow: 0.526 },
  sandwich: { enabled: false, dipPct: 0.002, withinMin: 15 }, sandwichesPath: null, confirm: null, nyOpenCaution: false,
});

const call: FadeCall = {
  ts: 1_000_000, symbol: "BTCUSDT", lead: "COREUSDT", bet: "UP", barClose: 999_999, lateSec: 4, signalClose: 100,
  alertPrice: 100, settleAt: 2_800_000, holdMin: 30, leadPct: -0.02, ownPct: -0.005, telegramMessageId: 10,
};

/** A fake Telegram: queue updates for getUpdates, record every sendMessage. */
function fakeTelegram(opts: { blocked?: Set<string> } = {}) {
  const sent: Record<string, unknown>[] = [];
  const calls: Record<string, unknown>[] = [];
  let queue: unknown[] = [];
  let nextId = 900;
  let updateId = 1;
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    const method = url.split("/").pop()!;
    const body = JSON.parse(init.body) as Record<string, unknown>;
    if (method === "getUpdates") {
      const result = queue;
      queue = [];
      return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
    }
    if (opts.blocked?.has(String(body["chat_id"]))) {
      return new Response(JSON.stringify({ ok: false, description: "Forbidden: bot was blocked by the user" }), { status: 403 });
    }
    calls.push({ method, ...body });
    if (method === "createInvoiceLink") return new Response(JSON.stringify({ ok: true, result: "https://t.me/$inv" }), { status: 200 });
    if (method !== "sendMessage") return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    sent.push(body);
    return new Response(JSON.stringify({ ok: true, result: { message_id: nextId++ } }), { status: 200 });
  });
  const say = (chatId: string, text: string, replyTo?: number) =>
    queue.push({
      update_id: updateId++,
      message: { message_id: 100 + updateId, date: 1_700, text, chat: { id: chatId }, ...(replyTo === undefined ? {} : { reply_to_message: { message_id: replyTo } }) },
    });
  const push = (u: Record<string, unknown>) => queue.push({ update_id: updateId++, ...u });
  return { sent, calls, say, push };
}

async function watcherWith(dir: string, store: SubscriberStore | null, extra: Partial<FadeWatchConfig> = {}) {
  const { FadeWatcher } = await import("./fadeWatch.js");
  const { TelegramInbox } = await import("./fadeReplies.js");
  const { AlertDispatcher } = await import("../alerts.js");
  writeFileSync(join(dir, "j.jsonl"), JSON.stringify(call) + "\n");
  return new FadeWatcher({ ...cfg(dir), ...extra }, new AlertDispatcher([]), undefined, new TelegramInbox("TOKEN", OWNER, { attempts: 1, baseDelayMs: 0, sleep: async () => {} }), null, store);
}

describe("FadeWatcher with direct-message subscribers", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("/start subscribes, alerts and follow-ups reach them, their replies stay out of your record, /purge wipes them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fadesubs-"));
    const store = new SubscriberStore(join(dir, "subs.enc.json"), "key");
    const tg = fakeTelegram();
    const w = await watcherWith(dir, store);
    const priv = w as unknown as {
      broadcastAlert(a: unknown, key: string, now: number): Promise<void>;
      followUpSubscribers(c: FadeCall, t: (chatId: string) => string): Promise<void>;
    };

    tg.say(SUB, "/start _tgr_abc");
    await w.checkReplies(0);
    expect(store.has(SUB)).toBe(true);
    expect(String(tg.sent.at(-1)!["text"])).toContain("subscribed");

    // A new alert goes to them, and a follow-up threads under their copy.
    await priv.broadcastAlert({ symbol: "BTCUSDT", timeframeMin: 30, direction: "UP", confidence: 0, entryPrice: 100, reason: "why", strategy: "fade-watch", live: false, ts: 1 }, "BTCUSDT@999999", 1_000_000);
    const alertMsg = tg.sent.at(-1)!;
    expect(alertMsg).toMatchObject({ chat_id: SUB });
    expect(String(alertMsg["text"])).toContain("BTC — bet UP");
    await priv.followUpSubscribers(call, () => "result: won");
    expect(tg.sent.at(-1)).toMatchObject({ chat_id: SUB, text: "result: won", reply_parameters: { message_id: 900 + 1 } });

    // Their "won" is logged to their record, not yours.
    tg.say(SUB, "won", 901);
    await w.checkReplies(0);
    expect(store.outcomesOf(SUB)).toEqual([expect.objectContaining({ symbol: "BTCUSDT", outcome: "won" })]);
    expect(() => readFileSync(join(dir, "o.jsonl"), "utf8")).toThrow(); // owner log untouched

    // /purge asks first; /purge confirm deletes everything.
    tg.say(SUB, "/purge");
    await w.checkReplies(0);
    expect(store.has(SUB)).toBe(true);
    tg.say(SUB, "/purge confirm");
    await w.checkReplies(0);
    expect(store.has(SUB)).toBe(false);
    expect(store.outcomesOf(SUB)).toEqual([]);
    expect(store.messagesOf(SUB).size).toBe(0);
    expect(String(tg.sent.at(-1)!["text"])).toContain("Deleted your subscription");
  });

  it("deletes the data of someone who blocked the bot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fadesubs-"));
    const store = new SubscriberStore(join(dir, "subs.enc.json"), "key");
    store.add(SUB, 1);
    fakeTelegram({ blocked: new Set([SUB]) });
    const w = await watcherWith(dir, store);
    await (w as unknown as { broadcastAlert(a: unknown, k: string, n: number): Promise<void> }).broadcastAlert(
      { symbol: "BTCUSDT", timeframeMin: 30, direction: "UP", confidence: 0, entryPrice: 1, reason: "x", strategy: "fade-watch", live: false, ts: 1 }, "k", 1
    );
    expect(store.has(SUB)).toBe(false);
  });

  it("the owner chat can't purge, and without a key nothing is stored", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fadesubs-"));
    const tg = fakeTelegram();
    const w = await watcherWith(dir, null);
    tg.say(OWNER, "/purge");
    tg.say(SUB, "/start");
    await w.checkReplies(0);
    expect(String(tg.sent[0]!["text"])).toContain("owner chat");
    expect(String(tg.sent[1]!["text"])).toContain("aren't switched on");
  });
});

describe("quiet-day tips", () => {
  afterEach(() => vi.unstubAllGlobals());
  const H = 3_600_000;

  it("one tip after 24h with no alert, in order, never to the owner, none after the last", async () => {
    const { TIPS } = await import("./subscribers.js");
    const dir = mkdtempSync(join(tmpdir(), "fadetips-"));
    const store = new SubscriberStore(join(dir, "subs.enc.json"), "key");
    store.add(SUB, 0);
    store.add(OWNER, 0); // even if the owner pressed Start somehow, they get no tips
    const tg = fakeTelegram();
    const w = await watcherWith(dir, store);

    expect(await w.sendQuietTips(23 * H)).toBe(0); // not quiet long enough
    expect(await w.sendQuietTips(24 * H)).toBe(1);
    expect(tg.sent.at(-1)).toMatchObject({ chat_id: SUB, text: TIPS[0] });
    expect(await w.sendQuietTips(30 * H)).toBe(0); // one per quiet stretch

    // An alert resets the clock.
    store.recordDelivery({ key: "k", chatId: SUB, messageId: 1, ts: 40 * H }, 40 * H);
    expect(await w.sendQuietTips(60 * H)).toBe(0);
    expect(await w.sendQuietTips(64 * H)).toBe(1);
    expect(tg.sent.at(-1)).toMatchObject({ text: TIPS[1] });

    // Run through the rest; after the last tip, nothing more.
    for (let i = 2, t = 88 * H; i < TIPS.length; i++, t += 24 * H) expect(await w.sendQuietTips(t)).toBe(1);
    expect(await w.sendQuietTips(10_000 * H)).toBe(0);
    expect(tg.sent.filter((m) => m["chat_id"] === OWNER)).toEqual([]);
  });
});

describe("subscriber texts", () => {
  it("welcome, purge and tips never mention CORE", async () => {
    const { WELCOME, HELP, PURGE_ASK, TIPS, purgeDone } = await import("./subscribers.js");
    const record = formatBotRecord([true, false, true], 0, 3_600_000);
    for (const t of [WELCOME, HELP, PURGE_ASK, record, ...TIPS, purgeDone({ subscribed: true, deliveries: 1, outcomes: 1 })]) expect(t).not.toMatch(/core/i);
  });
});

describe("/streak", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("answers anyone, owner included, with the bot's streaks", async () => {
    expect(parseCommand("/streak")).toBe("streak");
    const dir = mkdtempSync(join(tmpdir(), "fadestreak-"));
    const tg = fakeTelegram();
    const w = await watcherWith(dir, new SubscriberStore(join(dir, "subs.enc.json"), "key"));
    tg.say(OWNER, "/streak");
    tg.say(SUB, "/streaks");
    await w.checkReplies(0);
    expect(tg.sent.map((m) => m["chat_id"])).toEqual([OWNER, SUB]);
    for (const m of tg.sent) expect(String(m["text"])).toContain("No settled calls yet");
  });
});

describe("broadcastText", () => {
  it("keeps the owner's text as typed", () => {
    expect(broadcastText("/broadcast Heads up: NO alerts\ntonight")).toBe("Heads up: NO alerts\ntonight");
    expect(broadcastText("/broadcast@TPeeper_bot  hi ")).toBe("hi");
    expect(broadcastText("/broadcast")).toBe("");
  });
});

describe("formatBotRecord", () => {
  it("shows the win rate against the 54.1% breakeven, the current run and the last alert", () => {
    const results = [...Array<boolean>(58).fill(true), ...Array<boolean>(40).fill(false), true, true];
    const t = formatBotRecord(results, 0, 3 * 3_600_000);
    expect(t).toContain("60 won of 100 settled calls: 60.0%, above the 54.1% breakeven at PRDT's 1.85x payout");
    expect(t).toContain("Current run: 2 wins in a row.");
    expect(t).toContain("Last alert: 3 h ago.");
    expect(formatBotRecord([true, false], null, 0)).toContain("below the 54.1% breakeven");
    expect(formatBotRecord([false], null, 0)).toContain("1 loss in a row");
    expect(formatBotRecord([], null, 0)).toContain("No settled calls yet");
  });
});

describe("/record, /help and owner commands", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("a subscriber's /record shows the bot's record and their own tally, never the owner's", async () => {
    const dir = mkdtempSync(join(tmpdir(), "faderec-"));
    const store = new SubscriberStore(join(dir, "subs.enc.json"), "key");
    store.add(SUB, 0);
    store.recordDelivery({ key: "BTCUSDT@999999", chatId: SUB, messageId: 901, ts: 1_000_000 }, 1_000_000);
    store.addOutcome(SUB, { ts: 2_900_000, symbol: "BTCUSDT", barClose: 999_999, outcome: "won", text: "won" });
    const tg = fakeTelegram();
    const w = await watcherWith(dir, store);
    vi.spyOn(Date, "now").mockReturnValue(3_000_000);
    tg.say(SUB, "/record");
    await w.checkReplies(0);
    vi.restoreAllMocks();
    const text = String(tg.sent.at(-1)!["text"]);
    expect(tg.sent.at(-1)).toMatchObject({ chat_id: SUB });
    expect(text).toContain("The bot's live record");
    expect(text).toContain("Your record: 1 won · 0 lost · 0 missed");
    expect(text).not.toMatch(/core/i);
  });

  it("/help lists the commands; /start twice says already subscribed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fadehelp-"));
    const store = new SubscriberStore(join(dir, "subs.enc.json"), "key");
    const tg = fakeTelegram();
    const w = await watcherWith(dir, store);
    tg.say(SUB, "/help");
    tg.say(SUB, "/start");
    tg.say(SUB, "/start");
    await w.checkReplies(0);
    const texts = tg.sent.map((m) => String(m["text"]));
    expect(texts[0]).toContain("/record");
    expect(texts[0]).toContain("send /start");
    expect(texts[1]).toContain("You're subscribed");
    expect(texts[2]).toContain("already subscribed");
    expect(store.list()).toHaveLength(1);
  });

  it("/subs and /broadcast work only in the owner chat; /broadcast reaches every subscriber but the owner", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fadeowner-"));
    const store = new SubscriberStore(join(dir, "subs.enc.json"), "key");
    store.add(SUB, Date.now());
    store.add("888", 0);
    store.add(OWNER, 0);
    const tg = fakeTelegram();
    const w = await watcherWith(dir, store);
    tg.say(SUB, "/subs");
    tg.say(SUB, "/broadcast hi");
    await w.checkReplies(0);
    expect(tg.sent.map((m) => String(m["text"]))).toEqual([expect.stringContaining("for the bot's owner"), expect.stringContaining("for the bot's owner")]);

    tg.sent.length = 0;
    tg.say(OWNER, "/subs");
    tg.say(OWNER, "/broadcast No alerts tonight: Binance maintenance.");
    tg.say(OWNER, "/broadcast");
    await w.checkReplies(0);
    expect(String(tg.sent[0]!["text"])).toContain("2 subscribers by direct message (you not counted), 1 joined in the last 7 days");
    expect(String(tg.sent[0]!["text"])).not.toContain(SUB);
    const notes = tg.sent.filter((m) => String(m["text"]).includes("Binance maintenance"));
    expect(notes.map((m) => m["chat_id"]).sort()).toEqual([SUB, "888"]);
    expect(String(tg.sent.at(-2)!["text"])).toContain("Sent to 2 of 2 subscribers");
    expect(String(tg.sent.at(-1)!["text"])).toContain("Usage: /broadcast");
  });

  it("in the owner chat /record stays the owner's own record command; /status shows the bot's", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fadeownrec-"));
    const tg = fakeTelegram();
    const w = await watcherWith(dir, new SubscriberStore(join(dir, "subs.enc.json"), "key"));
    tg.say(OWNER, "/record");
    tg.say(OWNER, "/status");
    await w.checkReplies(0);
    expect(tg.sent.map((m) => String(m["text"]))).toEqual([expect.stringContaining("The bot's live record")]);
  });
});

describe("paid tier (Telegram Stars)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const D = 86_400_000;
  const alert = { symbol: "BTCUSDT", timeframeMin: 30, direction: "UP", confidence: 0, entryPrice: 100, reason: "why", strategy: "fade-watch", live: false, ts: 1 };
  type Priv = {
    broadcastAlert(a: unknown, key: string, now: number): Promise<void>;
    sendFreeRecaps(c: FadeCall, finalPct: number, now: number): Promise<void>;
    paidTierHousekeeping(now: number): Promise<void>;
  };

  it("starsPriceFrom reads a whole number of Stars, anything else is off", async () => {
    const { starsPriceFrom } = await import("./fadeWatch.js");
    expect(starsPriceFrom(undefined)).toBe(0);
    expect(starsPriceFrom("off")).toBe(0);
    expect(starsPriceFrom("500")).toBe(500);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(starsPriceFrom("4.5")).toBe(0);
    expect(starsPriceFrom("lots")).toBe(0);
  });

  it("off by default: everyone gets live alerts, /subscribe says they're free", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paidoff-"));
    const store = new SubscriberStore(join(dir, "subs.enc.json"), "key");
    store.add(SUB, 0);
    const tg = fakeTelegram();
    const w = await watcherWith(dir, store);
    await (w as unknown as Priv).broadcastAlert(alert, "k", 1);
    expect(tg.sent.at(-1)).toMatchObject({ chat_id: SUB });
    tg.say(SUB, "/subscribe");
    await w.checkReplies(0);
    expect(String(tg.sent.at(-1)!["text"])).toContain("free right now");
  });

  it("existing subscribers get 30 free days and one note; new ones are free tier; lapse note once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paidtrial-"));
    const store = new SubscriberStore(join(dir, "subs.enc.json"), "key");
    store.add(SUB, 0);
    const tg = fakeTelegram();
    const w = await watcherWith(dir, store, { starsPrice: 500 });
    const priv = w as unknown as Priv;
    await priv.paidTierHousekeeping(10 * D);
    await priv.paidTierHousekeeping(11 * D); // only once
    expect(tg.sent.filter((m) => String(m["text"]).includes("free for the next 30 days"))).toHaveLength(1);
    store.add("888", 12 * D); // joined after launch: free tier

    await priv.broadcastAlert(alert, "k1", 12 * D);
    expect(tg.sent.at(-1)).toMatchObject({ chat_id: SUB });
    expect(tg.sent.filter((m) => m["chat_id"] === "888")).toEqual([]);

    // The free-tier subscriber gets a one-line result after the round; the trial one doesn't.
    await priv.sendFreeRecaps({ ...call, ts: 12 * D + 1 }, 0.003, 12 * D + 2);
    const recap = tg.sent.at(-1)!;
    expect(recap).toMatchObject({ chat_id: "888" });
    expect(String(recap["text"])).toMatch(/BTC UP call at .* UTC: won \(\+0\.30%\)/);
    expect(tg.sent.filter((m) => m["chat_id"] === SUB && String(m["text"]).includes("call at"))).toEqual([]);

    // Trial over: one note, then no more live alerts.
    await priv.paidTierHousekeeping(41 * D);
    await priv.paidTierHousekeeping(42 * D);
    expect(tg.sent.filter((m) => m["chat_id"] === SUB && String(m["text"]).includes("free 30 days of live alerts have ended"))).toHaveLength(1);
    const before = tg.sent.length;
    await priv.broadcastAlert(alert, "k2", 43 * D);
    expect(tg.sent.length).toBe(before);
  });

  it("/subscribe sends a 30-day Stars link; the payment is checked, recorded, thanked and shown to the owner", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paidpay-"));
    const store = new SubscriberStore(join(dir, "subs.enc.json"), "key");
    const tg = fakeTelegram();
    const w = await watcherWith(dir, store, { starsPrice: 500 });
    tg.say(SUB, "/start");
    tg.say(SUB, "/subscribe");
    await w.checkReplies(0);
    expect(String(tg.sent[0]!["text"])).toContain("free tier");
    const inv = tg.calls.find((c) => c["method"] === "createInvoiceLink")!;
    expect(inv).toMatchObject({ currency: "XTR", prices: [{ amount: 500 }], subscription_period: 2_592_000, payload: "live-alerts-monthly-v1" });
    expect(String(tg.sent.at(-1)!["text"])).toContain("https://t.me/$inv");

    // Pre-checkout: right price → yes; wrong price → no.
    tg.push({ pre_checkout_query: { id: "q1", from: { id: Number(SUB) }, currency: "XTR", total_amount: 500, invoice_payload: "live-alerts-monthly-v1" } });
    tg.push({ pre_checkout_query: { id: "q2", from: { id: Number(SUB) }, currency: "XTR", total_amount: 250, invoice_payload: "live-alerts-monthly-v1" } });
    await w.checkReplies(0);
    const answers = tg.calls.filter((c) => c["method"] === "answerPreCheckoutQuery");
    expect(answers[0]).toMatchObject({ pre_checkout_query_id: "q1", ok: true });
    expect(answers[1]).toMatchObject({ pre_checkout_query_id: "q2", ok: false });

    const exp = Math.floor(Date.now() / 1000) + 30 * 86_400;
    const paidMsg = {
      message: {
        message_id: 50, date: Math.floor(Date.now() / 1000), chat: { id: SUB },
        successful_payment: { currency: "XTR", total_amount: 500, invoice_payload: "live-alerts-monthly-v1", telegram_payment_charge_id: "ch_1", subscription_expiration_date: exp, is_recurring: true, is_first_recurring: true },
      },
    };
    tg.push(paidMsg);
    tg.push(paidMsg); // a repeat is ignored
    await w.checkReplies(0);
    expect(store.entitled(SUB, Date.now())).toBe(true);
    expect(tg.sent.filter((m) => String(m["text"]).startsWith("💫 Thanks"))).toHaveLength(1);
    const ownerNote = tg.sent.find((m) => m["chat_id"] === OWNER)!;
    expect(String(ownerNote["text"])).toContain("/refund ch_1");
    expect(String(ownerNote["text"])).not.toContain(SUB);

    // Now paid: live alerts reach them, and /subscribe says so instead of sending a link.
    await (w as unknown as Priv).broadcastAlert(alert, "k3", Date.now());
    expect(tg.sent.at(-1)).toMatchObject({ chat_id: SUB });
    tg.say(SUB, "/subscribe");
    await w.checkReplies(0);
    expect(String(tg.sent.at(-1)!["text"])).toContain("paid until");

    // /stop cancels the renewal.
    tg.say(SUB, "/stop");
    await w.checkReplies(0);
    expect(tg.calls.find((c) => c["method"] === "editUserStarSubscription")).toMatchObject({ telegram_payment_charge_id: "ch_1", is_canceled: true });
    expect(String(tg.sent.at(-1)!["text"])).toContain("won't renew");
  });

  it("owner /refund gives the Stars back and ends the paid time; /paysupport reaches the owner under a ref, /answer replies", async () => {
    const { supportRef } = await import("./subscribers.js");
    const dir = mkdtempSync(join(tmpdir(), "paidrefund-"));
    const store = new SubscriberStore(join(dir, "subs.enc.json"), "key");
    const now = Date.now();
    store.recordPayment({ chatId: SUB, chargeId: "ch_9", stars: 500, ts: now, until: now + 30 * D });
    const tg = fakeTelegram();
    const w = await watcherWith(dir, store, { starsPrice: 500 });

    tg.say(SUB, "/paysupport charged twice?");
    await w.checkReplies(0);
    const help = tg.sent.find((m) => m["chat_id"] === OWNER)!;
    expect(String(help["text"])).toContain(`ref ${supportRef(SUB)}`);
    expect(String(help["text"])).toContain("charged twice?");

    tg.say(OWNER, `/answer ${supportRef(SUB)} Refunded, sorry!`);
    tg.say(SUB, "/refund ch_9"); // not theirs to use
    tg.say(OWNER, "/refund ch_9");
    await w.checkReplies(0);
    expect(tg.sent.some((m) => m["chat_id"] === SUB && String(m["text"]).includes("Refunded, sorry!"))).toBe(true);
    expect(tg.sent.some((m) => m["chat_id"] === SUB && String(m["text"]).includes("for the bot's owner"))).toBe(true);
    expect(tg.calls.find((c) => c["method"] === "refundStarPayment")).toMatchObject({ user_id: Number(SUB), telegram_payment_charge_id: "ch_9" });
    expect(store.entitled(SUB, Date.now() + 1)).toBe(false);
  });

  it("/subs shows paid, trial and free counts; /terms and /help cover the paid tier and never mention CORE", async () => {
    const { TERMS, WELCOME_FREE, HELP_PAID_EXTRA, TRIAL_START, PAY_SUPPORT, lapseNotice, subscribeOffer, freeRecap } = await import("./subscribers.js");
    for (const t of [TERMS, WELCOME_FREE, HELP_PAID_EXTRA, TRIAL_START, PAY_SUPPORT, lapseNotice(true), subscribeOffer(500), freeRecap(call, true, 0.01)]) expect(t).not.toMatch(/core/i);
    expect(TERMS).toContain("Not financial advice");
    const dir = mkdtempSync(join(tmpdir(), "paidsubs-"));
    const store = new SubscriberStore(join(dir, "subs.enc.json"), "key");
    const now = Date.now();
    store.add("1", now);
    store.add("2", now);
    store.recordPayment({ chatId: "3", chargeId: "c", stars: 500, ts: now, until: now + D });
    const tg = fakeTelegram();
    const w = await watcherWith(dir, store, { starsPrice: 500 });
    tg.say(OWNER, "/subs");
    await w.checkReplies(0);
    expect(String(tg.sent.at(-1)!["text"])).toContain("1 paid · 0 on the free 30 days · 2 free tier");
  });
});
