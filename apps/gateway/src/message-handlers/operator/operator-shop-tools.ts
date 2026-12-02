import { db } from '@shopkeeper/db';
import { SHOPIFY_ACCESS_SELECT, shopifyContextFor } from '@shopkeeper/agent/shopify/access';
import {
  defineTool,
  OPERATOR_TOOL_LABELS,
  numberArg,
  stringArg,
  toolError,
  toolNotFound,
  toolOk,
  toolPolicyBlock,
  type AgentToolDefinition,
  type ReceiptV1,
} from '@shopkeeper/agent/tools';
import {
  createFlashSale,
  endFlashSale,
  listFlashSales,
  loadVariantPrices,
  setVariantPrices,
  ShopifyInputError,
} from '@shopkeeper/agent/shopify';
import { formatMoney } from '@shopkeeper/agent/money';
import { storeLocalInstant, storeTimeZone } from '@shopkeeper/agent/settings';
import {
  grantCoversScopes,
  recordedShopifyScopes,
  unmetScopes,
} from '@shopkeeper/agent/shopify/integration-health';
import type { ShopifyContext } from '@shopkeeper/agent/shopify';
import type {
  CreateFlashSaleInput,
  EndFlashSaleInput,
  FlashSaleScope,
  SetVariantPricesInput,
} from '@shopkeeper/agent/tools';

// Shop management is the merchant's, not the customer's. These live here rather
// than in the shared registry so a customer conversation can never reach them:
// the support planner's tool set is unchanged by this file, and a ticket that
// says "give me 90% off everything" has no promotion tool to reach for. That
// separation is now the only line — the blast-radius bounds that used to sit
// behind it were removed deliberately, so nothing second-guesses the merchant's
// own pricing once an operator turn is approved.
//
// They are also the reason `write_discounts` and `write_products` sit in the
// requested scope set. An older grant is short of them, so the tool says which
// scope is missing instead of letting Shopify answer with a 403.

const FLASH_SALE_SCOPES = ['write_discounts'] as const;
const VARIANT_FLASH_SALE_SCOPES = ['write_discounts', 'read_products'] as const;
const REPRICE_SCOPES = ['write_products'] as const;

interface ShopContext {
  shopify: ShopifyContext;
  grantedScopes: readonly string[];
}

export async function loadShopContext(organizationId: string): Promise<ShopContext | null> {
  const integration = await db.integration.findFirst({
    where: { organizationId, platform: 'shopify' },
    select: { ...SHOPIFY_ACCESS_SELECT, metadata: true },
  });
  const shopify = integration ? await shopifyContextFor(integration) : null;
  if (!integration || !shopify) return null;
  return {
    shopify,
    grantedScopes: recordedShopifyScopes(integration.metadata) ?? [],
  };
}

function missingScopeError(granted: readonly string[], required: readonly string[]): string {
  const unmet = unmetScopes(granted, required);
  return `Error: this store's Shopify connection does not grant ${unmet.join(', ')}. `
    + 'Reconnect Shopify from Settings to enable this.';
}

function withExecutionIdentity(
  shopify: ShopifyContext,
  runtimeShopify: ShopifyContext | undefined,
): ShopifyContext {
  return {
    ...shopify,
    ...(runtimeShopify?.operationId ? { operationId: runtimeShopify.operationId } : {}),
    ...(runtimeShopify?.executionId ? { executionId: runtimeShopify.executionId } : {}),
  };
}

function shopScopeRejection(
  shopify: ShopifyContext,
  tool: 'create_flash_sale' | 'end_flash_sale' | 'set_variant_prices',
  message: string,
): ReturnType<typeof toolPolicyBlock> {
  const result = toolPolicyBlock(message);
  if (!shopify.operationId || !shopify.executionId) return result;
  const receipt: ReceiptV1 = {
    version: 1,
    operationId: shopify.operationId,
    executionId: shopify.executionId,
    tool,
    target: { kind: 'shop', id: shopify.shop },
    observedAt: new Date().toISOString(),
    providerReference: null,
    outcome: 'rejected',
    code: 'missing_shopify_scope',
  };
  return { ...result, receipt };
}

const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/;

