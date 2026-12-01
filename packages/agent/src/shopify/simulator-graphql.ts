import {
  SHOPIFY_SIMULATOR_DOMAIN,
  isShopifySimulatorContext,
  nextSimulatorId,
  simulatorCountryCode,
  simulatorState,
  type SimulatorDiscount,
  type SimulatorGiftCard,
  type SimulatorLineItem,
  type SimulatorOrder,
  type SimulatorProduct,
  type SimulatorRefund,
  type SimulatorShippingAddress,
} from "./simulator-store.js";
import { centsToMoney, moneyToCents } from "./validation.js";

// The demo store's answers to the Admin GraphQL documents the agent sends,
// keyed by operation name. Each answer carries the fields its document selects
// and changes the records the demo store's reads return, so a refund shows on
// the order and a sale shows among the running sales. A document with no answer
// here is refused before it runs, as Shopify refuses a document it cannot
// execute, with a message saying the demo store can't do it, so nothing is
// reported as done that wasn't.

type Variables = Record<string, unknown>;

const ANSWERS: Record<string, (variables: Variables) => unknown> = {
  ShopkeeperRefundCalculation: suggestRefund,
  RefundShopMoney: suggestRefund,
  CreateRefund: createRefund,
  partialRefundCreate: createRefund,
  ShopkeeperOrderSettlement: orderSettlement,
  ShopkeeperOrderCancel: cancelOrder,
  ShopkeeperJob: (variables) => ({ job: { id: variables.id, done: true } }),
  ShopkeeperOrderShippingAddressUpdate: updateShippingAddress,
  productSearch: searchProducts,
  inventoryStatus: searchProducts,
  variantPrices: variantNodes,
  variantProducts: variantNodes,
  variantPriceUpdate: updateVariantPrices,
  flashSaleCreate: createSale,
  flashSales: listSales,
  flashSaleById: (variables) => {
    const sale = findSale(variables.id);
    return { automaticDiscountNode: sale ? saleNode(sale) : null };
  },
  flashSaleEnd: endSale,
  giftCardCreate: createGiftCard,
  ShopkeeperGiftCardReceipt: findGiftCards,
};

const GATEWAY = "shopify_payments";

export function handleShopifySimulatorGraphql(
  ctx: { shop: string; accessToken?: string },
  body: { query: string; variables: Variables },
): unknown {
  if (!isShopifySimulatorContext(ctx)) return null;
  const operation = /^\s*(?:query|mutation)\s+(\w+)/.exec(body.query)?.[1];
  const answer = operation ? ANSWERS[operation] : undefined;
  if (!answer) {
    return {
      errors: [{
        message: `The demo store can't run ${operation ?? "this request"}, so nothing changed.`,
        extensions: { code: "DEMO_STORE_UNSUPPORTED" },
      }],
    };
  }
  return { data: answer(body.variables ?? {}) };
}

function gid(resource: string, id: number): string {
  return `gid://shopify/${resource}/${id}`;
}

