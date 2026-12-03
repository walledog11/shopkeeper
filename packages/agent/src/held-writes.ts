import type { BaseAgentContext } from "./agent-context.js";
import { quoteWriteForApproval } from "./approval-quotes.js";
import { buildPlanSteps } from "./planner-steps.js";
import { formatShopifyToolError } from "./shopify/client.js";
import { ShopifyInputError } from "./shopify/validation.js";
import type { AgentToolDefinition } from "./tools/registry/types.js";
import { toolError, toolPolicyBlock, type ToolResult } from "./tools/result.js";
import type { OrgSettings, RawToolCall } from "./types.js";

// Fields only the runtime fills on a held call. A value the model wrote there
// is dropped before binding: a refund's amount is Shopify's balance, never a
// figure the model chose, and the change a card shows is the runtime's words.
const MODEL_DROPPED_FIELDS: Record<string, readonly string[]> = {
  create_refund: ["amount", "currency", "approval_shop_amount"],
};

/**
 * A write the merchant asked for by text, bound for their yes: its input
 * parsed as it would be to run, the runtime's facts bound in (Shopify's price,
 * or the module's own account of the change), and the exact change in words.
 * A refusal is what the merchant hears instead, and nothing is held.
 */
export async function bindHeldWrite(
  call: { id: string; name: string; input: unknown },
  definition: AgentToolDefinition,
  ctx: BaseAgentContext,
  settings: OrgSettings,
): Promise<{ call: RawToolCall; change: string } | { refusal: ToolResult }> {
  let parsed: Record<string, unknown>;
  try {
    parsed = { ...(definition.parse(call.input) as Record<string, unknown>) };
  } catch (error) {
    return { refusal: toolError(`Error: ${error instanceof Error ? error.message : String(error)}`) };
  }
  delete parsed.approval_change;
  for (const field of MODEL_DROPPED_FIELDS[call.name] ?? []) delete parsed[field];

  try {
    const quoted = ctx.shopify ? await quoteWriteForApproval(call.name, parsed, ctx.shopify) : null;
    const input = definition.describeHeldChange
      ? { ...parsed, approval_change: await definition.describeHeldChange(parsed, ctx, settings) }
      : quoted ?? parsed;
    const held = { id: call.id, name: call.name, input };
    const change = typeof input.approval_change === "string"
      ? input.approval_change
      : buildPlanSteps([held])[0]?.description ?? definition.labels.planStep;
    return { call: held, change };
  } catch (error) {
    if (error instanceof ShopifyInputError) {
      return { refusal: toolPolicyBlock(`Error: ${error.message} ${REFUSED_WRITE_REPORT}`) };
    }
    return { refusal: toolError(formatShopifyToolError("could not prepare this change", error)) };
  }
}

// After a write the store refused, the turn reports it rather than reaching for
// another way to move the money.
const REFUSED_WRITE_REPORT = "Nothing was held or changed. Tell them why in plain words and stop there: "
  + "don't offer a different change in its place or to try again.";

/** What the model hears for a held call: nothing has run, and what yes will run. */
export function heldWriteResult(change: string): string {
  return `Held for their yes, and nothing has changed yet: ${change}. `
    + "Your reply is followed by that change and how to approve it, so give it at most one short line, "
    + "such as \"Here's the change.\", and don't restate it or say it happened. Only their yes runs it: "
    + "don't call it again or approve it yourself. Don't draft a customer message about it until it has run.";
}

/** Ends a turn that held writes: each change, exactly as its yes will run it. */
export function heldWritesFooter(changes: readonly string[]): string {
  return changes.length === 1
    ? `Reply yes to run this: ${changes[0]}.`
    : `Reply yes to run these:\n${changes.map((change) => `- ${change}`).join("\n")}`;
}
