import {
  SlashCommandBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  MessageFlags,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  type ButtonInteraction,
  type ModalSubmitInteraction,
  type ModalActionRowComponentBuilder,
} from "discord.js";
import { AttachmentBuilder } from "discord.js";
import { db } from "../../../db/client.js";
import { redis } from "../../../db/redis.js";
import { formatNominalLabel, generateQrBuffer, stripBrandPrefix } from "../../../utils/formatter.js";
import {
  getPopularBrands,
  getProductsByBrand,
  searchProducts,
} from "../../../services/product.service.js";
import { getPointSummary, redeemPoints } from "../../../services/point.service.js";
import { createOrder, setPaymentUrl, markAsPaid } from "../../../services/order.service.js";
import { createInvoice } from "../../../services/payment.service.js";
import { scheduleOrderExpiry, enqueueOrderProcessing } from "../../../jobs/queue.js";
import { type Product } from "@prisma/client";
import { checkProductReadiness } from "../../../services/checkout.service.js";
import { checkGameId } from "../../../services/supplier.service.js";
import { getActiveEvent, applyEventPricing, eventAppliesToItem } from "../../../services/event.service.js";

// ─── Constants ────────────────────────────────────────────────────────────────

const GAMES_NEED_SERVER_ID = new Set([
  "mobile legends",
  "genshin impact",
  "honkai: star rail",
]);

function needsServerId(brand: string): boolean {
  return GAMES_NEED_SERVER_ID.has(brand.toLowerCase());
}


// ─── Slash Command Definition ─────────────────────────────────────────────────

export const topupCommand = new SlashCommandBuilder()
  .setName("topup")
  .setDescription("Top up game kamu langsung dari Discord!")
  .setDMPermission(true)
  .addStringOption((opt) =>
    opt
      .setName("game")
      .setDescription("Pilih game yang mau di-top up")
      .setAutocomplete(true)
      .setRequired(true),
  )
  .addStringOption((opt) =>
    opt
      .setName("nominal")
      .setDescription("Pilih nominal top up")
      .setAutocomplete(true)
      .setRequired(true),
  );

// ─── Helpers ──────────────────────────────────────────────────────────────────

function formatRupiah(amount: number): string {
  return `Rp ${amount.toLocaleString("id-ID")}`;
}

async function getOrCreateUser(discordId: string, username: string): Promise<string> {
  const user = await db.user.upsert({
    where: {
      platform_platformUserId: { platform: "DISCORD", platformUserId: discordId },
    },
    create: { platform: "DISCORD", platformUserId: discordId, username },
    update: { username },
  });
  return user.id;
}

// ─── Autocomplete Handler ─────────────────────────────────────────────────────

export async function handleTopupAutocomplete(
  interaction: AutocompleteInteraction,
): Promise<void> {
  const focused = interaction.options.getFocused(true);

  if (focused.name === "game") {
    const query = focused.value.toLowerCase();

    if (query.length === 0) {
      // Tampil 5 brand populer
      const brands = await getPopularBrands();
      await interaction.respond(
        brands.slice(0, 25).map((b) => ({ name: b, value: b })),
      );
      return;
    }

    // Search berdasarkan query
    const products = await searchProducts(query);
    const brands = [...new Set(products.map((p) => p.brand))].slice(0, 25);
    await interaction.respond(brands.map((b) => ({ name: b, value: b })));
    return;
  }

  if (focused.name === "nominal") {
    const selectedBrand = interaction.options.getString("game") ?? "";
    if (selectedBrand.length === 0) {
      await interaction.respond([]);
      return;
    }

    const [products, activeEvent] = await Promise.all([
      getProductsByBrand(selectedBrand),
      getActiveEvent(selectedBrand, undefined, true),
    ]);
    const filtered = products
      .filter((p) =>
        p.itemName.toLowerCase().includes(focused.value.toLowerCase()),
      )
      .slice(0, 25);

    await interaction.respond(
      filtered.map((p) => {
        if (activeEvent !== null && p.basePrice > 0 && eventAppliesToItem(activeEvent, p.itemCode)) {
          const ep = applyEventPricing(p.basePrice, activeEvent);
          const base = formatNominalLabel(selectedBrand, p.itemName, ep.actualPrice);
          return { name: `🔥 ${base} (dari ${formatRupiah(ep.strikethroughPrice)} · -${ep.discountPercent}%)`, value: p.itemCode };
        }
        return { name: formatNominalLabel(selectedBrand, p.itemName, p.price), value: p.itemCode };
      }),
    );
  }
}

