import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { Product } from "@prisma/client";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(), upsert: vi.fn(), updateMany: vi.fn(), transaction: vi.fn(),
  invalidate: vi.fn(), disrupted: vi.fn(), recovered: vi.fn(), fetch: vi.fn(),
}));
vi.mock("../src/db/client.js", () => ({ db: { $transaction: mocks.transaction } }));
vi.mock("../src/config.js", () => ({ config: {
  DIGIFLAZZ_USERNAME: "test-user", DIGIFLAZZ_API_KEY: "test-key", PRICE_MARKUP_RATE: 0.05,
} }));
vi.mock("../src/services/product.service.js", () => ({ invalidateProductCache: mocks.invalidate }));
vi.mock("../src/services/notification.service.js", () => ({
  notifyAdminSupplierDisruption: mocks.disrupted,
  notifyAdminSupplierRecovered: mocks.recovered,
}));
import { syncCatalog } from "../src/services/catalog-sync.service.js";

function supplier(overrides: Record<string, unknown> = {}) {
  return {
    product_name: "Mobile Legends 100 Diamonds", category: "Games", brand: "Mobile Legends",
    price: 10000, buyer_sku_code: "ML100", buyer_product_status: true,
    seller_product_status: true, unlimited_stock: false, stock: 10, ...overrides,
  };
}
function local(overrides: Partial<Product> = {}): Product {
  return {
    id: "product-id", brand: "Mobile Legends", category: "Games", itemCode: "ML100",
    itemName: "Old name", basePrice: 9000, price: 9450, isActive: true, isPopular: true,
    isDisrupted: false, disruptedAt: null, displayOrder: 2,
    createdAt: new Date(0), updatedAt: new Date(0), lastSyncedAt: new Date(0), ...overrides,
  };
}
function respond(data: unknown) {
  mocks.fetch.mockResolvedValue({ ok: true, json: async () => ({ data }) });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.findMany.mockResolvedValue([]);
  mocks.updateMany.mockResolvedValue({ count: 0 });
  mocks.transaction.mockImplementation(async (callback) => callback({
    product: { findMany: mocks.findMany, upsert: mocks.upsert, updateMany: mocks.updateMany },
  }));
  respond([supplier()]);
});
afterEach(() => vi.unstubAllGlobals());

