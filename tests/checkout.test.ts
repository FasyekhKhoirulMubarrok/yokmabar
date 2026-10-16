import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ find: vi.fn(), update: vi.fn(), balance: vi.fn(), event: vi.fn(), pricing: vi.fn(), invalidate: vi.fn(), fetch: vi.fn() }));
vi.mock("../src/db/client.js", () => ({ db: { product: { findUnique: m.find, update: m.update } } }));
vi.mock("../src/config.js", () => ({ config: { DIGIFLAZZ_USERNAME: "test", DIGIFLAZZ_API_KEY: "test-key", PRICE_MARKUP_RATE: 0.05 } }));
vi.mock("../src/services/balance.service.js", () => ({ getBalance: m.balance }));
vi.mock("../src/services/event.service.js", () => ({ getActiveEvent: m.event, applyEventPricing: m.pricing }));
vi.mock("../src/services/product.service.js", () => ({ invalidateProductCache: m.invalidate }));
vi.mock("../src/services/notification.service.js", () => ({ notifyAdminInsufficientBalance: vi.fn(async () => undefined) }));
import { checkProductReadiness } from "../src/services/checkout.service.js";
const local = { itemCode: "FF100", brand: "Free Fire", itemName: "Old name", price: 9000, basePrice: 8000, disruptedAt: null };
function live(changes: Record<string, unknown> = {}) {
  return { buyer_sku_code: "FF100", product_name: "Free Fire 100 Diamonds", brand: "Free Fire", category: "Games", price: 10000,
    buyer_product_status: true, seller_product_status: true, unlimited_stock: false, stock: 10, ...changes };
}
function respond(data: unknown) { m.fetch.mockResolvedValue({ ok: true, json: async () => ({ data }) }); }
beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.stubGlobal("fetch", m.fetch);
  m.find.mockResolvedValue(local);
  m.update.mockImplementation(async ({ data }) => ({ ...local, ...data }));
  m.balance.mockResolvedValue({ balance: 10000 });
  m.event.mockResolvedValue(null);
  respond([live()]);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
describe("live checkout readiness", () => {
  it("checks the exact SKU directly and computes pricing from fresh supplier cost", async () => {
    const result = await checkProductReadiness("FF100");
    expect(result).toMatchObject({ ok: true, salePrice: 10500, product: { basePrice: 10000, price: 10500 } });
    const request = m.fetch.mock.calls[0]![1];
    expect(JSON.parse(request.body)).toMatchObject({ cmd: "prepaid", code: "FF100" });
    expect(m.balance).toHaveBeenCalledWith(true);
    expect(m.invalidate).toHaveBeenCalledOnce();
  });
  it("requires deposit for supplier cost rather than marked-up or discounted sale price", async () => {
    m.balance.mockResolvedValue({ balance: 9999 });
    expect(await checkProductReadiness("FF100")).toMatchObject({ ok: false, reason: "INSUFFICIENT_BALANCE" });
  });
  it.each([
    { buyer_product_status: false }, { seller_product_status: false }, { stock: 0 },
    { category: "Pulsa" }, { product_name: "Cek Username" },
  ])("blocks unavailable products %j without attempting balance lookup", async (changes) => {
    respond([live(changes)]);
    expect(await checkProductReadiness("FF100")).toMatchObject({ ok: false, reason: "UNAVAILABLE" });
    expect(m.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ isActive: false }) }));
    expect(m.balance).not.toHaveBeenCalled();
  });
  it("allows unlimited stock even when the reported stock count is zero", async () => {
    respond([live({ unlimited_stock: true, stock: 0 })]);
    expect(await checkProductReadiness("FF100")).toMatchObject({ ok: true });
  });
  it("deactivates only the requested SKU when it is absent", async () => {
    respond([]);
    expect(await checkProductReadiness("FF100")).toMatchObject({ ok: false, reason: "UNAVAILABLE" });
    expect(m.update).toHaveBeenCalledWith({ where: { itemCode: "FF100" }, data: { isActive: false, lastSyncedAt: expect.any(Date) } });
  });
  it.each([null, { rc: "83" }, [live({ price: "10000" })], [live(), live()]])("fails closed on invalid supplier responses %j", async (data) => {
    respond(data);
    expect(await checkProductReadiness("FF100")).toMatchObject({ ok: false, reason: "CHECK_FAILED" });
    expect(m.update).not.toHaveBeenCalled();
  });
  it("fails closed on network errors", async () => {
    m.fetch.mockRejectedValue(new Error("timeout"));
    expect(await checkProductReadiness("FF100")).toMatchObject({ ok: false, reason: "CHECK_FAILED" });
  });
  it("fails closed when a fresh balance lookup fails", async () => {
    m.balance.mockRejectedValue(new Error("balance unavailable"));
    expect(await checkProductReadiness("FF100")).toMatchObject({ ok: false, reason: "CHECK_FAILED" });
  });
  it("uses the current promotion with the fresh cost", async () => {
    m.event.mockResolvedValue({ id: "event" });
    m.pricing.mockReturnValue({ actualPrice: 10300, strikethroughPrice: 11400, discountPercent: 10 });
    expect(await checkProductReadiness("FF100")).toMatchObject({ ok: true, salePrice: 10300 });
    expect(m.pricing).toHaveBeenCalledWith(10000, { id: "event" });
  });
});