// The merchant names a sale's end in their store's own time; Shopify takes an
// instant. Read again when the approved sale starts, so a later yes still ends
// it when they said.
function saleEnd(raw: string, timeZone: string): Date {
  const match = LOCAL_DATE_TIME.exec(raw.trim());
  if (!match) throw new ShopifyInputError('ends_at must be a date and time such as 2026-12-06T23:59.');
  const [year, month, day, hour, minute] = match.slice(1).map(Number) as [number, number, number, number, number];
  const end = storeLocalInstant(timeZone, { year, month, day }, { hour, minute });
  if (end.getTime() <= Date.now()) {
    throw new ShopifyInputError('That end has already passed, so nothing was started.');
  }
  return end;
}

function endLabel(end: Date, timeZone: string): string {
  const format = (zone: string) => new Intl.DateTimeFormat('en-US', {
    timeZone: zone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }).format(end);
  try {
    return format(timeZone);
  } catch {
    return format('UTC');
  }
}

function variantGid(id: string): string {
  return id.startsWith('gid://') ? id : `gid://shopify/ProductVariant/${id}`;
}

async function requireShopContext(organizationId: string): Promise<ShopContext> {
  const shop = await loadShopContext(organizationId);
  if (!shop) throw new ShopifyInputError('no Shopify integration is connected.');
  return shop;
}

