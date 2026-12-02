import { centsToMoney, moneyToCents } from "./validation.js";

export const SHOPIFY_SIMULATOR_DOMAIN = "demo-store.shopkeeper.test";
export const SHOPIFY_SIMULATOR_TOKEN = "shopkeeper-development-simulator";

export interface ShopifySimulatorRequest {
  method?: string;
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: unknown;
}

export type ShopifySimulatorResult =
  // `nextPageInfo` is the cursor for a list's next page; null on the last one.
  | { ok: true; data: unknown; nextPageInfo: string | null }
  | { ok: false; status: number; payload: unknown };

interface SimulatorAddress {
  id: number;
  address1: string;
  city: string;
  province: string;
  country_name: string;
  zip: string;
}

interface SimulatorCustomer {
  id: number;
  first_name: string;
  last_name: string;
  email: string;
  phone: string | null;
  note: string | null;
  created_at: string;
  default_address: SimulatorAddress | null;
}

export interface SimulatorShippingAddress {
  first_name: string;
  last_name: string;
  address1: string;
  address2: string | null;
  city: string;
  province: string;
  province_code: string | null;
  zip: string;
  country: string;
  country_code: string | null;
  country_name: string;
}

export interface SimulatorLineItem {
  id: number;
  title: string;
  quantity: number;
  /** What is still on the order; a refund takes its quantity out. */
  current_quantity: number;
  variant_id: number;
  variant_title: string | null;
  product_id: number;
  sku: string;
  /** What one unit sold for. */
  price: string;
}

export interface SimulatorRefund {
  id: number;
  created_at: string;
  note: string;
  /** The `@idempotent` key it was created with, so a resend returns it instead of refunding twice. */
  idempotency_key: string | null;
  refund_line_items: { line_item_id: number; quantity: number }[];
  transactions: { id: number; gateway: string; amount: string }[];
}

export interface SimulatorOrder {
  id: number;
  name: string;
  created_at: string;
  financial_status: string;
  fulfillment_status: string | null;
  total_price: string;
  current_total_price: string;
  currency: string;
  customer_id: number | null;
  line_items: SimulatorLineItem[];
  shipping_address: SimulatorShippingAddress | null;
  /** What the customer has paid, which is all refunds can return. */
  captured: string;
  cancelled_at: string | null;
  cancel_reason: string | null;
  refunds: SimulatorRefund[];
}

export interface SimulatorVariant {
  id: number;
  title: string;
  price: string;
  inventory_quantity: number;
  sku: string;
}

export interface SimulatorProduct {
  id: number;
  title: string;
  handle: string;
  images: { src: string }[];
  variants: SimulatorVariant[];
}

/** An automatic discount, which is what a flash sale is. */
export interface SimulatorDiscount {
  id: number;
  title: string;
  starts_at: string;
  ends_at: string;
  /** A fraction, as Shopify takes it: 0.2 is 20% off. */
  percentage: number;
  /** Null when the sale covers the whole catalog. */
  variant_ids: number[] | null;
}

export interface SimulatorGiftCard {
  id: number;
  code: string;
  note: string | null;
  initial_value: string;
  customer_id: number | null;
  expires_on: string | null;
}

export interface SimulatorState {
  customers: SimulatorCustomer[];
  orders: SimulatorOrder[];
  products: SimulatorProduct[];
  discounts: SimulatorDiscount[];
  giftCards: SimulatorGiftCard[];
}

const UNPAID_FINANCIAL = new Set(["pending", "authorized", "partially_paid"]);
const UNFULFILLED = new Set(["", "unfulfilled", "partial", "partially_fulfilled"]);
const COUNTRY_CODES: Record<string, string> = { "united states": "US", canada: "CA" };

const state: SimulatorState = createSeedState();
let lastCreatedId = 9_000_000_000;

/** The demo store's records, which the GraphQL answers read and change. */
export function simulatorState(): SimulatorState {
  return state;
}