function idOf(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const tail = String(value).split("?")[0]!.split("/").pop() ?? "";
  return /^\d+$/.test(tail) ? Number(tail) : null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function fields(value: unknown): Variables {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Variables : {};
}

function entries(value: unknown): Variables[] {
  return Array.isArray(value) ? value.map(fields) : [];
}

function userError(message: string, field: string[], code?: string) {
  return { field, message, ...(code ? { code } : {}) };
}

function money(cents: number, currencyCode: string) {
  return { amount: centsToMoney(cents), currencyCode };
}

// ── Orders, refunds and cancellations ───────────────────────────────────────

function findOrder(value: unknown): SimulatorOrder | undefined {
  const id = idOf(value);
  return simulatorState().orders.find((order) => order.id === id);
}

/** What the customer has paid and not yet been refunded. */
function balanceCents(order: SimulatorOrder): number {
  const refunded = order.refunds
    .flatMap((refund) => refund.transactions)
    .reduce((sum, transaction) => sum + moneyToCents(transaction.amount), 0);
  return moneyToCents(order.captured) - refunded;
}

/** The order's payment, which every refund returns money against. */
function saleTransactionId(order: SimulatorOrder): number {
  return order.id * 10 + 1;
}

interface RefundLine {
  item: SimulatorLineItem;
  quantity: number;
}

function unitsLeft(order: SimulatorOrder): RefundLine[] {
  return order.line_items
    .filter((item) => item.current_quantity > 0)
    .map((item) => ({ item, quantity: item.current_quantity }));
}

/** The lines a refund names, or an error naming the first one the order can't refund. */
function namedLines(order: SimulatorOrder, value: unknown): RefundLine[] | string {
  const lines: RefundLine[] = [];
  for (const entry of entries(value)) {
    const item = order.line_items.find((row) => row.id === idOf(entry.lineItemId));
    const quantity = Number(entry.quantity);
    if (!item) return "Line item does not exist on this order";
    if (!Number.isInteger(quantity) || quantity <= 0 || quantity > item.current_quantity) {
      return `Quantity for ${item.title} must be between 1 and ${item.current_quantity}`;
    }
    lines.push({ item, quantity });
  }
  return lines;
}

// What Shopify would refund: every unit still on the order when the whole
// order is asked for, otherwise the named units at what they sold for, and
// never more than the customer has paid and not been refunded.
function suggestRefund(variables: Variables) {
  const order = findOrder(variables.id);
  if (!order) return { order: null };
  const full = variables.suggestFullRefund === true;
  const named = full ? unitsLeft(order) : namedLines(order, variables.refundLineItems);
  const lines = typeof named === "string" ? [] : named;
  const linesCents = lines.reduce((sum, line) => sum + moneyToCents(line.item.price) * line.quantity, 0);
  const cents = Math.max(0, Math.min(full ? balanceCents(order) : linesCents, balanceCents(order)));
  return {
    order: {
      suggestedRefund: {
        amountSet: { presentmentMoney: money(cents, order.currency), shopMoney: money(cents, order.currency) },
        refundLineItems: lines.map((line) => ({ lineItem: { id: gid("LineItem", line.item.id) }, quantity: line.quantity })),
        suggestedTransactions: cents > 0
          ? [{
              amountSet: { presentmentMoney: money(cents, order.currency) },
              gateway: GATEWAY,
              parentTransaction: { id: gid("OrderTransaction", saleTransactionId(order)) },
            }]
          : [],
      },
    },
  };
}

function applyRefund(order: SimulatorOrder, refund: SimulatorRefund, lines: RefundLine[]): void {
  order.refunds.push(refund);
  for (const line of lines) line.item.current_quantity -= line.quantity;
  if (refund.transactions.length === 0) return;
  const refundedCents = moneyToCents(order.captured) - balanceCents(order);
  order.current_total_price = centsToMoney(Math.max(0, moneyToCents(order.total_price) - refundedCents));
  order.financial_status = balanceCents(order) <= 0 ? "refunded" : "partially_refunded";
}

function refundNode(refund: SimulatorRefund) {
  const amount = centsToMoney(refund.transactions.reduce((sum, transaction) => sum + moneyToCents(transaction.amount), 0));
  return {
    id: gid("Refund", refund.id),
    totalRefundedSet: { presentmentMoney: { amount }, shopMoney: { amount } },
    transactions: {
      nodes: refund.transactions.map((transaction) => ({
        id: gid("OrderTransaction", transaction.id),
        status: "SUCCESS",
        amountSet: { presentmentMoney: { amount: transaction.amount } },
      })),
    },
  };
}

function createRefund(variables: Variables) {
  const input = fields(variables.input);
  const refuse = (message: string, field: string[]) => ({
    refundCreate: { refund: null, userErrors: [userError(message, field)] },
  });
  const order = findOrder(input.orderId);
  if (!order) return refuse("Order does not exist", ["orderId"]);

  // Shopify's @idempotent: the same key returns the refund it already made.
  const key = text(variables.idempotencyKey) || null;
  const repeat = key ? order.refunds.find((refund) => refund.idempotency_key === key) : undefined;
  if (repeat) return { refundCreate: { refund: refundNode(repeat), userErrors: [] } };

  const lines = namedLines(order, input.refundLineItems);
  if (typeof lines === "string") return refuse(lines, ["refundLineItems"]);
  const transactions = entries(input.transactions).map((entry) => ({
    gateway: text(entry.gateway) || GATEWAY,
    cents: moneyToCents(text(entry.amount)),
  }));
  const cents = transactions.reduce((sum, entry) => sum + entry.cents, 0);
  if (cents > balanceCents(order)) {
    return refuse(
      `Refund amount ${centsToMoney(cents)} is more than the ${centsToMoney(balanceCents(order))} left to refund`,
      ["transactions"],
    );
  }

  const refund: SimulatorRefund = {
    id: nextSimulatorId(),
    created_at: new Date().toISOString(),
    note: text(input.note),
    idempotency_key: key,
    refund_line_items: lines.map((line) => ({ line_item_id: line.item.id, quantity: line.quantity })),
    transactions: transactions
      .filter((entry) => entry.cents > 0)
      .map((entry) => ({ id: nextSimulatorId(), gateway: entry.gateway, amount: centsToMoney(entry.cents) })),
  };
  applyRefund(order, refund, lines);
  return { refundCreate: { refund: refundNode(refund), userErrors: [] } };
}

const DISPLAY_FULFILLMENT: Record<string, string> = { fulfilled: "FULFILLED", partial: "PARTIALLY_FULFILLED" };

function orderSettlement(variables: Variables) {
  const order = findOrder(variables.id);
  if (!order) return { order: null };
  return {
    order: {
      legacyResourceId: String(order.id),
      name: order.name,
      currencyCode: order.currency,
      cancelledAt: order.cancelled_at,
      cancelReason: order.cancel_reason?.toUpperCase() ?? null,
      displayFinancialStatus: order.financial_status.toUpperCase(),
      displayFulfillmentStatus: DISPLAY_FULFILLMENT[order.fulfillment_status ?? ""] ?? "UNFULFILLED",
      refunds: order.refunds.map((refund) => ({
        id: gid("Refund", refund.id),
        transactions: {
          nodes: refund.transactions.map((transaction) => ({
            kind: "REFUND",
            status: "SUCCESS",
            gateway: transaction.gateway,
            amountSet: { presentmentMoney: money(moneyToCents(transaction.amount), order.currency) },
          })),
        },
      })),
    },
  };
}

// Cancelling finishes at once here. Refunding to the original payment returns
// the whole balance the customer paid; an authorization is voided instead.
function cancelOrder(variables: Variables) {
  const refuse = (message: string) => ({
    orderCancel: { job: null, orderCancelUserErrors: [userError(message, ["orderId"])] },
  });
  const order = findOrder(variables.orderId);
  if (!order) return refuse("Order does not exist");
  if (order.cancelled_at) return refuse("Order has already been cancelled");
  if (order.fulfillment_status) return refuse("Order has fulfilled items and can't be cancelled");

  const now = new Date().toISOString();
  order.cancelled_at = now;
  order.cancel_reason = text(variables.reason).toLowerCase() || "other";
  const balance = balanceCents(order);
  if (fields(variables.refundMethod).originalPaymentMethodsRefund === true && balance > 0) {
    const lines = unitsLeft(order);
    applyRefund(order, {
      id: nextSimulatorId(),
      created_at: now,
      note: "",
      idempotency_key: null,
      refund_line_items: lines.map((line) => ({ line_item_id: line.item.id, quantity: line.quantity })),
      transactions: [{ id: nextSimulatorId(), gateway: GATEWAY, amount: centsToMoney(balance) }],
    }, lines);
  } else if (order.financial_status === "authorized") {
    order.financial_status = "voided";
  }
  return { orderCancel: { job: { id: gid("Job", nextSimulatorId()), done: true }, orderCancelUserErrors: [] } };
}

function shippingAddressNode(address: SimulatorShippingAddress | null) {
  return address
    ? {
        firstName: address.first_name,
        lastName: address.last_name,
        address1: address.address1,
        address2: address.address2,
        city: address.city,
        province: address.province,
        provinceCode: address.province_code,
        zip: address.zip,
        country: address.country,
        countryCodeV2: address.country_code,
      }
    : null;
}

function updateShippingAddress(variables: Variables) {
  const input = fields(variables.input);
  const order = findOrder(input.id);
  if (!order) return { orderUpdate: { order: null, userErrors: [userError("Order does not exist", ["id"])] } };

  const next = fields(input.shippingAddress);
  const current = order.shipping_address;
  const pick = (key: string, kept: string | null | undefined): string => (
    typeof next[key] === "string" ? next[key] as string : kept ?? ""
  );
  const province = pick("province", current?.province);
  const country = pick("country", current?.country);
  order.shipping_address = {
    first_name: pick("firstName", current?.first_name),
    last_name: pick("lastName", current?.last_name),
    address1: pick("address1", current?.address1),
    address2: typeof next.address2 === "string" ? next.address2 : current?.address2 ?? null,
    city: pick("city", current?.city),
    province,
    province_code: /^[A-Z]{2}$/.test(province) ? province : current?.province === province ? current.province_code : null,
    zip: pick("zip", current?.zip),
    country,
    country_code: simulatorCountryCode(country),
    country_name: country,
  };
  return {
    orderUpdate: {
      order: { legacyResourceId: String(order.id), name: order.name, shippingAddress: shippingAddressNode(order.shipping_address) },
      userErrors: [],
    },
  };
}

// ── Products and prices ─────────────────────────────────────────────────────

function productNode(product: SimulatorProduct) {
  return {
    id: gid("Product", product.id),
    title: product.title,
    status: "ACTIVE",
    onlineStoreUrl: `https://${SHOPIFY_SIMULATOR_DOMAIN}/products/${product.handle}`,
    totalInventory: product.variants.reduce((sum, variant) => sum + variant.inventory_quantity, 0),
    tracksInventory: true,
    variants: {
      nodes: product.variants.map((variant) => ({
        id: gid("ProductVariant", variant.id),
        title: variant.title,
        sku: variant.sku,
        price: variant.price,
        inventoryQuantity: variant.inventory_quantity,
        inventoryPolicy: "DENY",
      })),
    },
  };
}

// Every search term has to appear in the product's title or one of its
// variants' titles or SKUs. A storefront search arrives wrapped in its
// publication filter, and every product here is published.
function searchProducts(variables: Variables) {
  const query = text(variables.query).replace(/^status:active AND published_status:published AND \((.*)\)$/, "$1");
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = simulatorState().products.filter((product) => {
    const searchable = [product.title, ...product.variants.flatMap((variant) => [variant.title, variant.sku])]
      .join(" ")
      .toLowerCase();
    return terms.every((term) => searchable.includes(term));
  });
  return { products: { nodes: matches.slice(0, Number(variables.first) || 10).map(productNode) } };
}

function findVariant(value: unknown) {
  const id = idOf(value);
  for (const product of simulatorState().products) {
    const variant = product.variants.find((row) => row.id === id);
    if (variant) return { product, variant };
  }
  return null;
}

function variantNodes(variables: Variables) {
  const ids = Array.isArray(variables.ids) ? variables.ids : [];
  return {
    shop: { currencyCode: "USD" },
    nodes: ids.map((id) => {
      const found = findVariant(id);
      return found
        ? {
            id: gid("ProductVariant", found.variant.id),
            title: found.variant.title,
            price: found.variant.price,
            inventoryQuantity: found.variant.inventory_quantity,
            product: { id: gid("Product", found.product.id), title: found.product.title },
          }
        : null;
    }),
  };
}

function updateVariantPrices(variables: Variables) {
  const refuse = (errors: ReturnType<typeof userError>[]) => ({
    productVariantsBulkUpdate: { productVariants: null, userErrors: errors },
  });
  const product = simulatorState().products.find((row) => row.id === idOf(variables.productId));
  if (!product) return refuse([userError("Product does not exist", ["productId"])]);

  const changes = entries(variables.variants).map((entry) => ({
    variant: product.variants.find((row) => row.id === idOf(entry.id)),
    price: text(entry.price),
  }));
  const errors = changes.flatMap((change, index) => {
    if (!change.variant) return [userError("Product variant does not exist", ["variants", String(index), "id"])];
    if (!/^\d+(\.\d{1,2})?$/.test(change.price)) return [userError("Price is invalid", ["variants", String(index), "price"])];
    return [];
  });
  if (errors.length > 0) return refuse(errors);

  for (const change of changes) change.variant!.price = centsToMoney(moneyToCents(change.price));
  return {
    productVariantsBulkUpdate: {
      productVariants: changes.map((change) => ({ id: gid("ProductVariant", change.variant!.id), price: change.variant!.price })),
      userErrors: [],
    },
  };
}

// ── Sales ───────────────────────────────────────────────────────────────────

function saleStatus(sale: SimulatorDiscount): string {
  const now = Date.now();
  if (now < Date.parse(sale.starts_at)) return "SCHEDULED";
  return now < Date.parse(sale.ends_at) ? "ACTIVE" : "EXPIRED";
}

function saleNode(sale: SimulatorDiscount) {
  return {
    id: gid("DiscountAutomaticNode", sale.id),
    automaticDiscount: {
      title: sale.title,
      status: saleStatus(sale),
      startsAt: sale.starts_at,
      endsAt: sale.ends_at,
      customerGets: {
        value: { percentage: sale.percentage },
        items: sale.variant_ids === null
          ? { allItems: true }
          : { productVariants: { nodes: sale.variant_ids.map((id) => ({ id: gid("ProductVariant", id) })) } },
      },
    },
  };
}

function findSale(value: unknown): SimulatorDiscount | undefined {
  const id = idOf(value);
  return simulatorState().discounts.find((sale) => sale.id === id);
}

function createSale(variables: Variables) {
  const input = fields(variables.automaticBasicDiscount);
  const gets = fields(input.customerGets);
  const items = fields(gets.items);
  const refuse = (message: string, field: string) => ({
    discountAutomaticBasicCreate: {
      automaticDiscountNode: null,
      userErrors: [userError(message, ["automaticBasicDiscount", field])],
    },
  });

  const title = text(input.title).trim();
  const percentage = Number(fields(gets.value).percentage);
  const startsAt = Date.parse(text(input.startsAt));
  const endsAt = Date.parse(text(input.endsAt));
  if (!title) return refuse("Title can't be blank", "title");
  if (!(percentage > 0 && percentage <= 1)) return refuse("Percentage must be greater than 0 and at most 1", "customerGets");
  if (!Number.isFinite(startsAt) || !(endsAt > startsAt)) return refuse("End date must be after the start date", "endsAt");

  let variantIds: number[] | null = null;
  if (items.all !== true) {
    const named = fields(items.products).productVariantsToAdd;
    variantIds = (Array.isArray(named) ? named : []).map(idOf).filter((id): id is number => id !== null);
    if (variantIds.length === 0 || variantIds.some((id) => !findVariant(id))) {
      return refuse("Product variants are invalid", "customerGets");
    }
  }

  const sale: SimulatorDiscount = {
    id: nextSimulatorId(),
    title,
    starts_at: text(input.startsAt),
    ends_at: text(input.endsAt),
    percentage,
    variant_ids: variantIds,
  };
  simulatorState().discounts.push(sale);
  return { discountAutomaticBasicCreate: { automaticDiscountNode: saleNode(sale), userErrors: [] } };
}

function listSales(variables: Variables) {
  const newestFirst = [...simulatorState().discounts].reverse();
  return { automaticDiscountNodes: { nodes: newestFirst.slice(0, Number(variables.first) || 25).map(saleNode) } };
}

function endSale(variables: Variables) {
  const sale = findSale(variables.id);
  if (!sale) {
    return {
      discountAutomaticDelete: {
        deletedAutomaticDiscountId: null,
        userErrors: [userError("Discount does not exist", ["id"])],
      },
    };
  }
  const discounts = simulatorState().discounts;
  discounts.splice(discounts.indexOf(sale), 1);
  return { discountAutomaticDelete: { deletedAutomaticDiscountId: gid("DiscountAutomaticNode", sale.id), userErrors: [] } };
}

// ── Gift cards ──────────────────────────────────────────────────────────────

function giftCardNode(card: SimulatorGiftCard) {
  return {
    id: gid("GiftCard", card.id),
    expiresOn: card.expires_on,
    note: card.note,
    initialValue: money(moneyToCents(card.initial_value), "USD"),
    customer: card.customer_id === null ? null : { id: gid("Customer", card.customer_id) },
    lastCharacters: card.code.slice(-4),
  };
}

function createGiftCard(variables: Variables) {
  const input = fields(variables.input);
  const refuse = (message: string, field: string, code?: string) => ({
    giftCardCreate: { giftCardCode: null, giftCard: null, userErrors: [userError(message, ["input", field], code)] },
  });
  const state = simulatorState();
  const id = nextSimulatorId();
  const code = text(input.code) || `DEMO${id}`;
  const cents = moneyToCents(text(input.initialValue));
  const customerId = input.customerId === undefined ? null : idOf(input.customerId);
  if (cents <= 0) return refuse("Initial value must be greater than 0", "initialValue");
  if (state.giftCards.some((card) => card.code.toLowerCase() === code.toLowerCase())) {
    return refuse("Code has already been taken", "code", "TAKEN");
  }
  if (customerId !== null && !state.customers.some((row) => row.id === customerId)) {
    return refuse("Customer does not exist", "customerId");
  }

  const card: SimulatorGiftCard = {
    id,
    code,
    note: text(input.note) || null,
    initial_value: centsToMoney(cents),
    customer_id: customerId,
    expires_on: text(input.expiresOn) || null,
  };
  state.giftCards.push(card);
  return { giftCardCreate: { giftCardCode: card.code, giftCard: giftCardNode(card), userErrors: [] } };
}

function findGiftCards(variables: Variables) {
  const code = text(variables.query).replace(/^code:/, "").toLowerCase();
  const matches = simulatorState().giftCards.filter((card) => card.code.toLowerCase() === code);
  return { giftCards: { nodes: matches.slice(0, 2).map(giftCardNode) } };
}
