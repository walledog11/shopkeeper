import { describe, expect, it } from "vitest";
import { resolveAgentSettings } from "../settings.js";
import { shopifyGraphql } from "./client.js";
import { createFlashSale, endFlashSale, listFlashSales } from "./flash-sales.js";
import { createGiftCard } from "./gift-cards.js";
import { updateShopifyOrderAddress } from "./order-address.js";
import { cancelOrder, quoteCancellationForApproval } from "./order-cancellation.js";
import { fetchShopifyOrder } from "./order-reads.js";
import { createPartialRefund, quotePartialRefundForApproval } from "./partial-refunds.js";
import { searchShopifyProducts } from "./products.js";
import { createRefund, quoteFullRefundForApproval } from "./refunds.js";
import { handleShopifySimulatorRest, SHOPIFY_SIMULATOR_DOMAIN, SHOPIFY_SIMULATOR_TOKEN } from "./simulator-store.js";
import { setVariantPrices } from "./variant-pricing.js";

const demo = () => ({ shop: SHOPIFY_SIMULATOR_DOMAIN, accessToken: SHOPIFY_SIMULATOR_TOKEN });

describe("Shopify simulator store", () => {
  it("recognizes workspace-specific simulator domains without reaching Shopify", () => {
    const response = handleShopifySimulatorRest({ shop: "demo-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa.shopkeeper.test" }, "policies.json");
    expect(response).not.toBeNull();
    expect(handleShopifySimulatorRest({ shop: "demo-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa.shopkeeper.test" }, "orders.json")?.ok).toBe(true);
  });

  // The interceptor sits in front of every Shopify REST call, so a real shop has to fall through.
  it("does not intercept a real Shopify shop", () => {
    expect(handleShopifySimulatorRest({ shop: "example.myshopify.com" }, "orders.json")).toBeNull();
  });
});

// Every write goes through GraphQL, which the demo store used to answer with a
// 404, so each of these failed there before it was taught them.
describe("the demo store carries out the agent's writes", () => {
  it("refunds the amount the approval quoted, once", async () => {
    const ctx = demo();
    const approved = await quoteFullRefundForApproval({ order_id: "6000001042", reason: "Arrived torn" }, ctx);
    expect(approved).toMatchObject({ amount: "248.00", currency: "USD" });

    expect(await createRefund(approved, ctx)).toMatchObject({ status: "ok", refundedCents: 24800 });
    expect(await fetchShopifyOrder(ctx, "6000001042")).toMatchObject({
      financial_status: "refunded",
      refunds: [{ transactions: [{ amount: "248.00", status: "success" }] }],
    });
    expect(await createRefund(approved, ctx)).toMatchObject({ status: "policy_block" });
  });

  it("refunds the named items at what they sold for", async () => {
    const ctx = { ...demo(), reserveCompensation: async () => ({ kind: "reserved" as const }) };
    const approved = await quotePartialRefundForApproval(
      { order_id: "6000001084", items: [{ line_item_id: "14", quantity: 1 }], reason: "Wrong color" },
      ctx,
    );
    expect(approved).toMatchObject({ approval_amount: "30.00", approval_currency: "USD" });

    expect(await createPartialRefund(approved, ctx, resolveAgentSettings(null))).toMatchObject({ status: "ok" });
    expect(await fetchShopifyOrder(ctx, "6000001084")).toMatchObject({ financial_status: "partially_refunded" });
  });

  it("cancels an unshipped order and returns what was paid", async () => {
    const ctx = demo();
    const approved = await quoteCancellationForApproval({ order_id: "6000001051", reason: "customer" }, ctx);
    expect(approved).toMatchObject({ approval_amount: "128.00", approval_currency: "USD" });

    const result = await cancelOrder(approved, ctx);
    expect(result.status).toBe("ok");
    expect(result.message).toContain("Refunded 128.00 USD");
    expect(await fetchShopifyOrder(ctx, "6000001051")).toMatchObject({ financial_status: "refunded", cancel_reason: "customer" });
  });

  it("runs a sale on the catalog or on found variants, lists it and ends it", async () => {
    const ctx = demo();
    const catalog = await createFlashSale(
      { discount_percentage: 20, duration_hours: 48, applies_to: "entire_catalog", name: "Weekend Sale" },
      ctx,
    );
    expect(catalog.status).toBe("ok");

    const found = await searchShopifyProducts({ query: "king duvet" }, ctx);
    const [duvet] = JSON.parse(found.message) as { variants: { variant_id: string; title: string }[] }[];
    const king = duvet!.variants.find((variant) => variant.title === "King / Natural")!;
    const variants = await createFlashSale(
      { discount_percentage: 15, duration_hours: 24, applies_to: "variants", variant_ids: [king.variant_id] },
      ctx,
    );
    expect(variants.status).toBe("ok");

    const running = await listFlashSales(ctx);
    expect(running.map((sale) => sale.title)).toEqual(["15% off", "Weekend Sale"]);
    for (const sale of running) {
      expect(await endFlashSale({ flash_sale_id: sale.id }, ctx)).toMatchObject({ status: "ok" });
    }
    expect(await listFlashSales(ctx)).toEqual([]);
  });

  it("changes a variant's price", async () => {
    const ctx = demo();
    const result = await setVariantPrices({ prices: [{ variant_id: "7051", price: 92 }] }, ctx);
    expect(result.status).toBe("ok");
    const [throw_] = JSON.parse((await searchShopifyProducts({ query: "clay throw" }, ctx)).message) as {
      variants: { variant_id: string; price: string }[];
    }[];
    expect(throw_!.variants.find((variant) => variant.variant_id === "7051")?.price).toBe("92.00");
  });

  it("issues a gift card to the customer", async () => {
    const result = await createGiftCard({ amount: "25.00", customer_id: "1002", reason: "Late delivery" }, demo());
    expect(result).toMatchObject({ status: "ok", spentCents: 2500 });
  });

  it("changes an unshipped order's shipping address", async () => {
    const ctx = demo();
    const result = await updateShopifyOrderAddress({
      order_id: "6000001033",
      customer_id: "1003",
      address1: "77 W Wacker Drive",
      city: "Chicago",
      province: "IL",
      zip: "60601",
      country: "United States",
    }, ctx);
    expect(result.status).toBe("ok");
    expect((await fetchShopifyOrder(ctx, "6000001033"))?.shipping_address).toMatchObject({ address1: "77 W Wacker Drive", zip: "60601" });
  });

  it("refuses an operation it can't run before anything happens, and says so", async () => {
    await expect(shopifyGraphql(demo(), "mutation returnCreate($input: ReturnInput!) { returnCreate(returnInput: $input) { userErrors { message } } }", {}))
      .rejects.toMatchObject({ rejectedBeforeExecution: true, payload: expect.stringContaining("The demo store can't run returnCreate") });
  });
});
