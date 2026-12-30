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
    this.book = { v: 1, subs: b.subs ?? [], deliveries: b.deliveries ?? [], outcomes: b.outcomes ?? [] };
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

  /** Delete everything about this chat. Returns what was removed. */
  purge(chatId: string): { subscribed: boolean; deliveries: number; outcomes: number } {
    const subscribed = this.has(chatId);
    const d = this.book.deliveries.length;
    const o = this.book.outcomes.length;
    this.book.subs = this.book.subs.filter((s) => s.chatId !== chatId);
    this.book.deliveries = this.book.deliveries.filter((x) => x.chatId !== chatId);
    this.book.outcomes = this.book.outcomes.filter((x) => x.chatId !== chatId);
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
  // Owner chat only.
  | "subs" | "broadcast";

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
  if (cmd === "subs" || cmd === "subscribers") return "subs";
  if (cmd === "broadcast") return "broadcast";
  return null;
}

/** The text after /broadcast, as typed (case and line breaks kept); "" if none. */
export function broadcastText(text: string): string {
  const m = /^\s*\/broadcast(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text);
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
  "This deletes everything I hold about you: your subscription, the list of alerts I sent you and your won / lost / missed replies. It can't be undone.\n\n" +
  "Send /purge confirm within 10 minutes to go ahead.";

export function purgeDone(r: { subscribed: boolean; deliveries: number; outcomes: number }): string {
  return (
    "🗑 Done. Deleted your subscription" +
    `${r.subscribed ? "" : " (you weren't subscribed)"}, ${r.deliveries} sent-alert record(s) and ${r.outcomes} repl${r.outcomes === 1 ? "y" : "ies"}. ` +
    "You won't get alerts any more. Backup copies of the bot's (encrypted) data expire within 5 days. Send /start any time to come back."
  );
}
