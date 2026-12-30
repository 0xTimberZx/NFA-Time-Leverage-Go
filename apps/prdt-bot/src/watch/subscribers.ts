// People who get the fade alerts by direct message, besides the owner chat.
//
// Anyone can press Start on the bot to subscribe; /stop unsubscribes; /purge
// deletes everything the bot holds about them. What is held, per person:
// their Telegram chat id, when they joined, which alerts were sent to them
// (alert key + message id, to thread follow-ups and read replies) and their
// own won / lost / missed replies. No names, usernames or phone numbers.
//
// The owner (TELEGRAM_CHAT_ID) is not stored here: they always get every
// alert through the normal channel, and their replies keep their own log.
//
// The file is encrypted (AES-256-GCM, key from SUBSCRIBER_KEY) because the
// bot's data folder is cached and uploaded by GitHub Actions on a public
// repository. Without a key, direct messages are off and nothing is written.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import type { FadeOutcome } from "./fadeReplies.js";

export interface Subscriber {
  chatId: string;
  joinedAt: number;
  /** Last alert or tip sent to them; absent = joinedAt. */
  lastContactAt?: number;
  /** How many quiet-day tips they've had (the next one is TIPS[tipsSent]). */
  tipsSent?: number;
  /** Paid (Stars) live alerts until this time. */
  paidUntil?: number;
  /** Free live alerts until this time (people subscribed before the paid tier started). */
  trialUntil?: number;
  /** Set once they've been told their paid time or trial ended (cleared when they pay again). */
  lapseNoticeAt?: number;
}

/** One Stars payment, kept so the owner can refund it. */
export interface Payment {
  chatId: string;
  chargeId: string;
  stars: number;
  ts: number;
  until: number;
}

/** One alert sent to one subscriber. */
export interface Delivery {
  /** callKey of the alert (symbol + bar close). */
  key: string;
  chatId: string;
  messageId: number;
  ts: number;
}

export type SubscriberOutcome = FadeOutcome & { chatId: string };

interface Book {
  v: 1;
  subs: Subscriber[];
  deliveries: Delivery[];
  outcomes: SubscriberOutcome[];
  payments?: Payment[];
  /** When the paid tier was first switched on (existing subscribers got their trial then). */
  paidTierSince?: number;
}

const EMPTY = (): Book => ({ v: 1, subs: [], deliveries: [], outcomes: [] });

/** Deliveries older than this are dropped: past every review, warning and reply window. */
export const DELIVERY_KEEP_MS = 14 * 86_400_000;

function keyFrom(secret: string): Buffer {
  return createHash("sha256").update(secret, "utf8").digest();
}

export function encrypt(plain: string, secret: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyFrom(secret), iv);
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return JSON.stringify({ v: 1, iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: body.toString("base64") });
}

export function decrypt(sealed: string, secret: string): string {
  const s = JSON.parse(sealed) as { iv: string; tag: string; data: string };
  const d = createDecipheriv("aes-256-gcm", keyFrom(secret), Buffer.from(s.iv, "base64"));
  d.setAuthTag(Buffer.from(s.tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(s.data, "base64")), d.final()]).toString("utf8");
}

export class SubscriberStore {
  private book: Book;