/** An id for a record the demo store creates: a refund, a sale, a gift card. */
export function nextSimulatorId(): number {
  lastCreatedId += 1;
  return lastCreatedId;
}

export function isShopifySimulatorContext(ctx: { shop: string; accessToken?: string }): boolean {
  return normalizeSimulatorShop(ctx.shop) === SHOPIFY_SIMULATOR_DOMAIN
    || /^demo-[0-9a-f-]{36}\.shopkeeper\.test$/.test(normalizeSimulatorShop(ctx.shop))
    || ctx.accessToken === SHOPIFY_SIMULATOR_TOKEN;
}

export function handleShopifySimulatorRest(
  ctx: { shop: string },
  path: string,
  options: ShopifySimulatorRequest = {},
): ShopifySimulatorResult | null {
  if (!isShopifySimulatorContext(ctx)) return null;

  const method = (options.method ?? "GET").toUpperCase();
  const query = options.query ?? {};
  const normalizedPath = path.replace(/^\/+/, "").split("?")[0] ?? "";

  if (normalizedPath === "shop.json" && method === "GET") {
    return jsonOk({ shop: { id: 1, name: "Linen & Loom", myshopify_domain: SHOPIFY_SIMULATOR_DOMAIN } });
  }
  if (normalizedPath === "products.json" && method === "GET") {
    return listProducts(query);
  }
  if (normalizedPath === "orders.json" && method === "GET") {
    return listOrders(query);
  }
  if (normalizedPath === "customers.json" && method === "GET") {
    return listCustomers(query);
  }
  if (normalizedPath === "customers/search.json" && method === "GET") {
    return searchCustomers(query);
  }

  const customerMatch = normalizedPath.match(/^customers\/(\d+)\.json$/);
  if (customerMatch) {
    const customerId = Number(customerMatch[1]);
    if (method === "GET") return getCustomer(customerId);
    if (method === "PUT") return updateCustomer(customerId, options.body);
  }

  return { ok: false, status: 404, payload: { errors: "Not Found" } };
}

function normalizeSimulatorShop(shop: string): string {
  return shop
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .toLowerCase();
}

function jsonOk(data: unknown, nextPageInfo: string | null = null): ShopifySimulatorResult {
  return { ok: true, data, nextPageInfo };
}

function queryString(query: ShopifySimulatorRequest["query"], key: string): string {
  const value = query?.[key];
  return value == null ? "" : String(value);
}

function queryLimit(query: ShopifySimulatorRequest["query"]): number {
  const parsed = Number(queryString(query, "limit") || 25);
  if (!Number.isFinite(parsed)) return 25;
  return Math.min(Math.max(Math.trunc(parsed), 1), 50);
}

function pageSlice<T>(items: T[], query: ShopifySimulatorRequest["query"]): { items: T[]; nextPageInfo: string | null } {
  const limit = queryLimit(query);
  const pageInfo = queryString(query, "page_info");
  const offset = pageInfo.startsWith("sim:") ? Number(pageInfo.slice(4)) || 0 : 0;
  const sliced = items.slice(offset, offset + limit);
  const nextOffset = offset + sliced.length;
  return {
    items: sliced,
    nextPageInfo: nextOffset < items.length ? `sim:${nextOffset}` : null,
  };
}

function customerRecord(customer: SimulatorCustomer) {
  const orders = state.orders.filter((order) => order.customer_id === customer.id);
  const totalSpent = orders.reduce((sum, order) => sum + Number(order.current_total_price), 0);
  return {
    ...customer,
    orders_count: orders.length,
    total_spent: totalSpent.toFixed(2),
    currency: "USD",
  };
}

