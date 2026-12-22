// src/lib/shopify-orders.ts (port of onymous-dashboard lib/shopify/orders.ts: keep both in sync)
//
// Shopify orders -> stores."Order". Used by the orders webhook
// (src/routes/webhooks/shopify/orders) and the backfill script
// (script/sync-shopify-orders.ts), so both write rows the same way.
//
// - Every order is saved (store orders/revenue). Order.attribution records whether it
//   is tied to a WhatsApp recovery message (Zoko-style), else null:
//     link:  the checkout the link opened carries attributes[gc_recover]=<AbandonedCart.id>
//            (onymous-app nativeCheckoutPath), copied to the order's note_attributes;
//            the cart is marked recovered.
//            Counts even when that cart row no longer exists.
//     message: Onymous handed the order's phone to the recovery provider in the
//            RECOVERY_WINDOW_DAYS (default 3) before the order and a message reached it; the
//            cart is marked assisted (clicked) or influenced. Shoppers Onymous never handed
//            over don't count, whatever the provider sent them.
// - One row per Shopify order, keyed by (storeId, shopifyOrderId = the order's GID).
// - paidTotal is current_total_price in the shop's currency, so refunds and
//   order edits are reflected the next time Shopify sends orders/updated; a cancelled
//   order keeps its original total_price.
// - Every real order is kept, paid, pending or cancelled. Test orders are not sales:
//   their row is removed / never written.
import crypto from "crypto";
import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";
import { countryForCurrency, firstE164 } from "@/lib/phone";
import { phoneColumns, phoneKeyIndex } from "@/lib/crypto";
import { RECOVERY_PATTERN } from "@/lib/zoko-template";

export const SHOPIFY_API_VERSION = process.env.SHOPIFY_ADMIN_API_VERSION || "2025-10";

export const ORDER_WEBHOOK_PATH = "/api/webhooks/shopify/orders";
export const ORDER_WEBHOOK_TOPICS = ["orders/create", "orders/updated", "orders/cancelled", "refunds/create"] as const;

type Money = string | number | null | undefined;
export type ShopifyOrder = {
  id: number;
  admin_graphql_api_id?: string;
  name?: string;
  created_at: string;
  cancelled_at?: string | null;
  test?: boolean;
  note_attributes?: { name?: string; value?: unknown }[];
  landing_site?: string | null;
  currency?: string;
  presentment_currency?: string;
  current_total_price?: Money;
  total_price?: Money;
  total_tax?: Money;
  current_total_tax?: Money;
  total_discounts?: Money;
  payment_gateway_names?: string[];
  discount_codes?: { code?: string }[];
  email?: string | null;
  phone?: string | null;
  customer?: { first_name?: string | null; last_name?: string | null; email?: string | null; phone?: string | null } | null;
  billing_address?: { name?: string | null; phone?: string | null; country_code?: string | null } | null;
  shipping_address?: { name?: string | null; phone?: string | null; country_code?: string | null } | null;
  shipping_lines?: { code?: string | null; price?: Money }[];
  total_shipping_price_set?: { shop_money?: { amount?: Money } };
  line_items?: {
    product_id?: number | null;
    variant_id?: number | null;
    title?: string;
    variant_title?: string | null;
    sku?: string | null;
    quantity?: number;
    price?: Money;
  }[];
};

export type OrderStore = { id: string; shopDomain: string; currency: string };

const num = (v: Money) => {
  const n = typeof v === "number" ? v : parseFloat(v ?? "");
  return Number.isFinite(n) ? n : 0;
};
const orderGid = (o: ShopifyOrder) => o.admin_graphql_api_id ?? `gid://shopify/Order/${o.id}`;

/** Verifies X-Shopify-Hmac-Sha256 against the raw request body. */
export function verifyShopifyHmac(rawBody: string, hmacHeader: string | null, secret: string) {
  if (!hmacHeader || !secret) return false;
  const digest = crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest();
  const given = Buffer.from(hmacHeader, "base64");
  return given.length === digest.length && crypto.timingSafeEqual(given, digest);
}

