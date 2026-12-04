import { afterEach, describe, expect, it, vi } from "vitest";
import { jsonResponse as sharedJsonResponse } from "../testing/json-response.js";
import { shopifyOrderNode, shopifySuggestedRefundNode } from "../testing/shopify-graphql.js";
import { createRefund, quoteFullRefundForApproval } from "./refunds.js";

const ctx = {
  shop: "test-store.myshopify.com",
  accessToken: "shpat_test",
  operationId: "0ecfcf1c-2a07-4caf-956f-77cbaa2fb83a:refund_step",
  executionId: "0ecfcf1c-2a07-4caf-956f-77cbaa2fb83a",
};

// Every stub here answers with retry-after: 0 so the client's backoff does not
// sleep the suite; otherwise this is the shared helper.
function jsonResponse(body: unknown, status = 200): Response {
  return sharedJsonResponse(body, { status, headers: { "retry-after": "0" } });
}

function orderNodeResponse(order: Parameters<typeof shopifyOrderNode>[0]) {
  return jsonResponse({ data: { order: shopifyOrderNode(order) } });
}

function calculationNodeResponse(refund: Parameters<typeof shopifySuggestedRefundNode>[0]) {
  return jsonResponse({ data: { order: { suggestedRefund: shopifySuggestedRefundNode(refund) } } });
}

function orderResponse() {
  return orderNodeResponse({
    id: 456,
    currency: "USD",
    financial_status: "paid",
    refunds: [],
    line_items: [{ id: 11, title: "Hat", quantity: 1, current_quantity: 1 }],
  });
}

function calculationResponse() {
  return calculationNodeResponse({
    currency: "USD",
    refund_line_items: [{ line_item_id: 11, quantity: 1, restock_type: "no_restock" }],
    transactions: [{
      kind: "suggested_refund",
      gateway: "shopify_payments",
      parent_id: 222,
      amount: "20.00",
    }],
  });
}

function refundResponse(status = "SUCCESS") {
  return jsonResponse({
    data: {
      refundCreate: {
        refund: {
          id: "gid://shopify/Refund/9001",
          totalRefundedSet: { presentmentMoney: { amount: "20.00" } },
          transactions: { nodes: [{ id: "gid://shopify/OrderTransaction/7001", status }] },
        },
        userErrors: [],
      },
    },
  });
}

