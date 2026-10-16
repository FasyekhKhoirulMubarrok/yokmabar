import { createHash } from "crypto";
import { z } from "zod";
import { db } from "../db/client.js";
import { config } from "../config.js";
import { invalidateProductCache } from "./product.service.js";
import { notifyAdminSupplierDisruption, notifyAdminSupplierRecovered } from "./notification.service.js";

const productSchema = z.object({
  product_name: z.string().trim().min(1),
  category: z.string().trim().min(1),
  brand: z.string().trim().min(1),
  price: z.number().int().nonnegative(),
  buyer_sku_code: z.string().trim().min(1),
  buyer_product_status: z.boolean(),
  seller_product_status: z.boolean(),
  unlimited_stock: z.boolean(),
  stock: z.number().int().nonnegative(),
});
const priceListSchema = z.object({ data: z.array(productSchema).nonempty() });

export interface CatalogSyncResult {
  processed: number;
  deactivated: number;
}

/** Reject empty/error/malformed responses before changing the local catalog. */
export function parsePriceList(payload: unknown): z.infer<typeof productSchema>[] {
  const parsed = priceListSchema.safeParse(payload);
  if (!parsed.success) {
    throw new Error("Respons daftar harga Digiflazz kosong atau tidak valid; katalog tidak diubah.");
  }
  const codes = new Set(parsed.data.data.map((p) => p.buyer_sku_code));
  if (codes.size !== parsed.data.data.length) {
    throw new Error("Respons Digiflazz berisi SKU duplikat; katalog tidak diubah.");
  }
  return parsed.data.data;
}

export async function syncCatalog(brands?: string[]): Promise<CatalogSyncResult> {
  const sign = createHash("md5")
    .update(`${config.DIGIFLAZZ_USERNAME}${config.DIGIFLAZZ_API_KEY}pricelist`)
    .digest("hex");
  // Request the complete list: a filtered response cannot establish removals.
  const response = await fetch("https://api.digiflazz.com/v1/price-list", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cmd: "prepaid", username: config.DIGIFLAZZ_USERNAME, sign }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`Digiflazz price-list error: HTTP ${response.status}`);
  const all = parsePriceList(await response.json());
  const games = all.filter((p) =>
    p.category.toLowerCase() === "games" &&
    !p.product_name.toLowerCase().includes("cek username"),
  );
  const incomingCodes = new Set(games.map((p) => p.buyer_sku_code));
  const brandScope = brands === undefined ? null : new Set(brands.map((b) => b.toLowerCase()));
  const now = new Date();

  const result = await db.$transaction(async (tx) => {
    const previous = await tx.product.findMany({
      where: {
        category: { equals: "Games", mode: "insensitive" },
        NOT: { itemName: { contains: "Cek Username", mode: "insensitive" } },
      },
    });
    const previousMap = new Map(previous.map((p) => [p.itemCode, p]));
    const inScope = previous.filter((p) => brandScope === null || brandScope.has(p.brand.toLowerCase()));
    const scopedCodes = new Set(inScope.map((p) => p.itemCode));
    // Include products moved to another brand to update their metadata too.
    const selected = games.filter((p) => brandScope === null ||
      brandScope.has(p.brand.toLowerCase()) || scopedCodes.has(p.buyer_sku_code));
    const removedCodes = inScope.filter((p) => !incomingCodes.has(p.itemCode)).map((p) => p.itemCode);
    const disrupted: { brand: string; itemName: string }[] = [];
    const recovered: { brand: string; itemName: string }[] = [];

    for (const p of selected) {
      const old = previousMap.get(p.buyer_sku_code);
      const isDisrupted = !p.seller_product_status;
      const data = {
        brand: p.brand,
        category: p.category,
        itemName: p.product_name,
        basePrice: p.price,
        price: Math.ceil(p.price * (1 + config.PRICE_MARKUP_RATE)),
        isActive: p.buyer_product_status && p.seller_product_status && (p.unlimited_stock || p.stock > 0),
        isDisrupted,
        disruptedAt: isDisrupted ? (old?.disruptedAt ?? now) : null,
        lastSyncedAt: now,
      };
      await tx.product.upsert({
        where: { itemCode: p.buyer_sku_code },
        create: {
          ...data,
          itemCode: p.buyer_sku_code,
          isPopular: ["mobile legends", "free fire", "pubg mobile", "genshin impact", "valorant"].includes(p.brand.toLowerCase()),
        },
        update: data,
      });
      if (old !== undefined && old.isDisrupted !== isDisrupted) {
        (isDisrupted ? disrupted : recovered).push({ brand: p.brand, itemName: p.product_name });
      }
    }
    const removed = await tx.product.updateMany({
      where: { itemCode: { in: removedCodes }, isActive: true },
      data: { isActive: false, lastSyncedAt: now },
    });
    return { processed: selected.length, deactivated: removed.count, disrupted, recovered };
  }, { timeout: 120_000 });

  // Include former brands and the popular menu when invalidating caches.
  await invalidateProductCache();
  await Promise.allSettled([
    notifyAdminSupplierDisruption(result.disrupted),
    notifyAdminSupplierRecovered(result.recovered),
  ]);
  return { processed: result.processed, deactivated: result.deactivated };
}
