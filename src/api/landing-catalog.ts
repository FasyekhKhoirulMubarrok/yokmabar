import { db } from "../db/client.js";
import { applyEventPricing, findApplicableEvent, listActiveEvents } from "../services/event.service.js";
import { formatRupiah, stripBrandPrefix } from "../utils/formatter.js";

export function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

export async function renderPrices(): Promise<string> {
  const [products, events] = await Promise.all([
    db.product.findMany({
      where: {
        isActive: true, isDisrupted: false,
        category: { equals: "Games", mode: "insensitive" },
        NOT: { itemName: { contains: "Cek Username", mode: "insensitive" } },
      },
      select: { brand: true, itemCode: true, itemName: true, price: true, basePrice: true },
      orderBy: [{ brand: "asc" }, { price: "asc" }, { itemName: "asc" }, { itemCode: "asc" }],
    }),
    listActiveEvents(),
  ]);
  if (!products.length) return "<p>Belum ada paket game yang tersedia.</p>";

  const groups = new Map<string, string[]>();
  for (const product of products) {
    const event = findApplicableEvent(events, product.brand, product.itemCode);
    const pricing = event && applyEventPricing(product.basePrice, event);
    const actual = pricing?.actualPrice ?? product.price;
    const previous = pricing && pricing.strikethroughPrice > actual
      ? `<del>${formatRupiah(pricing.strikethroughPrice)}</del>` : "";
    const name = stripBrandPrefix(product.brand, product.itemName) || product.itemName;
    const row = `<tr><th scope="row">${escapeHtml(name)}</th>
      <td><strong class="price-current">${formatRupiah(actual)}</strong>${previous}</td></tr>`;
    const group = groups.get(product.brand);
    if (group) group.push(row);
    else groups.set(product.brand, [row]);
  }
  const tabs: string[] = [];
  const panels: string[] = [];
  for (const [brand, rows] of groups) {
    const i = tabs.length;
    const label = escapeHtml(brand);
    tabs.push(`<button type="button" id="price-tab-${i}" role="tab" aria-controls="prices-${i}" aria-selected="${i === 0}" tabindex="${i === 0 ? 0 : -1}">${label}</button>`);
    panels.push(`<div class="price-tab-panel" role="tabpanel" id="prices-${i}" aria-labelledby="price-tab-${i}"${i ? " hidden" : ""}>
      <div class="price-panel-heading"><h3>${label}</h3></div>
      <table class="price-table"><thead><tr><th scope="col">Paket</th><th scope="col">Harga</th></tr></thead>
      <tbody>${rows.join("")}</tbody></table></div>`);
  }
  return `<div class="price-panel"><div class="price-tabs" role="tablist" aria-label="Game">${tabs.join("")}</div>
    <div class="price-main">${panels.join("")}</div></div>`;
}

export async function renderTestimonials(): Promise<string> {
  const reviews = await db.review.findMany({
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 2,
    select: { stars: true, comment: true, platform: true, order: { select: { game: true } } },
  });
  if (!reviews.length) return "<p>Belum ada ulasan transaksi.</p>";
  const cards = reviews.map(({ stars, comment, platform, order }) => {
    const rating = Math.min(5, Math.max(0, stars));
    const channel = { DISCORD: "Discord", TELEGRAM: "Telegram", WHATSAPP: "WhatsApp" }[platform];
    return `<figure class="testimony"><div class="review-top">
      <span class="review-rating" role="img" aria-label="Rating ${rating} dari 5 bintang"><span class="review-stars">${"★".repeat(rating)}${"☆".repeat(5 - rating)}</span> ${rating}/5</span>
      </div>${comment?.trim() ? `<blockquote>${escapeHtml(comment)}</blockquote>` : ""}
      <figcaption><dl class="review-meta"><div><dt>Game</dt><dd>${escapeHtml(order.game)}</dd></div>
      <div class="review-platform-group"><dt>Platform</dt><dd><span class="review-platform">${channel}</span></dd></div>
      </dl></figcaption></figure>`;
  });
  return `<div class="testimonials-grid">${cards.join("")}</div>`;
}