  /**
   * Opens the file. A missing file is an empty list. A file that can't be
   * decrypted (wrong key) throws, so a bad key never silently wipes people.
   */
  constructor(private readonly path: string, private readonly secret: string) {
    let raw: string | null = null;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      raw = null;
    }
    if (raw === null || raw.trim() === "") {
      this.book = EMPTY();
      return;
    }
    let plain: string;
    try {
      plain = decrypt(raw, secret);
    } catch {
      throw new Error(`subscriber file ${path} could not be decrypted — is SUBSCRIBER_KEY the same as when it was written?`);
    }
    const b = JSON.parse(plain) as Partial<Book>;
    this.book = {
      v: 1, subs: b.subs ?? [], deliveries: b.deliveries ?? [], outcomes: b.outcomes ?? [],
      ...(b.payments === undefined ? {} : { payments: b.payments }),
      ...(b.paidTierSince === undefined ? {} : { paidTierSince: b.paidTierSince }),
    };
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, encrypt(JSON.stringify(this.book), this.secret));
    renameSync(tmp, this.path);
  }

  list(): Subscriber[] {
    return [...this.book.subs];
  }

  has(chatId: string): boolean {
    return this.book.subs.some((s) => s.chatId === chatId);
  }

  /** Subscribe. Returns false if already subscribed. */
  add(chatId: string, now: number): boolean {
    if (this.has(chatId)) return false;
    this.book.subs.push({ chatId, joinedAt: now });
    this.save();
    return true;
  }

  /** Unsubscribe but keep their replies and deliveries (they may come back). */
  remove(chatId: string): boolean {
    const before = this.book.subs.length;
    this.book.subs = this.book.subs.filter((s) => s.chatId !== chatId);
    if (this.book.subs.length === before) return false;
    this.save();
    return true;
  }

  /** Whether they get live alerts while the paid tier is on: paid up, or still in their trial. */
  entitled(chatId: string, now: number): boolean {
    const s = this.book.subs.find((x) => x.chatId === chatId);
    return s !== undefined && Math.max(s.paidUntil ?? 0, s.trialUntil ?? 0) > now;
  }

  /** Live alerts until (ms), or null if none. */
  entitledUntil(chatId: string): { until: number; paid: boolean } | null {
    const s = this.book.subs.find((x) => x.chatId === chatId);
    if (s === undefined) return null;
    const paid = s.paidUntil ?? 0;
    const trial = s.trialUntil ?? 0;
    if (paid === 0 && trial === 0) return null;
    return paid >= trial ? { until: paid, paid: true } : { until: trial, paid: false };
  }

  /**
   * First time the paid tier is on: everyone already subscribed gets `trialMs`
   * of free live alerts. Returns who got one (empty on later calls).
   */
  startPaidTier(now: number, trialMs: number): string[] {
    if (this.book.paidTierSince !== undefined) return [];
    this.book.paidTierSince = now;
    const got: string[] = [];
    for (const s of this.book.subs) {
      s.trialUntil = now + trialMs;
      got.push(s.chatId);
    }
    this.save();
    return got;
  }

  /** A Stars payment went through: live alerts until `until`. Subscribes them if needed. Idempotent per charge. */
  recordPayment(p: Payment): boolean {
    const payments = this.book.payments ?? [];
    if (payments.some((x) => x.chargeId === p.chargeId)) return false;
    let sub = this.book.subs.find((x) => x.chatId === p.chatId);
    if (sub === undefined) {
      sub = { chatId: p.chatId, joinedAt: p.ts };
      this.book.subs.push(sub);
    }
    sub.paidUntil = Math.max(sub.paidUntil ?? 0, p.until);
    delete sub.lapseNoticeAt;
    this.book.payments = [...payments, p];
    this.save();
    return true;
  }

  /** Their latest payment, to stop a renewal. */
  lastPayment(chatId: string): Payment | undefined {
    return (this.book.payments ?? []).filter((x) => x.chatId === chatId).sort((a, b) => b.ts - a.ts)[0];
  }

  payment(chargeId: string): Payment | undefined {
    return (this.book.payments ?? []).find((x) => x.chargeId === chargeId);
  }

  /** After a refund: that period's live alerts end now. */
  refunded(chargeId: string, now: number): void {
    const p = this.payment(chargeId);
    if (p === undefined) return;
    const sub = this.book.subs.find((x) => x.chatId === p.chatId);
    if (sub !== undefined && (sub.paidUntil ?? 0) > now) sub.paidUntil = now;
    this.book.payments = (this.book.payments ?? []).filter((x) => x.chargeId !== chargeId);
    this.save();
  }

  /** Subscribers whose paid time or trial has run out and who haven't been told yet. */
  dueForLapseNotice(now: number): { chatId: string; wasPaid: boolean }[] {
    const out: { chatId: string; wasPaid: boolean }[] = [];
    for (const s of this.book.subs) {
      const until = Math.max(s.paidUntil ?? 0, s.trialUntil ?? 0);
      if (until === 0 || until > now || s.lapseNoticeAt !== undefined) continue;
      out.push({ chatId: s.chatId, wasPaid: (s.paidUntil ?? 0) >= (s.trialUntil ?? 0) });
    }
    return out;
  }

  markLapseNotice(chatId: string, now: number): void {
    const sub = this.book.subs.find((x) => x.chatId === chatId);
    if (sub === undefined) return;
    sub.lapseNoticeAt = now;
    this.save();
  }

  /** Counts for the owner's /subs (never who). */
  tiers(now: number, ownerChatId: string | undefined): { total: number; paid: number; trial: number; free: number } {
    const subs = this.book.subs.filter((s) => s.chatId !== ownerChatId);
    const paid = subs.filter((s) => (s.paidUntil ?? 0) > now).length;
    const trial = subs.filter((s) => (s.paidUntil ?? 0) <= now && (s.trialUntil ?? 0) > now).length;
    return { total: subs.length, paid, trial, free: subs.length - paid - trial };
  }

  /** Delete everything about this chat. Returns what was removed. */
  purge(chatId: string): { subscribed: boolean; deliveries: number; outcomes: number } {
    const subscribed = this.has(chatId);
    const d = this.book.deliveries.length;
    const o = this.book.outcomes.length;
    this.book.subs = this.book.subs.filter((s) => s.chatId !== chatId);
    this.book.deliveries = this.book.deliveries.filter((x) => x.chatId !== chatId);
    this.book.outcomes = this.book.outcomes.filter((x) => x.chatId !== chatId);
    if (this.book.payments !== undefined) this.book.payments = this.book.payments.filter((x) => x.chatId !== chatId);
    const removed = { subscribed, deliveries: d - this.book.deliveries.length, outcomes: o - this.book.outcomes.length };
    this.save();
    return removed;
  }

  recordDelivery(x: Delivery, now: number): void {
    this.book.deliveries = this.book.deliveries.filter((d) => now - d.ts <= DELIVERY_KEEP_MS);
    this.book.deliveries.push(x);
    const sub = this.book.subs.find((s) => s.chatId === x.chatId);
    if (sub !== undefined) sub.lastContactAt = Math.max(sub.lastContactAt ?? 0, x.ts);
    this.save();
  }

  /**
   * Subscribers who've had no alert (or tip) for `quietMs` and have tips left:
   * each gets at most one tip per quiet stretch.
   */
  dueForTip(now: number, quietMs: number = QUIET_TIP_MS): { chatId: string; tip: string }[] {
    const out: { chatId: string; tip: string }[] = [];
    for (const s of this.book.subs) {
      const n = s.tipsSent ?? 0;
      if (n >= TIPS.length) continue;
      if (now - (s.lastContactAt ?? s.joinedAt) < quietMs) continue;
      out.push({ chatId: s.chatId, tip: TIPS[n]! });
    }
    return out;
  }

  markTipSent(chatId: string, now: number): void {
    const sub = this.book.subs.find((s) => s.chatId === chatId);
    if (sub === undefined) return;
    sub.tipsSent = (sub.tipsSent ?? 0) + 1;
    sub.lastContactAt = now;
    this.save();
  }

  /** Where an alert went, per subscriber still subscribed. */
  deliveriesOf(key: string): Delivery[] {
    return this.book.deliveries.filter((d) => d.key === key && this.has(d.chatId));
  }

  /** message id → alert key, for one chat. */
  messagesOf(chatId: string): Map<number, string> {
    return new Map(this.book.deliveries.filter((d) => d.chatId === chatId).map((d) => [d.messageId, d.key]));
  }

  outcomesOf(chatId: string): FadeOutcome[] {
    return this.book.outcomes.filter((o) => o.chatId === chatId).map(({ chatId: _c, ...o }) => o);
  }

  addOutcome(chatId: string, o: FadeOutcome): void {
    this.book.outcomes.push({ ...o, chatId });
    this.save();
  }
}