function orderRecord(order: SimulatorOrder) {
  const customer = state.customers.find((row) => row.id === order.customer_id) ?? null;
  return {
    id: order.id,
    name: order.name,
    email: customer?.email ?? null,
    created_at: order.created_at,
    cancelled_at: order.cancelled_at,
    cancel_reason: order.cancel_reason,
    financial_status: order.financial_status,
    fulfillment_status: order.fulfillment_status,
    total_price: order.total_price,
    current_total_price: order.current_total_price,
    currency: order.currency,
    customer_id: order.customer_id,
    line_items: order.line_items,
    shipping_address: order.shipping_address,
    refunds: order.refunds.map((refund) => ({
      id: refund.id,
      created_at: refund.created_at,
      note: refund.note,
      refund_line_items: refund.refund_line_items,
      transactions: refund.transactions.map((transaction) => ({
        id: transaction.id,
        kind: "refund",
        status: "success",
        gateway: transaction.gateway,
        amount: transaction.amount,
        currency: order.currency,
      })),
    })),
    customer: customer
      ? {
          id: customer.id,
          first_name: customer.first_name,
          last_name: customer.last_name,
          email: customer.email,
        }
      : null,
  };
}

function listCustomers(query: ShopifySimulatorRequest["query"]): ShopifySimulatorResult {
  const sorted = [...state.customers].sort((left, right) => right.created_at.localeCompare(left.created_at));
  const page = pageSlice(sorted, query);
  return jsonOk({ customers: page.items.map(customerRecord) }, page.nextPageInfo);
}

function searchCustomers(query: ShopifySimulatorRequest["query"]): ShopifySimulatorResult {
  const needle = queryString(query, "query").trim().toLowerCase();
  const matches = state.customers.filter((customer) => {
    if (!needle) return true;
    const haystack = [
      customer.first_name,
      customer.last_name,
      customer.email,
      customer.phone ?? "",
    ].join(" ").toLowerCase();
    return haystack.includes(needle.replace(/^email:/, ""));
  });
  const page = pageSlice(matches, query);
  return jsonOk({ customers: page.items.map(customerRecord) }, page.nextPageInfo);
}

function getCustomer(customerId: number): ShopifySimulatorResult {
  const customer = state.customers.find((row) => row.id === customerId);
  if (!customer) return { ok: false, status: 404, payload: { errors: "Not Found" } };
  return jsonOk({ customer: customerRecord(customer) });
}

function updateCustomer(customerId: number, body: unknown): ShopifySimulatorResult {
  const customer = state.customers.find((row) => row.id === customerId);
  if (!customer) return { ok: false, status: 404, payload: { errors: "Not Found" } };

  const payload = (body && typeof body === "object" && "customer" in body)
    ? (body as { customer?: Record<string, unknown> }).customer
    : null;
  if (!payload || typeof payload !== "object") {
    return { ok: false, status: 422, payload: { errors: { customer: ["expected"] } } };
  }

  if (typeof payload.first_name === "string") customer.first_name = payload.first_name;
  if (typeof payload.last_name === "string") customer.last_name = payload.last_name;
  if (typeof payload.email === "string") customer.email = payload.email;
  if (payload.phone === null || typeof payload.phone === "string") customer.phone = payload.phone;
  if (payload.note === null || typeof payload.note === "string") customer.note = payload.note;

  const addresses = Array.isArray(payload.addresses) ? payload.addresses[0] : null;
  if (addresses && typeof addresses === "object") {
    const next = addresses as Record<string, unknown>;
    customer.default_address = {
      id: customer.default_address?.id ?? customer.id * 10,
      address1: stringOrKeep(next.address1, customer.default_address?.address1 ?? ""),
      city: stringOrKeep(next.city, customer.default_address?.city ?? ""),
      province: stringOrKeep(next.province, customer.default_address?.province ?? ""),
      zip: stringOrKeep(next.zip, customer.default_address?.zip ?? ""),
      country_name: stringOrKeep(next.country, customer.default_address?.country_name ?? ""),
    };
  }

  return jsonOk({ customer: customerRecord(customer) });
}