// ─── Modal: Input User ID + Server ID ────────────────────────────────────────

export function buildTopupModal(brand: string, itemCode: string): ModalBuilder {
  const needsServer = needsServerId(brand);

  const modal = new ModalBuilder()
    .setCustomId(`topup_modal|${brand}|${itemCode}`)
    .setTitle(`Top Up ${brand}`);

  const isValorant = brand.toLowerCase() === "valorant";
  const userIdPlaceholder = isValorant
    ? "username#tag (contoh: NamaKamu#1234)"
    : "Contoh: 123456789";
  const userIdLabel = isValorant ? "Username Valorant (username#tag)" : "User ID kamu";

  const userIdInput = new TextInputBuilder()
    .setCustomId("gameUserId")
    .setLabel(userIdLabel)
    .setStyle(TextInputStyle.Short)
    .setPlaceholder(userIdPlaceholder)
    .setRequired(true)
    .setMaxLength(50);

  const row1 = new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(userIdInput);
  modal.addComponents(row1);

  if (needsServer) {
    const serverIdInput = new TextInputBuilder()
      .setCustomId("gameServerId")
      .setLabel("Server ID")
      .setStyle(TextInputStyle.Short)
      .setPlaceholder("Contoh: 1234")
      .setRequired(true)
      .setMaxLength(20);

    const row2 = new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(serverIdInput);
    modal.addComponents(row2);
  }

  return modal;
}

// ─── ChatInputCommand Handler ─────────────────────────────────────────────────

