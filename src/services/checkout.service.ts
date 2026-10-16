import { createHash } from "crypto";
import { z } from "zod";
import { type Product, type Platform } from "@prisma/client";
import { config } from "../config.js";
import { db } from "../db/client.js";
import { getBalance } from "./balance.service.js";
import { getActiveEvent, applyEventPricing, type EventPricing } from "./event.service.js";
import { invalidateProductCache } from "./product.service.js";
import { notifyAdminInsufficientBalance } from "./notification.service.js";

const liveProductSchema = z.object({
  buyer_sku_code: z.string().min(1),
  product_name: z.string().min(1),
  brand: z.string().min(1),
  category: z.string().min(1),
  price: z.number().int().positive(),
  buyer_product_status: z.boolean(),
  seller_product_status: z.boolean(),
  unlimited_stock: z.boolean(),
  stock: z.number().int().nonnegative(),
});
const liveResponseSchema = z.object({ data: z.array(liveProductSchema) });

export type CheckoutReadiness =
  | { ok: true; product: Product; salePrice: number; eventPricing: EventPricing | null }
  | { ok: false; reason: "UNAVAILABLE" | "INSUFFICIENT_BALANCE" | "CHECK_FAILED"; message: string };

/** A fresh supplier check, never a reservation of price, stock, or balance. */
export async function checkProductReadiness(
  itemCode: string,
  requester?: { platform: Platform; platformUserId: string; username: string | null },
): Promise<CheckoutReadiness> {
  try {
    const local = await db.product.findUnique({ where: { itemCode } });
    if (local === null) return unavailable();
    const sign = createHash("md5")
      .update(`${config.DIGIFLAZZ_USERNAME}${config.DIGIFLAZZ_API_KEY}pricelist`)
      .digest("hex");
    const response = await fetch("https://api.digiflazz.com/v1/price-list", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cmd: "prepaid", username: config.DIGIFLAZZ_USERNAME, code: itemCode, sign }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Product check failed: HTTP ${response.status}`);
    const parsed = liveResponseSchema.parse(await response.json());
    const matches = parsed.data.filter((p) => p.buyer_sku_code === itemCode);
    if (matches.length > 1) throw new Error("Duplicate SKU in product check");
    const live = matches[0];
    if (live === undefined) {
      // Only update this SKU; a per-product response must never reconcile the whole catalog.
      await db.product.update({ where: { itemCode }, data: { isActive: false, lastSyncedAt: new Date() } });
      await invalidateProductCache();
      return unavailable();
    }
    const supported = live.category.toLowerCase() === "games" &&
      !live.product_name.toLowerCase().includes("cek username");
    const active = supported && live.buyer_product_status && live.seller_product_status &&
      (live.unlimited_stock || live.stock > 0);
    const product = await db.product.update({
      where: { itemCode },
      data: {
        itemName: live.product_name, brand: live.brand, category: live.category,
        basePrice: live.price, price: Math.ceil(live.price * (1 + config.PRICE_MARKUP_RATE)),
        isActive: active, isDisrupted: !live.seller_product_status,
        disruptedAt: live.seller_product_status ? null : local.disruptedAt ?? new Date(),
        lastSyncedAt: new Date(),
      },
    });
    await invalidateProductCache();
    if (!active) return unavailable();
    const [{ balance }, event] = await Promise.all([
      getBalance(true), getActiveEvent(product.brand, product.itemCode),
    ]);
    if (!Number.isFinite(balance) || balance < live.price) {
      if (requester !== undefined) {
        await notifyAdminInsufficientBalance(requester.platform, requester.platformUserId,
          requester.username, live.brand, live.product_name, live.price).catch(() => null);
      }
      return {
        ok: false, reason: "INSUFFICIENT_BALANCE",
        message: "Maaf, layanan top up sedang tidak tersedia. Coba lagi sebentar ya!",
      };
    }
    const eventPricing = event === null ? null : applyEventPricing(live.price, event);
    return { ok: true, product, salePrice: eventPricing?.actualPrice ?? product.price, eventPricing };
  } catch (err) {
    console.error("[checkout] Pengecekan kesiapan produk gagal:", err);
    return {
      ok: false, reason: "CHECK_FAILED",
      message: "Kesiapan produk belum bisa dipastikan. Pembayaran belum dibuat; coba lagi sebentar ya!",
    };
  }
}

function unavailable(): CheckoutReadiness {
  return { ok: false, reason: "UNAVAILABLE", message: "Produk ini sedang tidak tersedia. Silakan pilih nominal lain ya!" };
}
