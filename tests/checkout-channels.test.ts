import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Product } from "@prisma/client";
import { type Context } from "grammy";
import { type ButtonInteraction } from "discord.js";
const m = vi.hoisted(() => ({
  ready: vi.fn(), redeem: vi.fn(), summary: vi.fn(), createOrder: vi.fn(), invoice: vi.fn(), paid: vi.fn(), enqueue: vi.fn(),
  expiry: vi.fn(), paymentUrl: vi.fn(), getProducts: vi.fn(), popular: vi.fn(), upsert: vi.fn(), findFirst: vi.fn(),
  get: vi.fn(), set: vi.fn(), del: vi.fn(), setex: vi.fn(), fetch: vi.fn(),
}));
vi.mock("../src/db/client.js", () => ({ db: { user: { upsert: m.upsert }, product: { findFirst: m.findFirst } } }));
vi.mock("../src/db/redis.js", () => ({ redis: { get: m.get, set: m.set, del: m.del, setex: m.setex } }));
vi.mock("../src/config.js", () => ({ config: { FONNTE_API_KEY: "fake", WHATSAPP_ADMIN_NUMBER: "admin" } }));
vi.mock("../src/services/checkout.service.js", () => ({ checkProductReadiness: m.ready }));
vi.mock("../src/services/point.service.js", () => ({ getPointSummary: m.summary, redeemPoints: m.redeem }));
vi.mock("../src/services/order.service.js", () => ({ createOrder: m.createOrder, setPaymentUrl: m.paymentUrl, markAsPaid: m.paid, cancelOrder: vi.fn() }));
vi.mock("../src/services/payment.service.js", () => ({ createInvoice: m.invoice }));
vi.mock("../src/jobs/queue.js", () => ({ scheduleOrderExpiry: m.expiry, enqueueOrderProcessing: m.enqueue }));
vi.mock("../src/services/product.service.js", () => ({ getProductsByBrand: m.getProducts, getPopularBrands: m.popular, searchProducts: vi.fn() }));
vi.mock("../src/services/event.service.js", () => ({ getActiveEvent: vi.fn(async () => null), applyEventPricing: vi.fn(), eventAppliesToItem: vi.fn() }));
vi.mock("../src/services/supplier.service.js", () => ({ checkGameId: vi.fn(async () => null) }));
vi.mock("../src/services/notification.service.js", () => ({}));
vi.mock("../src/services/review.service.js", () => ({ saveReview: vi.fn(), postReviewToDiscord: vi.fn() }));
vi.mock("../src/services/feedback.service.js", () => ({}));
vi.mock("../src/services/history.service.js", () => ({}));
vi.mock("../src/utils/logger.js", () => ({ logger: { error: vi.fn() } }));
import { topUpScene, type TopUpConversation } from "../src/bots/telegram/scenes/topup.scene.js";
import { handleTopupButton } from "../src/bots/discord/commands/topup.js";
import { handleWhatsAppMessage } from "../src/bots/whatsapp/handler.js";

const store = new Map<string, string>();
let product: Product;
let confirmations: string[];
const phone = "628123456789";
function setupPrice(price = 10500) {
  product = {
    id: "product", itemCode: "FF100", itemName: "Free Fire 100 Diamonds", brand: "Free Fire", category: "Games",
    price, basePrice: 10000, isActive: true, isPopular: true, isDisrupted: false, disruptedAt: null, displayOrder: 1,
    createdAt: new Date(0), updatedAt: new Date(0), lastSyncedAt: new Date(0),
  };
  m.getProducts.mockResolvedValue([product]);
  m.ready.mockResolvedValue({ ok: true, product, salePrice: price, eventPricing: null });
  store.set("discord:quote:confirmation", String(price));
  store.set(`wa:state:${phone}`, JSON.stringify({
    step: "select_payment", selectedItemCode: "FF100", selectedBrand: "Free Fire", products: [product],
    effectivePrice: price, gameUserId: "123456", userId: "buyer", pointDiscount: 1000, pointsToRedeem: 200,
  }));
}
beforeEach(() => {
  vi.resetAllMocks();
  store.clear();
  confirmations = ["yes"];
  m.get.mockImplementation(async (key: string) => store.get(key) ?? null);
  m.set.mockImplementation(async (key: string, value: string) => { store.set(key, value); return "OK"; });
  m.del.mockImplementation(async (key: string) => { store.delete(key); return 1; });
  m.upsert.mockResolvedValue({ id: "buyer" });
  m.findFirst.mockResolvedValue(null);
  m.popular.mockResolvedValue(["Free Fire"]);
  m.summary.mockResolvedValue({ activePoints: 200, canRedeem: true, maxRedeemablePoints: 200, maxDiscount: 1000 });
  m.redeem.mockResolvedValue(1000);
  m.paid.mockResolvedValue({});
  m.createOrder.mockResolvedValue({ id: "order", paymentRef: "YM-TEST" });
  m.invoice.mockResolvedValue({ paymentUrl: "https://example.com/qris" });
  vi.stubGlobal("fetch", m.fetch.mockResolvedValue({ ok: true }));
  setupPrice();
});
afterEach(() => vi.unstubAllGlobals());