function orderPhoneColumns(phone: string | null) {
  const { phoneEnc, phoneIdx } = phoneColumns(phone);
  return { customerPhoneEnc: phoneEnc, customerPhoneIdx: phoneIdx };
}

/**
 * The order's phone as E.164 (+9715...), so it matches the same shopper's cart, browse and
 * message rows exactly. Tries every phone on the order against the shipping/billing country,
 * then the store's own country. A number that will not parse is kept as Shopify sent it
 * (never dropped), so it can be found and reviewed: it will not start with "+".
 * Same function as the dashboard's lib/shopify/orders.ts.
 */
export function orderPhone(o: ShopifyOrder, currency: string): string | null {
  const raws = [o.phone, o.customer?.phone, o.billing_address?.phone, o.shipping_address?.phone];
  const countries = [o.shipping_address?.country_code, o.billing_address?.country_code, countryForCurrency(currency)];
  return firstE164(raws, countries) ?? raws.find((p) => !!p) ?? null;
}

function toRow(store: OrderStore, o: ShopifyOrder) {
  const customerName =
    [o.customer?.first_name, o.customer?.last_name].filter(Boolean).join(" ") ||
    o.billing_address?.name ||
    o.shipping_address?.name ||
    null;
  const shippingCost =
    o.total_shipping_price_set?.shop_money?.amount != null
      ? num(o.total_shipping_price_set.shop_money.amount)
      : (o.shipping_lines ?? []).reduce((s, l) => s + num(l.price), 0);

  // The overview sums paidTotal * conversionRateAtPayment in the store currency.
  // Shopify amounts are in the shop currency, which is the store currency.
  if (o.currency && o.currency !== store.currency) {
    console.warn(
      `[shopify-orders] ${store.shopDomain} order ${o.id} is in ${o.currency}, store currency is ${store.currency}`,
    );
  }

  return {
    storeId: store.id,
    shop: store.shopDomain,
    shopifyOrderId: orderGid(o),
    shopifyOrderNumericId: String(o.id),
    paymentMethod: o.payment_gateway_names?.filter(Boolean).join(", ") || "unknown",
    items: (o.line_items ?? []).map((li) => ({
      product_id: li.product_id ?? null,
      variant_id: li.variant_id ?? null,
      product_title: li.title ?? null,
      variant_title: li.variant_title ?? null,
      sku: li.sku ?? null,
      quantity: li.quantity ?? 1,
      price: num(li.price),
    })) as Prisma.InputJsonValue,
    shippingCost,
    shippingHandle: o.shipping_lines?.[0]?.code ?? null,
    currency: o.currency ?? store.currency,
    paidCurrency: o.presentment_currency ?? o.currency ?? store.currency,
    // A cancelled order keeps what it was placed for (Shopify zeroes its current total)
    paidTotal: num(o.cancelled_at ? o.total_price ?? o.current_total_price : o.current_total_price ?? o.total_price),
    conversionRateAtPayment: 1,
    vatAmount: num(o.cancelled_at ? o.total_tax ?? o.current_total_tax : o.current_total_tax ?? o.total_tax),
    discountCode: o.discount_codes?.[0]?.code ?? null,
    discountAmountDisplay: num(o.total_discounts),
    customerName,
    customerEmail: o.email ?? o.customer?.email ?? null,
    customerPhone: orderPhone(o, store.currency),
    ...orderPhoneColumns(orderPhone(o, store.currency)),
    createdAt: new Date(o.created_at),
  };
}

