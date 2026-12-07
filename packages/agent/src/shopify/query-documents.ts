// Every GraphQL query document this package sends, in one enumerable place.
//
// The mutation counterpart (mutation-documents.ts) exists because two mutation
// documents shipped statically invalid and were rejected by Shopify 100% of the
// time. This registry exists because that guard covered only mutations, and the
// next two defects of the same class were in a *query*:
// `returnableFulfillments` was asked for as a field on `Order`, which the
// 2026-04 schema no longer has, so `create_return` and `create_exchange` both
// died in the read that gates their mutation. A broken read kills a capability
// exactly as dead as a broken write, and `--validate` reported 12/12 green the
// whole time.
//
// Queries are cheaper to check than mutations: a read against a nonexistent id
// commits nothing, so there is no @skip trick to apply and no development-plan
// store required. The document either validates or it does not.
//
// As with mutations, the documents live in the modules that send them - these
// are the same constants, not copies - so validating one of these validates the
// string that actually runs.
import { VARIANT_PRICES_QUERY } from "./exchanges.js";
import { EXCHANGE_QUOTE_QUERY } from "./exchange-quote.js";
import { DISCOUNT_CODES_BY_CODE_QUERY } from "./discounts.js";
import {
  ORDER_FULFILLMENTS_TRACKING_QUERY,
  ORDER_FULFILLMENT_ORDERS_QUERY,
} from "./fulfillment.js";
import { CREATED_ORDER_LOOKUP_QUERY, RECENT_ORDERS_QUERY } from "./order-creation.js";
import { GIFT_CARD_RECEIPT_LOOKUP_QUERY } from "./gift-cards.js";
import { PRODUCT_SEARCH_QUERY } from "./products.js";
import { INVENTORY_STATUS_QUERY } from "./inventory.js";
import {
  AUTOMATIC_DISCOUNT_NODE_QUERY,
  AUTOMATIC_DISCOUNTS_QUERY,
} from "./flash-sales.js";
import { VARIANT_PRODUCT_QUERY } from "./variant-pricing.js";
import {
  CUSTOMER_STORE_CREDIT_TRANSACTIONS_QUERY,
  GIFT_CARDS_BY_CODE_QUERY,
  RECENT_GIFT_CARDS_QUERY,
  RETURN_RECONCILIATION_QUERY,
} from "./reconciliation-probes/index.js";
import { SUGGESTED_REFUND_QUERY } from "./refund-shop-money.js";
import { ORDER_RETURNS_QUERY } from "./return-labels.js";
import { RETURNABLE_FULFILLMENTS_QUERY } from "./returns.js";
import {
  ORDER_IDENTITIES_QUERY,
  ORDER_IDENTITY_QUERY,
  ORDER_QUERY,
  ORDER_SETTLEMENT_QUERY,
  ORDERS_QUERY,
} from "./order-reads.js";
import { JOB_QUERY } from "./order-cancellation.js";
import { REFUND_CALCULATION_QUERY } from "./refund-calculation.js";
import { CUSTOMER_IDENTITIES_QUERY, CUSTOMER_QUERY, CUSTOMERS_QUERY } from "./customer-reads.js";
import { CUSTOMER_DEFAULT_ADDRESS_QUERY } from "./customer-writes.js";
import { SHOP_QUERY, STORE_CONTENT_QUERY } from "./store-reads.js";
import { LOW_STOCK_VARIANTS_QUERY } from "./low-stock.js";

export interface ShopifyQueryDocument {
  document: string;
  // Variables that make the document coercible while reaching nothing real.
  // Every id points at a resource that does not exist, so a validated query
  // returns nulls or empty connections rather than data.
  variables: Record<string, unknown>;
  // A root field whose resolver raises on an id that does not exist instead of
  // returning null. Validation sends it skipped, as it sends every mutation:
  // Shopify still validates the document and coerces the variables.
  skipRootField?: string;
}