export async function handleTopupCommand(
  interaction: ChatInputCommandInteraction,
): Promise<void> {
  const brand = interaction.options.getString("game", true);
  const itemCode = interaction.options.getString("nominal", true);

  // Verifikasi produk ada
  const products = await getProductsByBrand(brand);
  const product = products.find((p) => p.itemCode === itemCode);

  if (product === undefined) {
    await interaction.reply({
      content: "😅 Produk tidak ditemukan. Coba pilih nominal lagi ya!",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // Tampilkan modal untuk input User ID
  const modal = buildTopupModal(brand, itemCode);
  await interaction.showModal(modal);
}

// ─── Modal Submit Handler ─────────────────────────────────────────────────────

export async function handleTopupModalSubmit(
  interaction: ModalSubmitInteraction,
): Promise<void> {
  // Parse customId: "topup_modal|{brand}|{itemCode}"
  const parts = interaction.customId.split("|");
  const brand = parts[1] ?? "";
  const itemCode = parts[2] ?? "";

  const gameUserId = interaction.fields.getTextInputValue("gameUserId").trim();
  let gameServerId: string | null = null;
  try {
    gameServerId = interaction.fields.getTextInputValue("gameServerId").trim().replace(/\s/g, "") || null;
  } catch {
    gameServerId = null;
  }

  // Defer ephemeral — butuh waktu untuk load produk + poin
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const products = await getProductsByBrand(brand);
  const product = products.find((p) => p.itemCode === itemCode);

  if (product === undefined) {
    await interaction.editReply("😅 Produk tidak ditemukan.");
    return;
  }

  const discordUser = interaction.user;
  const userId = await getOrCreateUser(discordUser.id, discordUser.username);

  const inquiryProduct = await db.product.findFirst({
    where: { brand: { equals: brand, mode: "insensitive" }, itemCode: { startsWith: "id" }, isActive: true },
  });

  const [inquiryResult, pointSummary, activeEvent] = await Promise.all([
    checkGameId(inquiryProduct?.itemCode ?? null, gameUserId, gameServerId),
    getPointSummary(userId),
    getActiveEvent(brand, product.itemCode),
  ]);

  const eventPricing = activeEvent !== null && product.basePrice > 0
    ? applyEventPricing(product.basePrice, activeEvent)
    : null;
  const effectivePrice = eventPricing !== null ? eventPricing.actualPrice : product.price;

  // Bangun embed konfirmasi
  const idDisplay = gameServerId
    ? `${gameUserId} (Server: ${gameServerId})`
    : gameUserId;

  const hargaValue = eventPricing !== null
    ? `~~${formatRupiah(eventPricing.strikethroughPrice)}~~ → **${formatRupiah(effectivePrice)}** 🔥 Diskon ${eventPricing.discountPercent}%`
    : formatRupiah(effectivePrice);

  const embed = new EmbedBuilder()
    .setColor(eventPricing !== null ? 0xff6b35 : 0x00b4d8)
    .setTitle(eventPricing !== null ? "🔥 Konfirmasi Top Up — Event Diskon!" : "📋 Konfirmasi Top Up")
    .addFields(
      { name: "Game",    value: product.brand,            inline: true },
      { name: "Item",    value: stripBrandPrefix(product.brand, product.itemName), inline: true },
      { name: "Harga",   value: hargaValue, inline: false },
      { name: "User ID", value: idDisplay,  inline: false },
    )
    .setFooter({ text: "YokMabar · Top up cepat, langsung gas!" })
    .setTimestamp();

  // Jika ID tidak ditemukan — blok, jangan tampilkan embed konfirmasi
  if (inquiryResult !== null && !inquiryResult.found) {
    await interaction.editReply({
      content: `❌ **ID tidak ditemukan.** Pastikan ID kamu sudah benar, lalu coba \`/topup\` lagi ya!`,
    });
    return;
  }

  if (inquiryResult !== null && inquiryResult.found) {
    embed.addFields({ name: "✅ Username Terverifikasi", value: inquiryResult.username, inline: false });
  }

  // Tambah info poin
  if (pointSummary.canRedeem) {
    const isFree = pointSummary.maxDiscount >= effectivePrice;
    embed.addFields({
      name: isFree ? "🎉 GRATIS dengan Poin!" : "🎁 Poin Tersedia",
      value: isFree
        ? `${pointSummary.activePoints} poin cukup untuk item ini — tap tombol di bawah!`
        : `${pointSummary.activePoints} poin → hemat ${formatRupiah(pointSummary.maxDiscount)} (total: ${formatRupiah(effectivePrice - pointSummary.maxDiscount)})`,
      inline: false,
    });
  }

  const confirmLabel = pointSummary.canRedeem && pointSummary.maxDiscount >= effectivePrice
    ? "🎉 Gratis pakai poin!"
    : "💳 Bayar dengan QRIS";

  const pointsToRedeem = pointSummary.canRedeem ? pointSummary.maxRedeemablePoints : 0;

  const confirmButton = new ButtonBuilder()
    .setCustomId(`pay|QRIS|${userId}|${product.itemCode}|${gameUserId}|${gameServerId ?? ""}|${pointsToRedeem}`)
    .setLabel(confirmLabel)
    .setStyle(pointSummary.canRedeem && pointSummary.maxDiscount >= product.price ? ButtonStyle.Success : ButtonStyle.Primary);

  const cancelButton = new ButtonBuilder()
    .setCustomId("topup_cancel")
    .setLabel("❌ Batal")
    .setStyle(ButtonStyle.Danger);

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(confirmButton, cancelButton);

  const confirmation = await interaction.editReply({ embeds: [embed], components: [row] });
  await redis.set(`discord:quote:${confirmation.id}`, String(effectivePrice), "EX", 600);
}

// ─── Button Handler ───────────────────────────────────────────────────────────

export async function handleTopupButton(
  interaction: ButtonInteraction,
): Promise<void> {
  if (interaction.customId === "topup_cancel") {
    await interaction.update({
      content: "😊 Order dibatalkan. Ketik /topup untuk mulai lagi!",
      embeds: [],
      components: [],
    });
    return;
  }

  // Format: "pay|QRIS|{userId}|{itemCode}|{gameUserId}|{gameServerId}|{pointsToRedeem}"
  const parts = interaction.customId.split("|");
  const userId = parts[2];
  const itemCode = parts[3];
  const gameUserId = parts[4] ?? "";
  const gameServerIdRaw = parts[5] ?? "";
  const gameServerId = gameServerIdRaw !== "" ? gameServerIdRaw : null;
  const pointsToRedeem = parseInt(parts[6] ?? "0", 10) || 0;

  await interaction.deferUpdate();

  const discordUser = interaction.user;
  if (userId === undefined || itemCode === undefined ||
      userId !== await getOrCreateUser(discordUser.id, discordUser.username)) {
    await interaction.editReply({ content: "Sesi tidak valid. Mulai lagi dengan /topup ya!", embeds: [], components: [] });
    return;
  }
  const readiness = await checkProductReadiness(itemCode, { platform: "DISCORD", platformUserId: discordUser.id, username: discordUser.username });
  if (!readiness.ok) {
    await interaction.editReply({ content: readiness.message, embeds: [], components: [] });
    return;
  }
  const product = readiness.product;
  const baseAmount = readiness.salePrice;
  const quotedPrice = await redis.get(`discord:quote:${interaction.message.id}`);
  if (quotedPrice === null || Number(quotedPrice) !== baseAmount) {
    const embed = new EmbedBuilder()
      .setTitle("Konfirmasi Harga Terbaru")
      .setDescription("Periksa harga terbaru sebelum melanjutkan pembayaran ya!")
      .addFields(
        { name: "Game", value: product.brand },
        { name: "Item", value: stripBrandPrefix(product.brand, product.itemName) },
        { name: "Harga", value: formatRupiah(baseAmount) },
        { name: "User ID", value: gameServerId ? `${gameUserId} (Server: ${gameServerId})` : gameUserId },
      );
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(interaction.customId).setLabel("Konfirmasi harga terbaru").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("topup_cancel").setLabel("Batal").setStyle(ButtonStyle.Danger),
    );
    await redis.set(`discord:quote:${interaction.message.id}`, String(baseAmount), "EX", 600);
    await interaction.editReply({ content: "", embeds: [embed], components: [row] });
    return;
  }

  let pointDiscount = 0;
  if (pointsToRedeem > 0) {
    try {
      pointDiscount = await redeemPoints(userId, pointsToRedeem);
    } catch (err) {
      console.error("[discord] redeemPoints error:", err);
      await interaction.editReply({ content: "😅 Gagal menukar poin. Coba lagi dalam beberapa menit ya!", embeds: [], components: [] });
      return;
    }
  }

  const finalAmount = Math.max(baseAmount - pointDiscount, 0);

  // Buat order + invoice
  let order;
  let invoice;
  try {
    order = await createOrder({
      userId,
      game: product.brand,
      gameUserId: gameUserId ?? "",
      ...(gameServerId !== null && { gameServerId }),
      itemCode: product.itemCode,
      itemName: product.itemName,
      amount: finalAmount,
      discordGuildId: interaction.guildId,
    });

    if (finalAmount > 0) {
      invoice = await createInvoice({
        merchantOrderId: order.paymentRef!,
        amount: finalAmount,
        itemName: product.itemName,
        customerName: discordUser.username,
        customerEmail: `dc${discordUser.id}@yokmabar.app`,
        paymentMethod: "QRIS",
      });
      await Promise.all([
        setPaymentUrl(order.id, invoice.paymentUrl),
        scheduleOrderExpiry(order.id),
      ]);
    }
  } catch (err) {
    console.error("[discord] createInvoice error:", err);
    await interaction.editReply({
      content: "😅 Ups, ada gangguan sebentar. Coba lagi dalam beberapa menit ya!",
      embeds: [],
      components: [],
    });
    return;
  }

  // ── Jika poin menutupi full harga, bypass Duitku ──────────────────────────
  if (finalAmount === 0) {
    await markAsPaid(order.id, "POINTS");
    await enqueueOrderProcessing(order.id);
    await interaction.editReply({
      content:
        `✅ **Order diproses!**\nOrder: \`#${order.paymentRef}\`\nItem: ${stripBrandPrefix(product.brand, product.itemName)}\n\nPembayaran menggunakan poin. Top up sedang diproses! 🚀`,
      embeds: [],
      components: [],
    });
    return;
  }

  if (invoice === undefined) throw new Error("Invoice QRIS tidak tersedia");

  // Tampilkan tagihan dengan link button
  const payLink = new ButtonBuilder()
    .setLabel("💳 Bayar Sekarang")
    .setURL(invoice.paymentUrl)
    .setStyle(ButtonStyle.Link);

  const linkRow = new ActionRowBuilder<ButtonBuilder>().addComponents(payLink);

  const tagihanEmbed = new EmbedBuilder()
    .setColor(0xffa500)
    .setTitle("💳 Tagihan YokMabar")
    .addFields(
      { name: "Nominal", value: formatRupiah(finalAmount), inline: true },
      { name: "Order",   value: `#${order.paymentRef}`,    inline: true },
      { name: "Berlaku", value: "15 menit ⏰",             inline: true },
    )
    .setDescription("Selesaikan pembayaran sebelum waktu habis ya!")
    .setTimestamp();

  if (invoice.qrBuffer !== undefined) {
    const attachment = new AttachmentBuilder(invoice.qrBuffer, { name: "qris.png" });
    tagihanEmbed.setImage("attachment://qris.png");
    await interaction.editReply({ embeds: [tagihanEmbed], files: [attachment], components: [] });
  } else {
    await interaction.editReply({ embeds: [tagihanEmbed], components: [linkRow] });
  }

  // Simpan token agar bisa edit pesan ini saat order selesai/gagal/expired
  await redis.set(`discord:qr:${order.id}`, interaction.token, "EX", 900);
}
