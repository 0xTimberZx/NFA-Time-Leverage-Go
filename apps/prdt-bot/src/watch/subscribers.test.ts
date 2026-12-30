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
    sent.push(body);
    return new Response(JSON.stringify({ ok: true, result: { message_id: nextId++ } }), { status: 200 });
  });
  const say = (chatId: string, text: string, replyTo?: number) =>
    queue.push({
      update_id: updateId++,
      message: { message_id: 100 + updateId, date: 1_700, text, chat: { id: chatId }, ...(replyTo === undefined ? {} : { reply_to_message: { message_id: replyTo } }) },
    });
  return { sent, say };
}

async function watcherWith(dir: string, store: SubscriberStore | null) {
  const { FadeWatcher } = await import("./fadeWatch.js");
  const { TelegramInbox } = await import("./fadeReplies.js");
  const { AlertDispatcher } = await import("../alerts.js");
  writeFileSync(join(dir, "j.jsonl"), JSON.stringify(call) + "\n");
  return new FadeWatcher(cfg(dir), new AlertDispatcher([]), undefined, new TelegramInbox("TOKEN", OWNER, { attempts: 1, baseDelayMs: 0, sleep: async () => {} }), null, store);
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