// A full refund fans out across every transaction that paid for the order, and
// Shopify's calculation is the source of truth for both the transactions and
// the line items - including a $0 one, which it returns and which must not be
// sent.
function multiTransactionCalculationResponse() {
  return calculationNodeResponse({
    currency: "USD",
    refund_line_items: [
      { line_item_id: 11, quantity: 1, restock_type: "return" },
      { line_item_id: 12, quantity: 2, restock_type: "no_restock" },
    ],
    transactions: [
      { kind: "suggested_refund", gateway: "shopify_payments", parent_id: 222, amount: "20.00" },
      { kind: "suggested_refund", gateway: "gift_card", parent_id: 223, amount: "0.00" },
      { kind: "suggested_refund", gateway: "paypal", parent_id: 224, amount: "5.50" },
    ],
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Every accepted call uses the full line-item and shipping path. The supplied
// amount is an assertion against Shopify's complete refundable balance.
describe("createRefund full-refund input", () => {
  it("binds Shopify's current balance and currency without a customer-authored amount", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(orderResponse())
      .mockResolvedValueOnce(calculationResponse());
    vi.stubGlobal("fetch", fetchMock);

    await expect(quoteFullRefundForApproval(
      { order_id: "456", reason: "Wrong size" },
      ctx,
    )).resolves.toEqual({
      order_id: "456",
      reason: "Wrong size",
      amount: "20.00",
      currency: "USD",
      approval_order_name: "#456",
      approval_shipping_status: "not_shipped_yet",
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  async function fullRefundVariables() {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(orderResponse())
      .mockResolvedValueOnce(multiTransactionCalculationResponse())
      .mockResolvedValueOnce(jsonResponse({
        data: {
          refundCreate: {
            refund: {
              id: "gid://shopify/Refund/9001",
              totalRefundedSet: { presentmentMoney: { amount: "25.50" } },
              transactions: { nodes: [{ id: "gid://shopify/OrderTransaction/7001", status: "SUCCESS" }] },
            },
            userErrors: [],
          },
        },
      }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await createRefund({ order_id: "456", amount: "25.50", currency: "USD" }, ctx);
    return { result, variables: JSON.parse(fetchMock.mock.calls[2][1].body as string).variables };
  }

  it("refunds every paying transaction at its full amount and drops the zero one", async () => {
    const { result, variables } = await fullRefundVariables();

    expect(variables.input.transactions).toEqual([
      {
        orderId: "gid://shopify/Order/456",
        kind: "REFUND",
        gateway: "shopify_payments",
        amount: "20.00",
        parentId: "gid://shopify/OrderTransaction/222",
      },
      {
        orderId: "gid://shopify/Order/456",
        kind: "REFUND",
        gateway: "paypal",
        amount: "5.50",
        parentId: "gid://shopify/OrderTransaction/224",
      },
    ]);
    expect(result).toMatchObject({ status: "ok", refundedCents: 2550 });
  });

  it("always asks for full shipping and all refundable line items", async () => {
    const { variables } = await fullRefundVariables();

    expect(variables.input.shipping).toEqual({ fullRefund: true });
    // The lines are the ones Shopify priced, and the agent's refunds never restock.
    expect(variables.input.refundLineItems).toEqual([
      { lineItemId: "gid://shopify/LineItem/11", quantity: 1, restockType: "NO_RESTOCK" },
      { lineItemId: "gid://shopify/LineItem/12", quantity: 2, restockType: "NO_RESTOCK" },
    ]);
  });

  it("policy-blocks a custom amount before mutation", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(orderResponse())
      .mockResolvedValueOnce(multiTransactionCalculationResponse());
    vi.stubGlobal("fetch", fetchMock);

    const result = await createRefund({ order_id: "456", amount: "20.00" }, ctx);

    expect(result).toMatchObject({ status: "policy_block", refundedCents: null, data: { code: "amount_mismatch" } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["partially_refunded", "order_not_paid"],
    ["refunded", "order_not_paid"],
    ["authorized", "order_not_paid"],
    ["voided", "order_not_paid"],
  ])("policy-blocks financial status %s before calculation", async (financialStatus, code) => {
    const fetchMock = vi.fn().mockResolvedValueOnce(orderNodeResponse({
      id: 456,
      currency: "USD",
      financial_status: financialStatus,
      refunds: [],
      line_items: [{ id: 11, title: "Hat", quantity: 1, current_quantity: 1 }],
    }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await createRefund({ order_id: "456", amount: "20.00" }, ctx);

    expect(result).toMatchObject({ status: "policy_block", data: { code } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("policy-blocks an existing refund record before calculation", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(orderNodeResponse({
      id: 456,
      currency: "USD",
      financial_status: "paid",
      refunds: [{ id: 1 }],
      line_items: [{ id: 11, title: "Hat", quantity: 1, current_quantity: 1 }],
    }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await createRefund({ order_id: "456", amount: "20.00" }, ctx);

    expect(result).toMatchObject({ status: "policy_block", data: { code: "prior_refund" } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("policy-blocks a requested currency mismatch before mutation", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(orderResponse())
      .mockResolvedValueOnce(calculationResponse());
    vi.stubGlobal("fetch", fetchMock);

    const result = await createRefund({ order_id: "456", amount: "20.00", currency: "CAD" }, ctx);

    expect(result).toMatchObject({ status: "policy_block", data: { code: "currency_mismatch" } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // Live shape of order #1031: a USD shop, a Toronto customer charged in CAD.
  // The shop currency and the refund currency are supposed to differ here, and
  // treating that as a mismatch made every international order unrefundable.
  it("refunds an order whose presentment currency differs from the shop currency", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(orderNodeResponse({
        id: 456,
        currency: "USD",
        presentment_currency: "CAD",
        financial_status: "paid",
        refunds: [],
        line_items: [{ id: 11, title: "Hat", quantity: 1, current_quantity: 1 }],
      }))
      .mockResolvedValueOnce(calculationNodeResponse({
        currency: "CAD",
        refund_line_items: [{ line_item_id: 11, quantity: 1, restock_type: "no_restock" }],
        transactions: [{ kind: "suggested_refund", gateway: "manual", parent_id: 222, amount: "59.90", currency: "CAD" }],
      }))
      .mockResolvedValueOnce(jsonResponse({
        data: {
          order: {
            suggestedRefund: {
              amountSet: {
                shopMoney: { amount: "43.48", currencyCode: "USD" },
                presentmentMoney: { amount: "59.90", currencyCode: "CAD" },
              },
            },
          },
        },
      }))
      .mockResolvedValueOnce(jsonResponse({
        data: {
          refundCreate: {
            refund: {
              id: "gid://shopify/Refund/9001",
              totalRefundedSet: {
                presentmentMoney: { amount: "59.90" },
                shopMoney: { amount: "43.48" },
              },
              transactions: { nodes: [{ id: "gid://shopify/OrderTransaction/7001", status: "SUCCESS" }] },
            },
            userErrors: [],
          },
        },
      }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await createRefund({
      order_id: "456",
      amount: "59.90",
      currency: "CAD",
      approval_shop_amount: "43.48",
    }, ctx);

    // What the refund cost the shop, which is what the daily budget counts.
    expect(result).toMatchObject({ status: "ok", refundedCents: 4348 });
    // The mutation settles in the currency the customer was charged.
    expect(JSON.parse(fetchMock.mock.calls[3][1].body as string).variables.input.currency).toBe("CAD");
  });

  it("policy-blocks when Shopify returns no refund currency at all", async () => {
    const order = shopifyOrderNode({
      id: 456,
      financial_status: "paid",
      refunds: [],
      line_items: [{ id: 11, title: "Hat", quantity: 1, current_quantity: 1 }],
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ data: { order: { ...order, currencyCode: null } } }))
      .mockResolvedValueOnce(jsonResponse({ data: { order: { suggestedRefund: null } } }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await createRefund({ order_id: "456", amount: "20.00" }, ctx);

    expect(result).toMatchObject({ status: "policy_block", data: { code: "currency_missing" } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("createRefund provider outcomes", () => {
  it.each([429, 503])("retries a %s provider response with the same idempotency key", async (status) => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(orderResponse())
      .mockResolvedValueOnce(calculationResponse())
      .mockResolvedValueOnce(jsonResponse({ errors: "response lost after commit" }, status))
      .mockResolvedValueOnce(refundResponse());
    vi.stubGlobal("fetch", fetchMock);

    const result = await createRefund({ order_id: "456", amount: "20.00" }, ctx);
    const firstAttempt = JSON.parse(fetchMock.mock.calls[2][1].body as string);
    const retry = JSON.parse(fetchMock.mock.calls[3][1].body as string);

    expect(result).toMatchObject({ status: "ok", refundedCents: 2000 });
    expect(result.receipt).toMatchObject({
      version: 1,
      operationId: ctx.operationId,
      executionId: ctx.executionId,
      tool: "create_refund",
      outcome: "succeeded",
      providerReference: "gid://shopify/Refund/9001",
      facts: {
        orderId: "456",
        refundId: "gid://shopify/Refund/9001",
        amount: "20.00",
        currency: "USD",
        transactionStatus: "SUCCESS",
        transactionReference: "gid://shopify/OrderTransaction/7001",
        classification: "full",
      },
    });
    expect(firstAttempt.variables).toEqual(retry.variables);
    expect(firstAttempt.variables.idempotencyKey).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it("replays safely when the connection closes after Shopify may have committed", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(orderResponse())
      .mockResolvedValueOnce(calculationResponse())
      .mockRejectedValueOnce(new TypeError("socket closed after request write"))
      // Shopify returns the cached result for the repeated idempotency key.
      .mockResolvedValueOnce(refundResponse());
    vi.stubGlobal("fetch", fetchMock);

    const result = await createRefund({ order_id: "456", amount: "20.00" }, ctx);
    const firstAttempt = JSON.parse(fetchMock.mock.calls[2][1].body as string);
    const retry = JSON.parse(fetchMock.mock.calls[3][1].body as string);

    expect(result).toMatchObject({ status: "ok", refundedCents: 2000 });
    expect(firstAttempt.variables.idempotencyKey).toBe(retry.variables.idempotencyKey);
  });

  it("returns unknown after an idempotent retry still cannot confirm the mutation", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(orderResponse())
      .mockResolvedValueOnce(calculationResponse())
      .mockResolvedValueOnce(jsonResponse({ errors: "unavailable" }, 503))
      .mockResolvedValueOnce(jsonResponse({ errors: "still unavailable" }, 503));
    vi.stubGlobal("fetch", fetchMock);

    const result = await createRefund({ order_id: "456", amount: "20.00" }, ctx);

    expect(result.status).toBe("unknown");
    expect(result.refundedCents).toBeNull();
    expect(result.message).toContain("may have committed at Shopify");
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("returns unknown when Shopify creates the refund with a pending payment", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(orderResponse())
      .mockResolvedValueOnce(calculationResponse())
      .mockResolvedValueOnce(refundResponse("PENDING"));
    vi.stubGlobal("fetch", fetchMock);

    const result = await createRefund({ order_id: "456", amount: "20.00" }, ctx);

    expect(result.status).toBe("unknown");
    expect(result.refundedCents).toBeNull();
    expect(result.message).toContain("payment status is PENDING");
  });

  it("keeps GraphQL user errors as known failures", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(orderResponse())
      .mockResolvedValueOnce(calculationResponse())
      .mockResolvedValueOnce(jsonResponse({
        data: {
          refundCreate: {
            refund: null,
            userErrors: [{ field: ["input", "transactions"], message: "Amount is not refundable" }],
          },
        },
      }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await createRefund({ order_id: "456", amount: "20.00" }, ctx);

    expect(result).toMatchObject({
      status: "error",
      message: "Error: failed to create refund - Amount is not refundable",
      refundedCents: null,
      receipt: {
        version: 1,
        tool: "create_refund",
        target: { kind: "order", id: "456" },
        outcome: "failed",
        code: "provider_rejected",
      },
    });
  });
});
