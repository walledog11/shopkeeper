import { optionalString } from "./shopify/validation.js";
import { APPROVAL_LINE_ITEM_CHANGES, type ApprovalLineItem } from "./tools/registry/types.js";

/**
 * How an approval card names what a write will do, from the approval facts the
 * planner bound from Shopify: the items a line-item write targets, the refund a
 * cancellation or a full refund makes, and who a gift card goes to. Both the
 * dashboard and the phone card render through here, so the two cannot describe
 * one proposal differently. A proposal without bound facts renders as it did before.
 */

function isApprovalLineItem(value: unknown): value is ApprovalLineItem {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return typeof item.name === "string"
    && item.name.trim().length > 0
    && typeof item.quantity === "number"
    && typeof item.change === "string"
    && (APPROVAL_LINE_ITEM_CHANGES as readonly string[]).includes(item.change);
}

function approvalLineItems(input: unknown): ApprovalLineItem[] {
  if (!input || typeof input !== "object") return [];
  const items = (input as { approval_line_items?: unknown }).approval_line_items;
  return Array.isArray(items) ? items.filter(isApprovalLineItem) : [];
}

function listItems(items: readonly ApprovalLineItem[]): string {
  return items.map((item) => `${item.quantity}x ${item.name.trim()}`).join(", ");
}

/** An amount as the card shows it: "$8.50", or "EUR 8.50" when it is quoted in another currency. */
function formatQuote(amount: unknown, rawCurrency: unknown): string | null {
  if (typeof amount !== "string" && typeof amount !== "number") return null;
  const normalized = String(amount).replace(/^\$/, "").trim();
  if (!normalized) return null;
  const currency = typeof rawCurrency === "string" ? rawCurrency.trim().toUpperCase() : "";
  return `${currency && currency !== "USD" ? `${currency} ` : "$"}${normalized}`;
}

/** The order a write targets as the card names it ("order #1048"), when the runtime bound it. */
export function approvalOrder(input: unknown): string | null {
  const name = (input as { approval_order_name?: unknown } | null)?.approval_order_name;
  return typeof name === "string" && name.trim() ? `order ${name.trim()}` : null;
}

/** A partial refund's or cancellation's Shopify quote as the card shows it: "$8.50", or "EUR 8.50". */
export function formatApprovalQuote(input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  const { approval_amount: amount, approval_currency: currency } = input as Record<string, unknown>;
  return formatQuote(amount, currency);
}

/**
 * A refund's goods that Shopify says haven't all gone out, as the card names
 * them: a refund doesn't stop them shipping. Nothing once they have shipped,
 * or when the quote bound no status.
 */
function unshipped(input: unknown): string {
  switch ((input as { approval_shipping_status?: unknown } | null)?.approval_shipping_status) {
    case "not_shipped_yet": return ", which hasn't shipped";
    case "partially_shipped": return ", which has only partly shipped";
    default: return "";
  }
}

/**
 * The step as one sentence naming its items, e.g. "Refund $8.50 for 1x Linen
 * Napkin - Special", or a full refund's quote: "Refund CAD 48.65 for the whole
 * order (costs you $34.90)". Null when the proposal carries nothing bound.
 */
export function lineItemWriteSentence(tool: string, input: unknown): string | null {
  const items = approvalLineItems(input);
  const of = (change: ApprovalLineItem["change"]) => listItems(items.filter((item) => item.change === change));
  switch (tool) {
    case "create_refund": {
      // A full refund carries Shopify's quote as `amount` and `currency`, in the
      // currency the customer was charged. What it costs the shop is named only
      // when the two differ.
      const fields = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
      const quote = formatQuote(fields.amount, fields.currency);
      if (!quote) return null;
      const cost = formatQuote(fields.approval_shop_amount, null);
      const order = approvalOrder(input);
      return `Refund ${quote} for the whole ${order ? `of ${order}` : "order"}${cost ? ` (costs you ${cost})` : ""}${unshipped(input)}`;
    }
    case "create_partial_refund": {
      const refunded = of("refund");
      if (!refunded) return null;
      const quote = formatApprovalQuote(input);
      const order = approvalOrder(input);
      const on = order ? ` on ${order}` : "";
      return `${quote ? `Refund ${quote} for ${refunded}` : `Refund ${refunded}`}${on}${unshipped(input)}`;
    }
    case "cancel_order": {
      const quote = formatApprovalQuote(input);
      if (!quote) return null;
      const amount = (input as { approval_amount?: unknown }).approval_amount;
      const order = approvalOrder(input) ?? "the order";
      return Number(amount) === 0
        ? `Cancel ${order} (nothing to refund)`
        : `Cancel ${order} and refund ${quote}`;
    }
    case "create_gift_card": {
      // Who the card goes to as Shopify names them, and where Shopify emails
      // the code once the card exists.
      const fields = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
      const name = optionalString(fields.approval_customer_name);
      const email = optionalString(fields.approval_customer_email);
      const quote = formatQuote(fields.amount, fields.approval_currency);
      if ((!name && !email) || !quote) return null;
      const days = fields.expires_in_days;
      const expiry = typeof days === "number" ? `, expiring in ${days} day${days === 1 ? "" : "s"}` : "";
      const card = `Create a ${quote} gift card${name ? ` for ${name}` : ""}${expiry}`;
      return email ? `${card}${expiry ? "," : ""} and email the code to ${email}` : card;
    }
    case "create_return": {
      const returned = of("return");
      return returned ? `Open a return for ${returned}` : null;
    }
    case "create_exchange": {
      const returned = of("return");
      const replacement = of("replacement");
      return returned && replacement ? `Exchange ${returned} for ${replacement}` : null;
    }
    case "edit_shopify_order": {
      const removed = of("remove");
      const added = of("add");
      if (removed && added) return `Swap ${removed} for ${added} on the order`;
      if (removed) return `Remove ${removed} from the order`;
      if (added) return `Add ${added} to the order`;
      return null;
    }
    default:
      return null;
  }
}