async function run(channel: string) {
  if (channel === "telegram") {
    const ctx = { from: { id: 123, first_name: "Buyer", username: "buyer" }, reply: vi.fn(async () => ({ message_id: 1 })) };
    const conversation = {
      external: async (callback: () => unknown) => callback(),
      waitFor: async () => ({ message: { text: "123456" } }),
      waitForCallbackQuery: async (pattern: RegExp) => {
        const kind = pattern.source;
        const data = kind.includes("game:") ? "game:Free Fire" : kind.includes("item:") ? "item:FF100" :
          kind.includes("confirm:") ? `confirm:${confirmations.shift() ?? "yes"}` : "points:use";
        return { callbackQuery: { data }, answerCallbackQuery: async () => undefined };
      },
    };
    await topUpScene(conversation as unknown as TopUpConversation, ctx as unknown as Context);
    return ctx.reply;
  }
  if (channel === "discord") {
    const edit = vi.fn();
    const interaction = {
      customId: "pay|QRIS|buyer|FF100|123456||200", user: { id: "discord-buyer", username: "buyer" },
      message: { id: "confirmation", embeds: [] }, token: "token", guildId: "guild",
      deferUpdate: vi.fn(), editReply: edit,
    };
    await handleTopupButton(interaction as unknown as ButtonInteraction);
    return edit;
  }
  await handleWhatsAppMessage(phone, "1");
  return m.fetch;
}

describe.each(["telegram", "discord", "whatsapp"])("%s checkout gate", (channel) => {
  it.each(["UNAVAILABLE", "INSUFFICIENT_BALANCE", "CHECK_FAILED"])("creates no invoice/order and deducts no points on %s", async (reason) => {
    m.ready.mockResolvedValue({ ok: false, reason, message: "Unavailable" });
    await run(channel);
    expect(m.ready).toHaveBeenCalledWith("FF100", expect.objectContaining({ platformUserId: expect.any(String) }));
    expect(m.redeem).not.toHaveBeenCalled();
    expect(m.createOrder).not.toHaveBeenCalled();
    expect(m.invoice).not.toHaveBeenCalled();
  });

  it("requires confirmation of a changed price before deducting points or creating QRIS", async () => {
    confirmations = ["yes", "no"];
    m.ready.mockResolvedValue({ ok: true, product: { ...product, price: 12600 }, salePrice: 12600, eventPricing: null });
    await run(channel);
    expect(m.redeem).not.toHaveBeenCalled();
    expect(m.invoice).not.toHaveBeenCalled();
    expect(m.createOrder).not.toHaveBeenCalled();
    if (channel === "whatsapp") expect(JSON.parse(store.get(`wa:state:${phone}`)!)).toMatchObject({ step: "confirm", effectivePrice: 12600, pointsToRedeem: 0 });
    if (channel === "discord") expect(store.get("discord:quote:confirmation")).toBe("12600");
  });

  it("checks supplier readiness before point redemption and QRIS creation", async () => {
    await run(channel);
    expect(m.invoice).toHaveBeenCalledWith(expect.objectContaining({ amount: 9500 }));
    expect(m.ready.mock.invocationCallOrder[0]).toBeLessThan(m.redeem.mock.invocationCallOrder[0]!);
    expect(m.redeem.mock.invocationCallOrder[0]).toBeLessThan(m.invoice.mock.invocationCallOrder[0]!);
  });

  it("processes full point payments after validation without requesting a zero-value invoice", async () => {
    setupPrice(1000);
    await run(channel);
    expect(m.ready).toHaveBeenCalledOnce();
    expect(m.createOrder).toHaveBeenCalledWith(expect.objectContaining({ amount: 0 }));
    expect(m.invoice).not.toHaveBeenCalled();
    expect(m.paid).toHaveBeenCalledWith("order", "POINTS");
    expect(m.enqueue).toHaveBeenCalledWith("order");
    expect(m.paid.mock.invocationCallOrder[0]).toBeLessThan(m.enqueue.mock.invocationCallOrder[0]!);
  });

  it("uses the newly accepted price and rechecks supplier readiness", async () => {
    confirmations = ["yes", "yes"];
    m.ready.mockResolvedValue({ ok: true, product: { ...product, price: 12600 }, salePrice: 12600, eventPricing: null });
    await run(channel);
    if (channel === "discord") await run(channel);
    if (channel === "whatsapp") {
      await handleWhatsAppMessage(phone, "1"); // Confirm new price, offer points.
      await handleWhatsAppMessage(phone, "1"); // Select points, not yet redeemed.
      expect(m.redeem).not.toHaveBeenCalled();
      await handleWhatsAppMessage(phone, "1"); // Final payment confirmation.
    }
    expect(m.ready).toHaveBeenCalledTimes(2);
    expect(m.redeem).toHaveBeenCalledTimes(1);
    expect(m.invoice).toHaveBeenCalledWith(expect.objectContaining({ amount: 11600 }));
  });
});

it("WhatsApp point selection alone does not deduct points", async () => {
  const state = JSON.parse(store.get(`wa:state:${phone}`)!);
  store.set(`wa:state:${phone}`, JSON.stringify({ ...state, step: "offer_points", pointsToRedeem: 0, pointDiscount: 0 }));
  await handleWhatsAppMessage(phone, "1");
  expect(m.redeem).not.toHaveBeenCalled();
  expect(JSON.parse(store.get(`wa:state:${phone}`)!)).toMatchObject({ step: "select_payment", pointsToRedeem: 200, pointDiscount: 1000 });
});