describe("catalog synchronization", () => {
  it("updates supplier metadata, cost and marked-up sale price while preserving local presentation settings", async () => {
    mocks.findMany.mockResolvedValue([local()]);
    respond([supplier({ product_name: "Renamed item", brand: "New Brand", price: 12001 })]);
    await syncCatalog();
    expect(mocks.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { itemCode: "ML100" },
      update: expect.objectContaining({ itemName: "Renamed item", brand: "New Brand", category: "Games", basePrice: 12001, price: 12602, isActive: true }),
    }));
    const update = mocks.upsert.mock.calls[0]![0].update;
    expect(update).not.toHaveProperty("displayOrder");
    expect(update).not.toHaveProperty("isPopular");
    expect(mocks.invalidate).toHaveBeenCalledOnce();
  });

  it("deactivates a removed SKU and keeps it stored for history", async () => {
    mocks.findMany.mockResolvedValue([local(), local({ itemCode: "REMOVED" })]);
    mocks.updateMany.mockResolvedValue({ count: 1 });
    expect(await syncCatalog()).toEqual({ processed: 1, deactivated: 1 });
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { itemCode: { in: ["REMOVED"] }, isActive: true },
      data: { isActive: false, lastSyncedAt: expect.any(Date) },
    });
  });

  it.each([
    [{ buyer_product_status: false }, false, false],
    [{ seller_product_status: false }, false, true],
    [{ stock: 0 }, false, false],
    [{ unlimited_stock: true, stock: 0 }, true, false],
  ])("follows availability for %j", async (changes, active, disrupted) => {
    respond([supplier(changes)]);
    await syncCatalog();
    expect(mocks.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.objectContaining({ isActive: active, isDisrupted: disrupted }),
    }));
  });

  it("reactivates a product which returns to the supplier catalog", async () => {
    mocks.findMany.mockResolvedValue([local({ isActive: false, isDisrupted: true, disruptedAt: new Date(0) })]);
    await syncCatalog();
    expect(mocks.upsert).toHaveBeenCalledWith(expect.objectContaining({
      update: expect.objectContaining({ isActive: true, isDisrupted: false, disruptedAt: null }),
    }));
    expect(mocks.recovered).toHaveBeenCalledWith([{ brand: "Mobile Legends", itemName: "Mobile Legends 100 Diamonds" }]);
  });

  it("limits partial removals to selected brands and matches brand names without case sensitivity", async () => {
    mocks.findMany.mockResolvedValue([
      local({ itemCode: "REMOVED" }), local({ itemCode: "UNRELATED", brand: "Other Game" }),
    ]);
    respond([supplier(), supplier({ buyer_sku_code: "UNRELATED", brand: "Other Game" })]);
    await syncCatalog(["mobile legends"]);
    expect(mocks.upsert).toHaveBeenCalledTimes(1);
    expect(mocks.updateMany.mock.calls[0]![0].where.itemCode.in).toEqual(["REMOVED"]);
  });

  it("updates a product moved out of a partial-sync brand rather than deactivating it", async () => {
    mocks.findMany.mockResolvedValue([local()]);
    respond([supplier({ brand: "Different Brand" })]);
    await syncCatalog(["Mobile Legends"]);
    expect(mocks.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: expect.objectContaining({ brand: "Different Brand" }) }));
    expect(mocks.updateMany.mock.calls[0]![0].where.itemCode.in).toEqual([]);
    expect(mocks.invalidate).toHaveBeenCalledOnce();
  });

  it("removes games that leave the supported catalog without importing non-game or inquiry products", async () => {
    mocks.findMany.mockResolvedValue([local()]);
    respond([supplier({ category: "Pulsa" }), supplier({ buyer_sku_code: "INQ", product_name: "Cek Username" })]);
    await syncCatalog();
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.updateMany.mock.calls[0]![0].where.itemCode.in).toEqual(["ML100"]);
  });

  it.each([
    [], null, { rc: "83", message: "Error" },
    [supplier({ price: "10000" })], [supplier({ seller_product_status: "false" })],
    [supplier(), supplier()], [supplier(), supplier({ buyer_sku_code: "BROKEN", price: -1 })],
  ])("rejects invalid or empty supplier data before opening a transaction: %j", async (data) => {
    respond(data);
    await expect(syncCatalog()).rejects.toThrow();
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.invalidate).not.toHaveBeenCalled();
  });

  it("does not modify the catalog on HTTP errors", async () => {
    mocks.fetch.mockResolvedValue({ ok: false, status: 503 });
    await expect(syncCatalog()).rejects.toThrow("HTTP 503");
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("does not deactivate products or clear caches after a database write fails", async () => {
    mocks.findMany.mockResolvedValue([local({ itemCode: "REMOVED" })]);
    mocks.upsert.mockRejectedValue(new Error("database unavailable"));
    await expect(syncCatalog()).rejects.toThrow("database unavailable");
    expect(mocks.transaction).toHaveBeenCalledOnce();
    expect(mocks.updateMany).not.toHaveBeenCalled();
    expect(mocks.invalidate).not.toHaveBeenCalled();
    expect(mocks.disrupted).not.toHaveBeenCalled();
  });

  it("does not report success if cache invalidation fails", async () => {
    mocks.invalidate.mockRejectedValue(new Error("Redis unavailable"));
    await expect(syncCatalog()).rejects.toThrow("Redis unavailable");
  });

  it("does not fail a committed catalog update because a notification fails", async () => {
    mocks.disrupted.mockRejectedValue(new Error("Telegram unavailable"));
    await expect(syncCatalog()).resolves.toEqual({ processed: 1, deactivated: 0 });
  });
});