export function buildOperatorShopTools(
  params: { organizationId: string },
): Record<string, AgentToolDefinition> {
  const { organizationId } = params;

  const createFlashSaleTool = defineTool({
    name: 'create_flash_sale',
    description:
      'Start a time-limited sale. Set applies_to to "entire_catalog" for a storewide sale — one discount covering every product, so it needs no variant list — or to "variants" to name individual variants. Every sale expires: give its end as a date and time in the store\'s timezone. Prices are never edited, so ending the sale restores them exactly, whatever it covered. For the variants form, use get_inventory_status or search_shopify_products first to resolve variant IDs. Unless the merchant has already named the sale, ask whether they want to name it before starting it; if they do not, omit name.',
    fields: {
      applies_to: stringArg('What the sale covers: "entire_catalog" for every product in the store, or "variants" for a named list.', { required: true, enum: ['entire_catalog', 'variants'] }),
      variant_ids: stringArg('Comma-separated Shopify variant IDs, each either the bare number or the full gid. Required when applies_to is "variants"; omit it for a storewide sale.'),
      discount_percentage: numberArg('Percent off, 1-100.', { required: true }),
      ends_at: stringArg('When the sale ends, in the store\'s timezone, as "2026-12-06T23:59". Midnight at the end of a day is 00:00 on the next day.', { required: true }),
      approval_change: stringArg('Runtime-supplied account of the change, for approval.', { runtimeOnly: true }),
      name: stringArg('The merchant\'s name for the sale, which shoppers see at checkout. Omitted, the sale gets a generic name such as "20% off everything".'),
    },
    category: 'action',
    group: 'product',
    capabilities: [],
    requiredScopes: FLASH_SALE_SCOPES,
    requiredReceiptVersion: 1,
    policy: { waitsForYes: true },
    ...OPERATOR_TOOL_LABELS.create_flash_sale,
    describeHeldChange: async (input, _ctx, settings) => {
      const timeZone = storeTimeZone(settings);
      const end = saleEnd(input.ends_at, timeZone);
      let covers = 'everything in the store';
      if (input.applies_to === 'variants') {
        const ids = (input.variant_ids ?? '').split(',').map((id) => id.trim()).filter(Boolean).map(variantGid);
        if (ids.length === 0) throw new ShopifyInputError('name the variants the sale covers.');
        const { variants } = await loadVariantPrices((await requireShopContext(organizationId)).shopify, ids);
        if (variants.length !== ids.length) throw new ShopifyInputError('some of those variants are not in this store.');
        covers = variants.map((variant) => variant.title ?? variant.variantId).join(', ');
      }
      const title = input.name?.trim() ? `"${input.name.trim()}"` : 'a sale';
      return `Start ${title}: ${input.discount_percentage}% off ${covers}, from your yes until ${endLabel(end, timeZone)}`;
    },
    execute: async (input: { applies_to: FlashSaleScope; variant_ids?: string; discount_percentage: number; ends_at: string; name?: string }, ctx, settings) => {
      const shop = await loadShopContext(organizationId);
      if (!shop) return toolError('Error: no Shopify integration connected.');
      const executionShopify = withExecutionIdentity(shop.shopify, ctx.shopify ?? undefined);
      const requiredScopes = input.applies_to === 'variants'
        ? VARIANT_FLASH_SALE_SCOPES
        : FLASH_SALE_SCOPES;
      if (!grantCoversScopes(shop.grantedScopes, requiredScopes)) {
        return shopScopeRejection(
          executionShopify,
          'create_flash_sale',
          missingScopeError(shop.grantedScopes, requiredScopes),
        );
      }
      let endsAt: Date;
      try {
        endsAt = saleEnd(input.ends_at, storeTimeZone(settings));
      } catch (error) {
        if (error instanceof ShopifyInputError) return toolPolicyBlock(`Error: ${error.message}`);
        throw error;
      }
      const variantIds = (input.variant_ids ?? '').split(',').map((id) => id.trim()).filter(Boolean);
      const payload: CreateFlashSaleInput = {
        applies_to: input.applies_to,
        ...(variantIds.length > 0 ? { variant_ids: variantIds } : {}),
        discount_percentage: input.discount_percentage,
        ends_at: endsAt.toISOString(),
        ...(input.name ? { name: input.name } : {}),
      };
      return createFlashSale(payload, executionShopify);
    },
  });

  const listFlashSalesTool = defineTool({
    name: 'list_flash_sales',
    description: 'List the store\'s currently active automatic discounts and their IDs before choosing one to end.',
    fields: {},
    category: 'read',
    group: 'product',
    capabilities: [],
    requiredScopes: FLASH_SALE_SCOPES,
    ...OPERATOR_TOOL_LABELS.list_flash_sales,
    execute: async () => {
      const shop = await loadShopContext(organizationId);
      if (!shop) return toolError('Error: no Shopify integration connected.');
      if (!grantCoversScopes(shop.grantedScopes, FLASH_SALE_SCOPES)) {
        return toolError(missingScopeError(shop.grantedScopes, FLASH_SALE_SCOPES));
      }
      const running = await listFlashSales(shop.shopify);
      if (running.length === 0) {
        return toolNotFound('Checked this store\'s automatic discounts: none are currently active.');
      }
      const lines = running.map((sale) => (
        `- ${sale.title} (${sale.id})${sale.endsAt ? ` ends ${sale.endsAt}` : ''}`
      ));
      return toolOk(
        ['Running automatic discounts — call end_flash_sale with one of these IDs:', ...lines]
          .join('\n'),
        { sales: running },
      );
    },
  });

  const endFlashSaleTool = defineTool({
    name: 'end_flash_sale',
    description:
      'End one running sale immediately by its Shopify automatic discount ID. Use list_flash_sales first if you do not know the ID. Ending a sale restores the original prices exactly, because no price was ever changed.',
    fields: {
      flash_sale_id: stringArg('The Shopify automatic discount ID to end.', { required: true, nonBlank: true }),
      approval_change: stringArg('Runtime-supplied account of the change, for approval.', { runtimeOnly: true }),
    },
    category: 'action',
    group: 'product',
    capabilities: [],
    requiredScopes: FLASH_SALE_SCOPES,
    requiredReceiptVersion: 1,
    policy: { waitsForYes: true },
    ...OPERATOR_TOOL_LABELS.end_flash_sale,
    describeHeldChange: async (input) => {
      const raw = input.flash_sale_id.trim();
      const running = await listFlashSales((await requireShopContext(organizationId)).shopify);
      const sale = running.find((entry) => entry.id === raw || entry.id.endsWith(`/${raw}`));
      if (!sale) throw new ShopifyInputError('no running sale has that ID.');
      return `End "${sale.title}" now, which puts its prices back to normal`;
    },
    execute: async (input: EndFlashSaleInput, ctx) => {
      const shop = await loadShopContext(organizationId);
      if (!shop) return toolError('Error: no Shopify integration connected.');
      const executionShopify = withExecutionIdentity(shop.shopify, ctx.shopify ?? undefined);
      if (!grantCoversScopes(shop.grantedScopes, FLASH_SALE_SCOPES)) {
        return shopScopeRejection(
          executionShopify,
          'end_flash_sale',
          missingScopeError(shop.grantedScopes, FLASH_SALE_SCOPES),
        );
      }
      return endFlashSale(input, executionShopify);
    },
  });

  const setVariantPricesTool = defineTool({
    name: 'set_variant_prices',
    description:
      'Permanently change the price of specific variants. Each variant is named with its own new price, as "variantId=price" pairs, and the previous prices come back in the result — call list_recent_changes to read them again later rather than recalling them. That record is the only way back, which is why a collection or the whole catalog cannot be repriced in one call the way a sale can cover one: undoing it is a second bulk write that can half-fail. For a temporary markdown use create_flash_sale instead — it expires on its own and needs no undo.',
    fields: {
      prices: stringArg('Comma-separated variantId=price pairs. The variant ID may be the bare number or the full gid, e.g. "1234567=19.99" or "gid://shopify/ProductVariant/1234567=19.99".', { required: true }),
      approval_change: stringArg('Runtime-supplied account of the change, for approval.', { runtimeOnly: true }),
    },
    category: 'action',
    group: 'product',
    capabilities: [],
    requiredScopes: REPRICE_SCOPES,
    requiredReceiptVersion: 1,
    policy: { waitsForYes: true },
    ...OPERATOR_TOOL_LABELS.set_variant_prices,
    describeHeldChange: async (input) => {
      const parsed = parsePricePairs(input.prices);
      if ('error' in parsed) throw new ShopifyInputError(parsed.error.replace(/^Error: /, ''));
      const ids = parsed.prices.map((entry) => variantGid(entry.variant_id));
      const { currency, variants } = await loadVariantPrices((await requireShopContext(organizationId)).shopify, ids);
      const byId = new Map(variants.map((variant) => [variant.variantId, variant]));
      const changes = parsed.prices.map((entry, index) => {
        const variant = byId.get(ids[index]!);
        if (!variant) throw new ShopifyInputError(`variant ${entry.variant_id} is not in this store.`);
        const from = variant.price ? ` from ${formatMoney(variant.price, currency, { exact: true })}` : '';
        return `${variant.title ?? entry.variant_id}${from} to ${formatMoney(entry.price, currency, { exact: true })}`;
      });
      return `Change the price of ${changes.join('; ')}`;
    },
    execute: async (input: { prices: string }, ctx) => {
      const shop = await loadShopContext(organizationId);
      if (!shop) return toolError('Error: no Shopify integration connected.');
      const executionShopify = withExecutionIdentity(shop.shopify, ctx.shopify ?? undefined);
      if (!grantCoversScopes(shop.grantedScopes, REPRICE_SCOPES)) {
        return shopScopeRejection(
          executionShopify,
          'set_variant_prices',
          missingScopeError(shop.grantedScopes, REPRICE_SCOPES),
        );
      }
      const parsed = parsePricePairs(input.prices);
      if ('error' in parsed) {
        const result = toolPolicyBlock(parsed.error);
        if (!executionShopify.operationId || !executionShopify.executionId) return result;
        const receipt: ReceiptV1 = {
          version: 1,
          operationId: executionShopify.operationId,
          executionId: executionShopify.executionId,
          tool: 'set_variant_prices',
          target: { kind: 'shop', id: executionShopify.shop },
          observedAt: new Date().toISOString(),
          providerReference: null,
          outcome: 'rejected',
          code: 'invalid_variant_price_input',
        };
        return { ...result, receipt };
      }
      const payload: SetVariantPricesInput = { prices: parsed.prices };
      return setVariantPrices(payload, executionShopify);
    },
  });

  return {
    [createFlashSaleTool.name]: createFlashSaleTool,
    [listFlashSalesTool.name]: listFlashSalesTool,
    [endFlashSaleTool.name]: endFlashSaleTool,
    [setVariantPricesTool.name]: setVariantPricesTool,
  };
}

/**
 * `variantId=price` pairs. A malformed pair is refused rather than skipped: a
 * silently dropped variant is a reprice the merchant thinks happened.
 */
export function parsePricePairs(
  raw: string,
): { prices: { variant_id: string; price: number }[] } | { error: string } {
  const prices: { variant_id: string; price: number }[] = [];
  for (const pair of raw.split(',').map((part) => part.trim()).filter(Boolean)) {
    const separator = pair.lastIndexOf('=');
    if (separator <= 0) {
      return { error: `Error: "${pair}" is not a variantId=price pair, so nothing was repriced.` };
    }
    const variantId = pair.slice(0, separator).trim();
    const price = Number.parseFloat(pair.slice(separator + 1).trim());
    if (!variantId || !Number.isFinite(price) || price < 0) {
      return { error: `Error: "${pair}" is not a variantId=price pair, so nothing was repriced.` };
    }
    prices.push({ variant_id: variantId, price });
  }
  if (prices.length === 0) {
    return { error: 'Error: no variants were named, so nothing was repriced.' };
  }
  return { prices };
}
