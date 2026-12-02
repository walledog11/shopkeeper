import type { ShopifyContext } from "./shopify/client.js";
import { quoteCancellationForApproval } from "./shopify/order-cancellation.js";
import { quotePartialRefundForApproval } from "./shopify/partial-refunds.js";
import { quoteFullRefundForApproval } from "./shopify/refunds.js";
import type {
  CancelOrderInput,
  CreatePartialRefundInput,
  CreateRefundInput,
} from "./tools/registry/index.js";

/**
 * A write's input with Shopify's price bound in for approval, so the merchant
 * approves an amount rather than "refund the payment": the whole refundable
 * balance for a full refund, the named items for a partial one, what cancelling
 * returns. Null for a write Shopify does not price. Throws what the quote throws:
 * a `ShopifyInputError` when the order can't be priced as it stands.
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
    default:
      return null;
  }
}