function stringOrKeep(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

function listOrders(query: ShopifySimulatorRequest["query"]): ShopifySimulatorResult {
  const customerId = queryString(query, "customer_id");
  const email = queryString(query, "email").trim().toLowerCase();
  const name = queryString(query, "name").trim().toLowerCase();
  const fulfillmentStatus = queryString(query, "fulfillment_status").toLowerCase();
  const financialStatus = queryString(query, "financial_status").toLowerCase();

  let orders = [...state.orders].sort((left, right) => right.created_at.localeCompare(left.created_at));

  if (customerId) {
    orders = orders.filter((order) => String(order.customer_id) === customerId);
  }
  if (email) {
    orders = orders.filter((order) => {
      const customer = state.customers.find((row) => row.id === order.customer_id);
      return customer?.email.toLowerCase() === email;
    });
  }
  if (name) {
    const wanted = name.startsWith("#") ? name : `#${name}`;
    orders = orders.filter((order) => order.name.toLowerCase() === wanted);
  }
  if (fulfillmentStatus && fulfillmentStatus !== "any") {
    orders = orders.filter((order) => matchesFulfillmentFilter(order.fulfillment_status, fulfillmentStatus));
  }
  if (financialStatus && financialStatus !== "any") {
    orders = orders.filter((order) => matchesFinancialFilter(order.financial_status, financialStatus));
  }

  const page = pageSlice(orders, query);
  return jsonOk({ orders: page.items.map(orderRecord) }, page.nextPageInfo);
}

function matchesFulfillmentFilter(status: string | null, filter: string): boolean {
  const normalized = (status ?? "").toLowerCase();
  if (filter === "unfulfilled") return UNFULFILLED.has(normalized);
  if (filter === "shipped" || filter === "fulfilled") return normalized === "fulfilled";
  if (filter === "partial") return normalized === "partial" || normalized === "partially_fulfilled";
  return normalized === filter;
}

function matchesFinancialFilter(status: string, filter: string): boolean {
  const normalized = status.toLowerCase();
  if (filter === "unpaid") return UNPAID_FINANCIAL.has(normalized);
  return normalized === filter;
}

function listProducts(query: ShopifySimulatorRequest["query"]): ShopifySimulatorResult {
  const ids = new Set(
    queryString(query, "ids")
      .split(",")
      .map((value) => Number(value.trim()))
      .filter((value) => Number.isFinite(value) && value > 0),
  );
  const products = ids.size === 0
    ? state.products
    : state.products.filter((product) => ids.has(product.id));
  return jsonOk({ products });
}

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

function daysAgo(days: number): string {
  return minutesAgo(days * 24 * 60);
}

/** The ISO code for a country the demo store ships to, given its name or code. */
export function simulatorCountryCode(country: string): string | null {
  const trimmed = country.trim();
  if (/^[a-z]{2}$/i.test(trimmed)) return trimmed.toUpperCase();
  return COUNTRY_CODES[trimmed.toLowerCase()] ?? null;
}

function createSeedState(): SimulatorState {
  const customers: SimulatorCustomer[] = [
    customer(1001, "Maya", "Ellison", "maya.ellison@example.com", "+1 415 555 0142", 18, {
      address1: "128 Filbert Street",
      city: "San Francisco",
      province: "CA",
      zip: "94133",
      country_name: "United States",
    }),
    customer(1002, "Devon", "Park", "devon.park@example.com", "+1 503 555 0194", 16, {
      address1: "44 Division Street",
      city: "Portland",
      province: "OR",
      zip: "97214",
      country_name: "United States",
    }),
    customer(1003, "Priya", "Raman", "priya.raman@example.com", null, 14, {
      address1: "901 W Adams Street",
      city: "Chicago",
      province: "IL",
      zip: "60607",
      country_name: "United States",
    }),
    customer(1004, "Jonas", "Weber", "jonas.weber@example.com", "+1 212 555 0177", 21, {
      address1: "18 Grove Street",
      city: "New York",
      province: "NY",
      zip: "10014",
      country_name: "United States",
    }),
    customer(1005, "Alice", "Fournier", "alice.fournier@example.com", null, 9, {
      address1: "6 Rue des Archives",
      city: "Montreal",
      province: "QC",
      zip: "H2Y 1Z5",
      country_name: "Canada",
    }),
    customer(1006, "Malik", "Hassan", "malik.hassan@example.com", "+1 312 555 0118", 4, {
      address1: "742 Evergreen Terrace",
      city: "Springfield",
      province: "IL",
      zip: "62704",
      country_name: "United States",
    }),
    customer(1007, "Rina", "Kobayashi", "rina.kobayashi@example.com", null, 11, null),
    customer(1008, "Gary", "Cole", "gary.cole@example.com", null, 7, {
      address1: "2201 Pacific Avenue",
      city: "Santa Monica",
      province: "CA",
      zip: "90405",
      country_name: "United States",
    }),
  ];

  const products: SimulatorProduct[] = [
    product(501, "Flax Duvet Set", "photo-1505693416388-bd47d360f351", [
      variant(7011, "Full / Natural", "198.00", 9, "LIN-DV-F"),
      variant(7012, "Queen / Natural", "248.00", 14, "LIN-DV-Q"),
      variant(7013, "King / Natural", "288.00", 3, "LIN-DV-K"),
    ]),
    product(502, "Stonewashed Sheet Set", "photo-1631049307264-da0ec9d70304", [
      variant(7021, "Queen / Oatmeal", "186.00", 22, "LIN-SH-Q"),
      variant(7022, "King / Flax", "208.00", 6, "LIN-SH-K"),
    ]),
    product(503, "Linen Pillowcases", "photo-1584100936595-c0654b55a2e2", [
      variant(7031, "Standard / Clay", "39.00", 30, "LIN-PC-ST-CL"),
      variant(7032, "Standard / Oatmeal", "39.00", 18, "LIN-PC-ST-OA"),
      variant(7033, "Standard / Sand", "39.00", 0, "LIN-PC-ST-SA"),
      variant(7034, "King / Natural", "45.00", 11, "LIN-PC-KG"),
    ]),
    product(504, "Framed Linen Print", "photo-1513519245088-0e12902e5a38", [
      variant(7041, "12x16", "54.00", 7, "LIN-PR-1216"),
      variant(7042, "18x24", "96.00", 4, "LIN-PR-1824"),
    ]),
    product(505, "Clay Throw", "photo-1540518614846-7eded433c457", [
      variant(7051, "Standard", "86.00", 12, "LIN-TH-ST"),
      variant(7052, "Oversized", "148.00", 5, "LIN-TH-OS"),
    ]),
  ];

  // A line names the variant it sold and what it sold for then, which can
  // differ from the variant's price now.
  function line(id: number, variantId: number, quantity: number, price: string): SimulatorLineItem {
    const owner = products.find((row) => row.variants.some((entry) => entry.id === variantId))!;
    const sold = owner.variants.find((entry) => entry.id === variantId)!;
    return {
      id,
      title: owner.title,
      quantity,
      current_quantity: quantity,
      variant_id: sold.id,
      variant_title: sold.title,
      product_id: owner.id,
      sku: sold.sku,
      price,
    };
  }

  function order(
    number: number,
    customerId: number,
    financialStatus: string,
    fulfillmentStatus: string | null,
    createdMinutesAgo: number,
    lineItems: SimulatorLineItem[],
    captured?: string,
  ): SimulatorOrder {
    const totalCents = lineItems.reduce((sum, item) => sum + moneyToCents(item.price) * item.quantity, 0);
    const paid = financialStatus === "paid" || financialStatus === "refunded";
    const buyer = customers.find((row) => row.id === customerId);
    const address = buyer?.default_address;
    return {
      id: 6_000_000_000 + number,
      name: `#${number}`,
      created_at: minutesAgo(createdMinutesAgo),
      financial_status: financialStatus,
      fulfillment_status: fulfillmentStatus,
      total_price: centsToMoney(totalCents),
      current_total_price: centsToMoney(totalCents),
      currency: "USD",
      customer_id: customerId,
      line_items: lineItems,
      shipping_address: buyer && address
        ? {
            first_name: buyer.first_name,
            last_name: buyer.last_name,
            address1: address.address1,
            address2: null,
            city: address.city,
            province: address.province,
            province_code: address.province,
            zip: address.zip,
            country: address.country_name,
            country_code: simulatorCountryCode(address.country_name),
            country_name: address.country_name,
          }
        : null,
      captured: captured ?? (paid ? centsToMoney(totalCents) : "0.00"),
      cancelled_at: null,
      cancel_reason: null,
      refunds: [],
    };
  }

  const orders: SimulatorOrder[] = [
    order(1042, 1001, "paid", null, 18, [line(1, 7012, 1, "248.00")]),
    order(1048, 1001, "paid", "fulfilled", 9 * 24 * 60, [line(2, 7021, 1, "186.00")]),
    order(1055, 1001, "paid", "fulfilled", 21 * 24 * 60, [line(3, 7031, 2, "39.00")]),
    order(1051, 1002, "paid", null, 44, [line(4, 7011, 1, "128.00")]),
    order(1071, 1002, "paid", "partial", 6 * 24 * 60, [line(5, 7032, 2, "32.00")]),
    order(1033, 1003, "pending", null, 130, [line(6, 7013, 1, "240.00")]),
    order(1062, 1006, "authorized", null, 14, [line(7, 7052, 1, "148.00")]),
    order(1078, 1005, "partially_paid", null, 70, [line(8, 7042, 1, "96.00")], "48.00"),
    order(1029, 1004, "paid", "fulfilled", 12 * 24 * 60, [line(9, 7022, 1, "188.00")]),
    order(1038, 1004, "paid", "fulfilled", 20 * 24 * 60, [line(10, 7034, 1, "42.00")]),
    order(1044, 1005, "paid", "fulfilled", 5 * 24 * 60, [line(11, 7033, 2, "32.00")]),
    order(1068, 1008, "paid", "fulfilled", 3 * 24 * 60, [line(12, 7051, 1, "86.00")]),
    order(1084, 1001, "paid", null, 3, [line(13, 7052, 1, "118.00"), line(14, 7031, 1, "30.00")]),
    order(1019, 1008, "refunded", "fulfilled", 28 * 24 * 60, [line(15, 7041, 1, "54.00")]),
  ];

  // #1019 was refunded in full a while ago.
  const refunded = orders.find((row) => row.name === "#1019")!;
  refunded.refunds.push({
    id: 8_000_000_001,
    created_at: daysAgo(26),
    note: "Arrived with a cracked frame",
    idempotency_key: null,
    refund_line_items: [{ line_item_id: 15, quantity: 1 }],
    transactions: [{ id: 8_000_000_002, gateway: "shopify_payments", amount: "54.00" }],
  });
  refunded.line_items[0]!.current_quantity = 0;
  refunded.current_total_price = "0.00";

  return { customers, orders, products, discounts: [], giftCards: [] };
}

function customer(
  id: number,
  firstName: string,
  lastName: string,
  email: string,
  phone: string | null,
  createdDaysAgo: number,
  address: Omit<SimulatorAddress, "id"> | null,
): SimulatorCustomer {
  return {
    id,
    first_name: firstName,
    last_name: lastName,
    email,
    phone,
    note: null,
    created_at: daysAgo(createdDaysAgo),
    default_address: address ? { id: id * 10, ...address } : null,
  };
}

function product(id: number, title: string, photo: string, variants: SimulatorVariant[]): SimulatorProduct {
  return {
    id,
    title,
    handle: title.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    images: [{ src: `https://images.unsplash.com/${photo}?auto=format&fit=crop&w=400&q=80` }],
    variants,
  };
}

function variant(id: number, title: string, price: string, inventory: number, sku: string): SimulatorVariant {
  return { id, title, price, inventory_quantity: inventory, sku };
}
