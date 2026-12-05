import type { ShopifyContext } from "./shopify/client.js";
import { quoteGiftCardForApproval } from "./shopify/gift-cards.js";
import { quoteCancellationForApproval } from "./shopify/order-cancellation.js";
import { quotePartialRefundForApproval } from "./shopify/partial-refunds.js";
import { quoteFullRefundForApproval } from "./shopify/refunds.js";
import type {
  CancelOrderInput,
  CreateGiftCardInput,
  CreatePartialRefundInput,
  CreateRefundInput,
} from "./tools/registry/index.js";

/**
 * A write's input with Shopify's price bound in for approval, so the merchant
 * approves an amount rather than "refund the payment": the whole refundable
 * balance for a full refund, the named items for a partial one, what cancelling
 * returns. A gift card binds who Shopify sends it to and the shop's currency.
 * Null for a write with nothing to bind. Throws what the quote throws: a
 * `ShopifyInputError` when the order can't be priced as it stands, or the
 * card's customer isn't in Shopify.
 */
export async function quoteWriteForApproval(
  name: string,
  parsed: unknown,
  shopify: ShopifyContext,
): Promise<Record<string, unknown> | null> {
  switch (name) {
    case "create_refund":
      return { ...await quoteFullRefundForApproval(parsed as CreateRefundInput, shopify) };
    case "cancel_order":
      return { ...await quoteCancellationForApproval(parsed as CancelOrderInput, shopify) };
    case "create_partial_refund":
      return { ...await quotePartialRefundForApproval(parsed as CreatePartialRefundInput, shopify) };
    case "create_gift_card":
      return { ...await quoteGiftCardForApproval(parsed as CreateGiftCardInput, shopify) };
    default:
      return null;
  }
}