export const SHOPIFY_QUERY_DOCUMENTS: Record<string, ShopifyQueryDocument> = {
  order: {
    document: ORDER_QUERY,
    variables: { id: "gid://shopify/Order/1", lineItems: 1 },
  },
  orders: {
    document: ORDERS_QUERY,
    variables: { query: 'name:"#SHOPKEEPER-VALIDATION"', first: 1, after: null, lineItems: 1 },
  },
  orderSettlement: {
    document: ORDER_SETTLEMENT_QUERY,
    variables: { id: "gid://shopify/Order/1" },
  },
  refundCalculation: {
    document: REFUND_CALCULATION_QUERY,
    variables: { id: "gid://shopify/Order/1", refundLineItems: null, refundShipping: true, suggestFullRefund: true },
  },
  job: {
    document: JOB_QUERY,
    variables: { id: "gid://shopify/Job/00000000-0000-0000-0000-000000000000" },
  },
  orderIdentity: {
    document: ORDER_IDENTITY_QUERY,
    variables: { id: "gid://shopify/Order/1" },
  },
  orderIdentities: {
    document: ORDER_IDENTITIES_QUERY,
    variables: { query: 'name:"#SHOPKEEPER-VALIDATION" customer_id:1' },
  },
  customer: {
    document: CUSTOMER_QUERY,
    variables: { id: "gid://shopify/Customer/1" },
  },
  customerDefaultAddress: {
    document: CUSTOMER_DEFAULT_ADDRESS_QUERY,
    variables: { id: "gid://shopify/Customer/1" },
  },
  customerIdentities: {
    document: CUSTOMER_IDENTITIES_QUERY,
    variables: { query: 'email:"validation@shopkeeper.invalid"', first: 1 },
  },
  customers: {
    document: CUSTOMERS_QUERY,
    variables: { query: 'email:"validation@shopkeeper.invalid"', first: 1, after: null },
  },
  shop: {
    document: SHOP_QUERY,
    variables: {},
  },
  storeContent: {
    document: STORE_CONTENT_QUERY,
    variables: { pages: 1 },
  },
  lowStockVariants: {
    document: LOW_STOCK_VARIANTS_QUERY,
    variables: { query: "inventory_quantity:<=-1000000", first: 1 },
  },
  exchangeQuote: {
    document: EXCHANGE_QUOTE_QUERY,
    // Raises "Order was not found." for the fixture order.
    skipRootField: "returnCalculate",
    variables: {
      input: {
        orderId: "gid://shopify/Order/1",
        returnLineItems: [{ fulfillmentLineItemId: "gid://shopify/FulfillmentLineItem/1", quantity: 1 }],
        exchangeLineItems: [{ variantId: "gid://shopify/ProductVariant/1", quantity: 1 }],
      },
    },
  },
  discountCodesByCode: {
    document: DISCOUNT_CODES_BY_CODE_QUERY,
    variables: { code: "SHOPKEEPER-VALIDATION" },
  },
  variantPrices: {
    document: VARIANT_PRICES_QUERY,
    variables: { ids: ["gid://shopify/ProductVariant/1"] },
  },
  createdOrderLookup: {
    document: CREATED_ORDER_LOOKUP_QUERY,
    variables: { query: "tag:shopkeeper-op-validation" },
  },
  recentOrders: {
    document: RECENT_ORDERS_QUERY,
    variables: {},
  },
  giftCardsByCode: {
    document: GIFT_CARDS_BY_CODE_QUERY,
    variables: { query: "code:shopkeeper-validation" },
  },
  giftCardReceiptLookup: {
    document: GIFT_CARD_RECEIPT_LOOKUP_QUERY,
    variables: { query: "code:shopkeeper-validation" },
  },
  recentGiftCards: {
    document: RECENT_GIFT_CARDS_QUERY,
    variables: {},
  },
  customerStoreCreditTransactions: {
    document: CUSTOMER_STORE_CREDIT_TRANSACTIONS_QUERY,
    variables: { id: "gid://shopify/Customer/1" },
  },
  returnReconciliation: {
    document: RETURN_RECONCILIATION_QUERY,
    variables: { id: "gid://shopify/Order/1" },
  },
  orderReturns: {
    document: ORDER_RETURNS_QUERY,
    variables: { id: "gid://shopify/Order/1" },
  },
  returnableFulfillments: {
    document: RETURNABLE_FULFILLMENTS_QUERY,
    variables: { orderId: "gid://shopify/Order/1" },
  },
  orderFulfillmentOrders: {
    document: ORDER_FULFILLMENT_ORDERS_QUERY,
    variables: { id: "gid://shopify/Order/1" },
  },
  orderFulfillmentsTracking: {
    document: ORDER_FULFILLMENTS_TRACKING_QUERY,
    variables: { id: "gid://shopify/Order/1" },
  },
  productSearch: {
    document: PRODUCT_SEARCH_QUERY,
    variables: { query: "shopkeeper-validation", first: 1 },
  },
  inventoryStatus: {
    document: INVENTORY_STATUS_QUERY,
    variables: { query: "shopkeeper-validation", first: 1 },
  },
  flashSales: {
    document: AUTOMATIC_DISCOUNTS_QUERY,
    variables: { first: 1 },
  },
  flashSaleById: {
    document: AUTOMATIC_DISCOUNT_NODE_QUERY,
    variables: { id: "gid://shopify/DiscountAutomaticNode/1" },
  },
  variantProducts: {
    document: VARIANT_PRODUCT_QUERY,
    variables: { ids: ["gid://shopify/ProductVariant/1"] },
  },
  refundShopMoney: {
    document: SUGGESTED_REFUND_QUERY,
    variables: { id: "gid://shopify/Order/1", refundLineItems: [], refundShipping: false },
  },
};