/** A tip goes out after this long with no alert. */
export const QUIET_TIP_MS = 24 * 3_600_000;

/**
 * One per quiet day, in order, never repeated. Each starts with what it's
 * about so it reads well on its own days after the last.
 */
export const TIPS: readonly string[] = [
  "💡 Quiet day — that's normal. An alert needs one particular kind of sharp 30-minute move in BTC or ETH, and some days it never happens. No alert is better than a weak one.",
  "💡 Keep your own record: reply won, lost or missed to any alert (✅ / ❌ work too). Reply undo to clear it. After each call settles I'll show your running tally.",
  "💡 Timing matters: the edge is in entering within a couple of minutes of the alert. If you see it 5+ minutes late, skipping it is usually the better bet.",
  "💡 Every alert gets a follow-up under it once the round settles, showing how it played out. If a bet starts going badly against you mid-round, you'll get a short warning too.",
  "💡 Alerts sent 09:00–10:30 New York time carry a caution: around the US open, moves tend to keep going, and these calls have won less often.",
  "💡 Size it small. Even the best setups here lose about 4 times in 10, and losing streaks of 4–5 happen. Only bet what you're fine losing.",
  "💡 You're in control: /stop pauses alerts and keeps your record, /purge deletes everything I hold about you, /record shows the bot's record and yours, /help shows every command. That's the last tip; from here I'll only message you with alerts.",
];