/** The AbandonedCart id this order was recovered through, if it came via a recovery link. */
export function recoveryCartId(o: ShopifyOrder): string | null {
  const attr = o.note_attributes?.find((a) => a?.name === "gc_recover")?.value;
  if (typeof attr === "string" && attr.trim()) return attr.trim();
  // Overlay links land on /?gc_recover=<id>; Shopify keeps the landing URL on the order
  const m = o.landing_site?.match(/[?&]gc_recover=([^&#]+)/);
  return m ? decodeURIComponent(m[1] ?? "") : null;
}

/**
 * Test orders (payment gateway in test mode) are not sales, so they are skipped. Every real
 * order counts, paid, pending or cancelled. SHOPIFY_INCLUDE_TEST_ORDERS=1 counts test orders
 * too, for trying the recovery flow on a dev store.
 */
export const INCLUDE_TEST_ORDERS = process.env.SHOPIFY_INCLUDE_TEST_ORDERS === "1";
const notASale = (o: ShopifyOrder) => !!o.test && !INCLUDE_TEST_ORDERS;

export type SyncResult = "created" | "updated" | "removed" | "skipped";

/**
 * Days after Onymous hands a shopper to the recovery provider in which their order still
 * counts as recovered. Covers the provider's whole flow (Teeser's Zoko flow: first message
 * about 1h after the hand-off, follow-ups at about 24h and 48h).
 */
export const ATTRIBUTION_DAYS = Number(process.env.RECOVERY_WINDOW_DAYS || 3);

type Db = Pick<typeof prisma, "$queryRaw" | "abandonedCart" | "recoveryEvent">;

/**
 * How an order is tied to recovery that Onymous started, if at all.
 *   link:    the order carries the gc_recover tag; id is null when the cart row no longer exists
 *   message: bought after Onymous handed the shopper to the provider and a message reached them.
 *            table/id name the cart or product view that was handed over (null for a hand-off
 *            restored from the provider's messages, which has no row).
 *   source:  what proved it (tag | provider delivery after the hand-off | hand-off alone, for a
 *            shop whose provider reports no message status)
 */
export type Attribution =
  | { via: "link"; table: "cart"; id: string | null; source: "tag" }
  | {
      via: "message";
      table: "cart" | "browse" | null;
      id: string | null;
      clicked: boolean;
      source: "delivery" | "handoff" | "provider";
    };

/** Last 9 digits of every phone on the order (ignores +971 / 0 prefix differences). */
function orderPhoneKeys(o: ShopifyOrder): string[] {
  const raw = [o.phone, o.customer?.phone, o.billing_address?.phone, o.shipping_address?.phone];
  const keys = raw.map((p) => (p ?? "").replace(/\D/g, "")).filter((d) => d.length >= 8).map((d) => d.slice(-9));
  return [...new Set(keys)];
}

/**
 * Only recovery Onymous started counts, the same way for every store and provider:
 * 1. link:    the order carries gc_recover (checkout opened by the recovery link). It counts
 *             even if the cart row is gone.
 * 2. message: Zoko's rule, which the provider's own conversions follow too: the provider
 *             reported a message delivered or read to the order's phone in the ATTRIBUTION_DAYS
 *             before the order (the window runs from that message, not from the hand-off), and
 *             that message belongs to a hand-off Onymous made no more than ATTRIBUTION_DAYS
 *             earlier (a flow keeps messaging for about two days after the hand-off). Failed
 *             messages never count. A shop whose provider reports no message status at all
 *             counts a hand-off in the window alone.
 * Hand-offs come from the permanent log (RecoveryEvent 'handoff') and, for history before it,
 * the rows' send columns (same SQL as onymous-dashboard lib/shopify/handoffs.ts).
 * 3. provider: Zoko itself credited the order (a 'converted' event from its flow exports,
 *             script/import-zoko-export.ts), whichever flow sent the message: the same rule as Zoko.
 * Shoppers Onymous never handed over and Zoko didn't credit don't count.
 * For a Zoko shop, orders its imported exports cover count only 1 and 3 (zokoDecides).
 * Orders placed after the last import count 2 as well, until an export covers them.
 */
export async function findAttribution(db: Db, shop: string, o: ShopifyOrder): Promise<Attribution | null> {
  return (await matchOrder(db, shop, o)).credit;
}

/**
 * credit: what the order is counted as. purchase: what closes the shopper's cart, which can be
 * a match by our own rule that is not credited, so a bought cart never shows as abandoned.
 */
async function matchOrder(db: Db, shop: string, o: ShopifyOrder) {
  const own = await findOwnAttribution(db, shop, o);
  if (own?.via === "link") return { credit: own, purchase: own };
  const provider = await providerCredit(db, shop, o);
  const credit = (await zokoDecides(db, shop, new Date(o.created_at))) ? provider : (own ?? provider);
  return { credit, purchase: own ?? provider };
}

/**
 * Whether Zoko's own figures settle this order: a Zoko shop with imported credits, for an order
 * placed no later than the newest message in those imports. Then it counts what Zoko counts, plus
 * sales through the recovery link (those hold even when the buyer used another phone number).
 * A newer order is in no export yet, so our own message rule counts it until one is imported and
 * orders are synced again.
 */
async function zokoDecides(db: Db, shop: string, orderAt: Date): Promise<boolean> {
  // Only imports write origin 'import', and only they carry 'converted'
  const rows = await db.$queryRaw<{ until: Date | null; credits: boolean | null }[]>`
    SELECT MAX(e.at) AS until, bool_or(e.event = 'converted') AS credits
    FROM stores."RecoveryEvent" e
    JOIN stores."Store" s ON s."shopDomain" = e.shop AND s."cartRecoveryProvider" = 'zoko'
    WHERE e.shop = ${shop} AND e.provider = 'zoko' AND e.origin = 'import'
      AND e.event IN ('sent', 'converted')`;
  const { until, credits } = rows[0] ?? {};
  return !!credits && !!until && orderAt <= until;
}

/** Zoko credited this order itself: count it, the way Zoko does. */
async function providerCredit(db: Db, shop: string, o: ShopifyOrder): Promise<Attribution | null> {
  const hit = await db.recoveryEvent.findFirst({
    where: { shop, provider: "zoko", event: "converted", orderId: String(o.id) },
    select: { id: true },
  });
  return hit ? { via: "message", table: null, id: null, clicked: false, source: "provider" } : null;
}

async function findOwnAttribution(db: Db, shop: string, o: ShopifyOrder): Promise<Attribution | null> {
  const cartId = recoveryCartId(o);
  if (cartId) {
    const cart = await db.abandonedCart.findFirst({ where: { id: cartId, shop }, select: { id: true } });
    return { via: "link", table: "cart", id: cart?.id ?? null, source: "tag" };
  }

  const keys = orderPhoneKeys(o).map(phoneKeyIndex);
  if (!keys.length) return null;
  const orderAt = new Date(o.created_at);
  const window = ATTRIBUTION_DAYS * 86_400_000;
  const from = new Date(orderAt.getTime() - window);
  // A hand-off can be older than the window: its flow's later messages (+1h, +25h, +49h) still count
  const earliest = new Date(orderAt.getTime() - 2 * window);

  // Status webhooks from the provider: when the shop has them, a message must have reached the phone
  const hasStatus = await db.recoveryEvent.findFirst({
    where: { shop, origin: "webhook", event: { in: ["delivered", "read"] } },
    select: { id: true },
  });

  // Hand-offs to the order's phone, up to two windows back. The latest one with a delivered
  // message after it that falls in the window (or, without status webhooks, a hand-off in the
  // window) wins.
  const rows = await db.$queryRaw<{ tbl: string; row_id: string | null; clicked: boolean; delivered: boolean; recent: boolean }[]>`
    WITH h AS (
      SELECT e."phoneIdx" AS key, e.at,
             CASE WHEN e."messageId" LIKE 'browse:%' THEN 'browse'
                  WHEN e."messageId" LIKE 'cart:%' THEN 'cart' ELSE 'backfill' END AS tbl,
             NULLIF(split_part(e."messageId", ':', 2), '') AS row_id
      FROM stores."RecoveryEvent" e
      WHERE e.shop = ${shop} AND e.event = 'handoff'
      UNION ALL
      SELECT c."phoneIdx", s.at, 'cart', c.id
      FROM stores."AbandonedCart" c
      CROSS JOIN LATERAL (VALUES (c."abandonedSentAt"), (c."lastAbandonedSentAt")) s(at)
      WHERE c.shop = ${shop} AND s.at IS NOT NULL
      UNION ALL
      SELECT v."phoneIdx", s.at, 'browse', v.id
      FROM stores."ProductView" v
      CROSS JOIN LATERAL (VALUES (v."abandonedSentAt"), (v."lastAbandonedSentAt")) s(at)
      WHERE v.shop = ${shop} AND s.at IS NOT NULL
    ), w AS (
      SELECT * FROM h WHERE key = ANY(${keys}::text[]) AND at >= ${earliest} AND at <= ${orderAt}
    )
    SELECT w.tbl, w.row_id,
           EXISTS (
             SELECT 1 FROM stores."AbandonedCart" c
             WHERE w.tbl = 'cart' AND c.id = w.row_id AND c."recoveryClickedAt" BETWEEN w.at AND ${orderAt}
           ) AS clicked,
           EXISTS (
             SELECT 1 FROM stores."RecoveryEvent" e
             WHERE e.shop = ${shop} AND e.origin = 'webhook' AND e.event IN ('delivered', 'read')
               AND e."phoneIdx" = w.key
               AND (e.template IS NULL OR e.template ~* ${RECOVERY_PATTERN})
               AND e.at >= w.at - interval '5 minutes'
               AND e.at <= w.at + ${window / 1000}::float8 * interval '1 second'
               AND e.at >= ${from} AND e.at <= ${orderAt}
           ) AS delivered,
           (w.at >= ${from}) AS recent
    FROM w
    ORDER BY delivered DESC, recent DESC, w.at DESC, (w.row_id IS NULL)
    LIMIT 1`;
  const r = rows[0];
  if (!r) return null;
  const table: "cart" | "browse" | null = r.tbl === "cart" || r.tbl === "browse" ? r.tbl : null;
  const hit = { via: "message" as const, table, id: table ? r.row_id : null, clicked: r.clicked };
  if (r.delivered) return { ...hit, source: "delivery" };
  return hasStatus || !r.recent ? null : { ...hit, source: "handoff" };
}

const CLEAR_CART_PURCHASE = {
  isPurchased: false, purchasedAt: null, purchaseAttribution: null, purchaseOrderId: null,
  purchaseTotal: null, purchaseCurrency: null, purchaseGateway: null,
} as const;

/** Undo the purchase this order recorded on a cart / product view (cancelled or no longer attributed). */
async function clearPurchaseMarks(tx: Prisma.TransactionClient, shop: string, orderNumericId: string, orderAt: Date) {
  await tx.abandonedCart.updateMany({
    where: { shop, purchaseOrderId: orderNumericId },
    data: CLEAR_CART_PURCHASE,
  });
  // ProductView has no order id; the sync set purchasedAt to the order's own time
  await tx.productView.updateMany({
    where: { shop, isPurchased: true, purchasedAt: orderAt },
    data: { isPurchased: false, purchasedAt: null },
  });
}

/**
 * Creates, updates or removes the Order row for one Shopify order, with its attribution
 * (findAttribution: 'link' | 'message' | null). Safe to call repeatedly and concurrently
 * for the same order (webhook retries, create and updated arriving together, a backfill
 * running alongside the webhook).
 */
export async function syncShopifyOrder(store: OrderStore, o: ShopifyOrder): Promise<SyncResult> {
  if (!o?.id || !o.created_at) return "skipped";
  const shopifyOrderId = orderGid(o);
  const orderNumericId = String(o.id);
  const orderAt = new Date(o.created_at);

  return prisma.$transaction(async (tx) => {
    // Order has no unique key on shopifyOrderId; serialise writers per order instead.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${store.id}:${shopifyOrderId}`}))`;
    const existing = await tx.order.findMany({
      where: { storeId: store.id, shopifyOrderId },
      select: { id: true, attribution: true },
      orderBy: { createdAt: "asc" },
    });

    // Test orders are not sales: removed, and they stop counting for their cart
    if (notASale(o)) {
      if (existing.some((e) => e.attribution)) {
        await clearPurchaseMarks(tx, store.shopDomain, orderNumericId, orderAt);
      }
      if (!existing.length) return "skipped";
      await tx.order.deleteMany({ where: { id: { in: existing.map((e) => e.id) } } });
      return "removed";
    }

    const { credit, purchase: match } = await matchOrder(tx, store.shopDomain, o);
    // No longer attributed (e.g. the window was shortened): undo the cart close it made
    if (!match && existing.some((e) => e.attribution)) {
      await clearPurchaseMarks(tx, store.shopDomain, orderNumericId, orderAt);
    }

    const data = { ...toRow(store, o), attribution: credit?.via ?? null };
    const purchase = {
      isPurchased: true,
      purchasedAt: data.createdAt,
      purchaseOrderId: orderNumericId,
      purchaseTotal: data.paidTotal,
      purchaseCurrency: data.currency,
      purchaseGateway: data.paymentMethod,
    };

    if (!match) {
      // not attributed: saved for store totals only
    } else if (match.via === "link") {
      // The order names this exact cart, so it is a recovery whatever was recorded before
      // (the storefront may have closed it as assisted/influenced without an order id).
      if (match.id) await tx.abandonedCart.updateMany({
        where: {
          id: match.id,
          NOT: { isPurchased: true, purchaseAttribution: "recovered", purchaseOrderId: orderNumericId },
        },
        data: { ...purchase, purchaseAttribution: "recovered" },
      });
    } else if (match.table === "cart" && match.id) {
      // Bought after the message without the link (onymous-app's labels): clicked earlier =
      // assisted, never clicked = influenced. Never overwrite an earlier close.
      await tx.abandonedCart.updateMany({
        where: { id: match.id, isPurchased: false },
        data: { ...purchase, purchaseAttribution: match.clicked ? "assisted" : "influenced" },
      });
    } else if (match.table === "browse" && match.id) {
      await tx.productView.updateMany({
        where: { id: match.id, isPurchased: false },
        data: { isPurchased: true, purchasedAt: data.createdAt },
      });
    }

    if (!existing.length) {
      await tx.order.create({ data: { id: crypto.randomUUID(), ...data } }); // Order.id has no DB default here
      return "created";
    }
    await tx.order.update({ where: { id: existing[0]!.id }, data });
    if (existing.length > 1) {
      await tx.order.deleteMany({ where: { id: { in: existing.slice(1).map((e) => e.id) } } });
    }
    return "updated";
  });
}

/** Registers the order webhook topics for a shop (skips ones already pointing at us). */
export async function registerOrderWebhooks(shopDomain: string, accessToken: string, baseUrl: string) {
  const address = `${baseUrl.replace(/\/$/, "")}${ORDER_WEBHOOK_PATH}`;
  const api = `https://${shopDomain}/admin/api/${SHOPIFY_API_VERSION}/webhooks.json`;
  const headers = { "X-Shopify-Access-Token": accessToken, "Content-Type": "application/json" };

  const res = await fetch(api, { headers });
  if (!res.ok) throw new Error(`list webhooks: ${res.status} ${await res.text()}`);
  const { webhooks = [] } = (await res.json()) as { webhooks?: { topic: string; address: string }[] };
  const have = new Set(webhooks.filter((w) => w.address === address).map((w) => w.topic));

  const added: string[] = [];
  const failed: string[] = [];
  for (const topic of ORDER_WEBHOOK_TOPICS) {
    if (have.has(topic)) continue;
    const r = await fetch(api, {
      method: "POST",
      headers,
      body: JSON.stringify({ webhook: { topic, address, format: "json" } }),
    });
    if (r.ok) added.push(topic);
    else failed.push(`${topic}: ${r.status} ${await r.text()}`);
  }
  return { address, added, existing: [...have], failed };
}