/** A command sent to the bot, or null if the text isn't one. */
export type BotCommand =
  | "start" | "stop" | "purge" | "purge-confirm" | "help" | "streak" | "record"
  | "subscribe" | "terms" | "paysupport"
  // Owner chat only.
  | "subs" | "broadcast" | "refund" | "answer";

export function parseCommand(text: string): BotCommand | null {
  const t = text.trim().toLowerCase();
  // "/start payload" from a deep link, and "/cmd@BotName" in some clients.
  const m = /^\/([a-z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(t);
  if (m === null) return null;
  const [, cmd, arg] = m;
  if (cmd === "start") return "start";
  if (cmd === "stop" || cmd === "unsubscribe") return "stop";
  if (cmd === "purge" || cmd === "delete" || cmd === "forget") return arg?.trim() === "confirm" ? "purge-confirm" : "purge";
  if (cmd === "purge_confirm") return "purge-confirm";
  if (cmd === "help") return "help";
  if (cmd === "streak" || cmd === "streaks") return "streak";
  if (cmd === "record" || cmd === "status" || cmd === "stats") return "record";
  if (cmd === "subscribe" || cmd === "pay" || cmd === "upgrade" || cmd === "premium") return "subscribe";
  if (cmd === "terms") return "terms";
  if (cmd === "paysupport" || cmd === "support") return "paysupport";
  if (cmd === "refund") return "refund";
  if (cmd === "answer") return "answer";
  if (cmd === "subs" || cmd === "subscribers") return "subs";
  if (cmd === "broadcast") return "broadcast";
  return null;
}

/** The text after /broadcast, as typed (case and line breaks kept); "" if none. */
export function broadcastText(text: string): string {
  return commandArg(text, "broadcast");
}

/** The text after /<cmd>, as typed; "" if none. */
export function commandArg(text: string, cmd: string): string {
  const m = new RegExp(`^\\s*\\/${cmd}(?:@\\w+)?(?:\\s+([\\s\\S]*))?$`, "i").exec(text);
  return (m?.[1] ?? "").trim();
}

/** PRDT's payout on a win (stake × 1.85), so a call has to win 1 / 1.85 ≈ 54.1% to break even. */
export const PRDT_PAYOUT = 1.85;
export const BREAKEVEN = 1 / PRDT_PAYOUT;

const ago = (ms: number): string => {
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
};

/**
 * The bot's live record for /record: settled calls (oldest first, true = won),
 * against breakeven, plus the current streak and when the last alert went out.
 */
export function formatBotRecord(results: readonly boolean[], lastAlertTs: number | null, now: number): string {
  const lines = ["📊 The bot's live record"];
  const be = `${(BREAKEVEN * 100).toFixed(1)}%`;
  if (results.length === 0) {
    lines.push(`No settled calls yet. A call needs to win ${be} of the time to break even at PRDT's ${PRDT_PAYOUT}x payout.`);
  } else {
    const won = results.filter((r) => r).length;
    const rate = won / results.length;
    const vs = rate >= BREAKEVEN ? "above" : "below";
    lines.push(`${won} won of ${results.length} settled calls: ${(rate * 100).toFixed(1)}%, ${vs} the ${be} breakeven at PRDT's ${PRDT_PAYOUT}x payout.`);
    let run = 1;
    const last = results[results.length - 1]!;
    for (let i = results.length - 2; i >= 0 && results[i] === last; i--) run++;
    lines.push(`Current run: ${run} ${last ? "win" : "loss"}${run === 1 ? "" : last ? "s" : "es"} in a row.`);
  }
  if (lastAlertTs !== null) lines.push(`Last alert: ${ago(now - lastAlertTs)}.`);
  return lines.join("\n");
}

export const WELCOME =
  "👋 You're subscribed to the Binary Peeper fade alerts.\n\n" +
  "Each alert is a bet idea for a 30-minute BTC or ETH up/down round on PRDT. You place the bet yourself: the bot never trades for you, and nothing here is financial advice. " +
  "Even the best setups lose about 4 times in 10, so size small.\n\n" +
  "Reply won, lost or missed under an alert to keep your own record.\n\n" +
  "/record — the bot's live record and yours\n" +
  "/help — all commands and what I keep about you";

export const HELP =
  "📋 Commands\n\n" +
  "/record — the bot's live win rate against breakeven, and your own won / lost / missed tally\n" +
  "/streak — the bot's current, best and average winning streaks\n" +
  "/stop — stop the alerts (your record is kept)\n" +
  "/start — start them again\n" +
  "/purge — delete everything I hold about you\n\n" +
  "Under an alert, reply won, lost or missed (✅ / ❌ work too), or undo to clear your answer. Every alert gets a follow-up when the round settles.\n\n" +
  "What I keep about you: your chat id, when you joined, which alerts I sent you and your won / lost / missed replies. No name, username or phone number.";

export const PURGE_ASK =
  "This deletes everything I hold about you: your subscription, the list of alerts I sent you, your won / lost / missed replies and any payment records (a Stars subscription stops renewing, and paid time left is lost). It can't be undone.\n\n" +
  "Send /purge confirm within 10 minutes to go ahead.";

export function purgeDone(r: { subscribed: boolean; deliveries: number; outcomes: number }): string {
  return (
    "🗑 Done. Deleted your subscription" +
    `${r.subscribed ? "" : " (you weren't subscribed)"}, ${r.deliveries} sent-alert record(s) and ${r.outcomes} repl${r.outcomes === 1 ? "y" : "ies"}. ` +
    "You won't get alerts any more. Backup copies of the bot's (encrypted) data expire within 5 days. Send /start any time to come back."
  );
}

// ---- Paid tier (Telegram Stars). Off unless STARS_PRICE_MONTHLY is set. ----

/** Free live alerts for people already subscribed when the paid tier starts. */
export const PAID_TIER_TRIAL_MS = 30 * 86_400_000;

/** The invoice payload: identifies the plan, never the person (Telegram tells us who paid). */
export const STARS_PAYLOAD = "live-alerts-monthly-v1";

const day = (t: number): string => new Date(t).toISOString().slice(0, 10);

export const WELCOME_FREE =
  "👋 You're subscribed to the Binary Peeper fade alerts — on the free tier.\n\n" +
  "Free: a short result after each round settles, plus /record and /streak, so you can see how the calls do.\n" +
  "Live alerts (bet ideas for 30-minute BTC or ETH up/down rounds on PRDT, sent as they happen): /subscribe.\n\n" +
  "You place any bet yourself: the bot never trades for you. Nothing here is financial advice. Even the best setups lose about 4 times in 10.\n\n" +
  "/help — all commands and what I keep about you";

export const HELP_PAID_EXTRA =
  "\n\n💫 Live alerts\n" +
  "/subscribe — live alerts for a monthly Stars subscription (cancel any time in Telegram's settings)\n" +
  "/terms — the terms of the paid tier\n" +
  "/paysupport — help with a payment";

export function subscribeOffer(stars: number): string {
  return (
    `💫 Live alerts: ${stars} Stars a month, renewed by Telegram every 30 days until you cancel (Telegram → Settings → My Stars → Subscriptions).\n\n` +
    "You get every alert as it happens, plus any follow-up the bot sends under it. " +
    "Before paying, read /terms: nothing here is financial advice, and past results don't promise future ones."
  );
}

export function alreadyLive(e: { until: number; paid: boolean }): string {
  return e.paid
    ? `You already get live alerts — paid until ${day(e.until)}. Telegram renews it unless you cancel in Settings → My Stars.`
    : `You get live alerts free until ${day(e.until)}. To keep them after that, use the link below.`;
}

export const TERMS =
  "📄 Terms — Binary Peeper live alerts\n\n" +
  "1. What you buy: messages. Live bet ideas for 30-minute BTC/ETH up/down rounds, and any follow-up the bot sends about them, for 30 days per payment. Nothing else.\n" +
  "2. Not financial advice. The alerts are the output of an automated rule, not advice for your situation. You decide whether to bet, and how much.\n" +
  "3. The bot never trades for you and never asks for wallet keys, seed phrases or exchange logins. Anyone who does is not this bot.\n" +
  "4. Past results don't promise future ones. The live record (/record) is shown with every loss. Even the best setups lose about 4 times in 10, and losing streaks happen. Only bet what you can afford to lose.\n" +
  "5. Prediction markets and binary bets are restricted or illegal in some places. Check that they are allowed where you live.\n" +
  "6. Alerts can be late or missed (outages, Telegram or exchange problems). If live alerts stop for a long stretch through our fault, ask /paysupport for a refund of that period.\n" +
  "7. Cancel any time in Telegram → Settings → My Stars; you keep live alerts until the period you paid for ends. /stop also cancels the renewal.\n" +
  "8. Payments are in Telegram Stars and go through Telegram. We keep your chat id, your payment's Telegram id, amount and dates — no name, card or phone number.";

export const PAY_SUPPORT =
  "🛟 Payment help\n\n" +
  "Send /paysupport followed by what went wrong, in one message — for example \"/paysupport charged but no live alerts\" or a refund request. " +
  "It goes to the bot's owner, who answers here.\n\n" +
  "Telegram's own Stars help: https://telegram.org/faq_stars";

/** A short, stable reference for a chat, so the owner can answer without seeing its id. */
export function supportRef(chatId: string): string {
  return createHash("sha256").update(`support:${chatId}`, "utf8").digest("hex").slice(0, 6);
}

export const SUPPORT_SENT = "🛟 Sent to the bot's owner. You'll get the answer here.";

export function paidThanks(until: number): string {
  return `💫 Thanks — you're on live alerts until ${day(until)}. Telegram renews it every 30 days unless you cancel in Settings → My Stars. /terms has the details.`;
}

export const TRIAL_START =
  "📣 News from Binary Peeper: live alerts are becoming a paid tier (Telegram Stars). " +
  "Because you were here first, you keep live alerts free for the next 30 days. After that you'll get the free tier (a result after each round, plus /record) unless you /subscribe.";

export function lapseNotice(wasPaid: boolean): string {
  return (
    (wasPaid ? "Your live-alert subscription has ended" : "Your free 30 days of live alerts have ended") +
    ", so you're on the free tier now: a short result after each round settles, plus /record. /subscribe brings live alerts back."
  );
}

/** One line after a round settles, for free-tier subscribers. */
export function freeRecap(c: { symbol: string; bet: string; ts: number }, won: boolean, movePct: number): string {
  const coin = c.symbol.replace(/USDT$/, "");
  const t = new Date(c.ts).toISOString().slice(11, 16);
  const move = `${movePct >= 0 ? "+" : ""}${(movePct * 100).toFixed(2)}%`;
  return `${won ? "✅" : "❌"} ${coin} ${c.bet} call at ${t} UTC: ${won ? "won" : "lost"} (${move}). Live alerts: /subscribe · /record`;
}
