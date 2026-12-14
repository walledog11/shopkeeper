import { randomUUID } from "node:crypto";
import { buildSplitCachedSystemPrompt } from "./ai/anthropic.js";
import { pickModel } from "./ai/index.js";
import { recordAgentTurnUsage } from "./agent-actions.js";
import type { AgentContext } from "./agent-context.js";
import { runAgentLoop, type RunAgentLoopParams } from "./agent-loop.js";
import {
  hasUnresolvedShopifyCustomer,
  isGuestOnlyTool,
  isStorefrontContext,
  storefrontToolNames,
} from "./guest-policy.js";
import { isOperatorChannel } from "./intent.js";
import logger from "./logger.js";
import { buildMessageHistory } from "./message-history.js";
import { decidePlannerTier, isLowRiskPlanOutcome } from "./planner-model-tier.js";
import {
  appendInitialPlanningSignals,
  appendPlanningReadSignals,
} from "./planner-read-tools.js";
import { applyEscalationRouting } from "./escalation-materialization.js";
import { AWAIT_CUSTOMER_PHOTO_TOOL, damageEvidenceState } from "./damage-evidence.js";
import { orderVerificationState, verifiedOrderRefs } from "./order-verification.js";
import { buildPlanRoutingEvidence, completesAtMerchantFollowUp, kbMissNeedsMerchant } from "./planner-evidence.js";
import { decideAutonomy } from "./autonomy.js";
import { recordMerchantPreferenceUsage } from "./merchant-preferences.js";
import { detectUngroundedReplyText } from "./plan-grounding.js";
import { unfillableReplyPlaceholders, validatePlan } from "./plan-validation.js";
import { buildPlanSignals, replyPromisesUnownedFollowUp } from "./plan-signals.js";
import { buildPlanSteps } from "./planner-steps.js";
import { deriveProposalCommunication } from "./proposal-communication.js";
import { readStoreFacts } from "./merchant-answer-kb.js";
import { merchantAnswerSlotsInCalls, withStoreAnswers } from "./reply-placeholders.js";
import { buildSystemPromptParts } from "./prompt.js";
export { DISCOVERY_TOOL_NAME } from "./planner-tool-selection.js";
import { requireDurableAgentRuntime } from "./runtime-modes.js";
import { TOKEN_BUDGET, DEFAULT_MAX_ITERATIONS } from "./run-policy.js";
import { resolveAgentSettings } from "./settings.js";
import {
  exchangeApprovalLineItems,
  orderEditApprovalLineItems,
  returnApprovalLineItems,
} from "./shopify/approval-line-items.js";
import { quoteWriteForApproval } from "./approval-quotes.js";
import type { AgentToolDefinition } from "./tools/registry/types.js";
import { isShopifyRefusal } from "./shopify/client.js";
import { ShopifyInputError } from "./shopify/validation.js";
import { enforceSpendCap } from "./spend.js";
import {
  parseToolInput,
  selectAgentTools,
  AWAIT_ORDER_VERIFICATION_TOOL,
  ToolInputValidationError,
  type CreateExchangeInput,
  type CreateReturnInput,
  type EditShopifyOrderInput,
} from "./tools/registry/index.js";
import {
  DISCOVERY_TOOL_NAME,
  runCapabilityDiscovery,
  selectPlanningTools,
} from "./planner-tool-selection.js";
import type { AgentPlan, MerchantContinuationKind, OrgSettings, PlanRoutingEvidence, ProducedPlanSignalCode } from "./types.js";
import { createModelUsageMetrics, hashInstructionForLog } from "./usage.js";
import {
  CONTEXT_BUDGETS,
  truncateContextText,
} from "./context-budget.js";

// Planning is a capture-mode run: one loop on the judgment tier, reads execute
// for real, mutative + terminal tools are recorded instead of executed, and the
// loop ends when the model proposes a terminal tool. No side effects. Phase 3
// routing classifies the finalized plan afterwards without editing its tool calls.
export interface PlanAgentOptions {
  // Set by callers whose instruction the merchant typed, rather than one
  // derived from the customer's own message. Intent narrowing is inferred from
  // what the customer said, so it must not gate a tool the merchant named.
  merchantInstruction?: boolean;
  /** Set by the host after claiming the merchant's question or proposal wait. */
  merchantContinuation?: MerchantContinuationKind;
  /** Refuses a persisted task on a retired runtime before model work. */
  runtimeVersion?: number;
  /**
   * Set by the attempt that follows an approved message the executor withheld.
   * It may only read and draft, and its plan always goes to the merchant.
   */
  withheldMessageFollowUp?: boolean;
}

const KB_MISS_REPLY_REFUSAL =
  "Not sent. Your knowledge base search found nothing on this, so you have no store information to answer from. Do not answer from general knowledge. Call ask_operator with the specific fact you need from the merchant, or escalate_to_human.";

const DAMAGE_PHOTO_ASK_REFUSAL =
  "Not sent. The customer reports a damaged or defective item and has not sent a photo. Call await_customer_photo with the reply that asks for one, and propose no compensation.";

const ORDER_VERIFICATION_ASK_REFUSAL =
  "Not sent. The sender has not confirmed an order is theirs. Call await_order_verification beside the reply that asks: with order_name when asking for the email address or shipping zip on that order, without it when asking which order. Propose nothing for the order yet, or call escalate_to_human if they cannot give either.";

function unfillablePlaceholderRefusal(placeholders: readonly string[], offersDiscovery: boolean): string {
  const tokens = placeholders.map(name => `{{${name}}}`).join(", ");
  return `Not sent. This reply uses ${tokens}, which no action in your plan can fill: a placeholder takes its value from the one approved action that produces it. Propose the action the reply describes${offersDiscovery ? ` (call ${DISCOVERY_TOOL_NAME} first if it is not in your tools)` : ""}, then send the reply, or write the reply without the placeholder.`;
}

const TERSE_REFERENT = /^(?:yes|yeah|yep|yup|ok(?:ay)?|sure|go ahead|do it|that one|it)[.!?\s]*$/i;

function isAmbiguousCustomerFollowUp(ctx: AgentContext): boolean {
  const facts = ctx.classifierSignals?.requestFacts;
  if (
    !facts
    || facts.ask !== "other"
    || facts.subject !== null
    || facts.order !== null
    || facts.alternative !== null
  ) {
    return false;
  }
  const latestCustomerText = [...ctx.recentMessages]
    .reverse()
    .find((message) => message.senderType === "customer")
    ?.contentText
    ?.trim();
  return Boolean(latestCustomerText && TERSE_REFERENT.test(latestCustomerText));
}

// Writes that act on line items the model chose by ID. Their approval names
// the items, as Shopify does, from the runtime-only `approval_line_items`.
const LINE_ITEM_WRITES = new Set([
  "create_partial_refund",
  "create_return",
  "create_exchange",
  "edit_shopify_order",
]);

interface BoundApprovalFacts {
  rawToolCalls: AgentPlan["rawToolCalls"];
  /** Line-item writes whose target Shopify does not show, so nothing true names it. */
  unnamedTargetIds: Set<string>;
  /** Writes Shopify refused to quote: an order it can't price, a gift card's customer it doesn't have. */
  refusedQuoteIds: Set<string>;
}

// Only the runtime names a target, so a value the model wrote is dropped
// wherever the field appears, bound or not.
function withoutAuthoredLineItems(call: AgentPlan["rawToolCalls"][number]): AgentPlan["rawToolCalls"][number] {
  const input = call.input;
  if (!LINE_ITEM_WRITES.has(call.name) || !input || typeof input !== "object" || !("approval_line_items" in input)) {
    return call;
  }
  const rest = { ...(input as Record<string, unknown>) };
  delete rest.approval_line_items;
  return { ...call, input: rest };
}

async function bindProviderApprovalFacts(
  ctx: AgentContext,
  rawToolCalls: AgentPlan["rawToolCalls"],
): Promise<BoundApprovalFacts> {
  const shopify = ctx.shopify;
  const unnamedTargetIds = new Set<string>();
  const refusedQuoteIds = new Set<string>();
  const bound = await Promise.all(rawToolCalls.map(async (authored) => {
    const call = withoutAuthoredLineItems(authored);
    if (!shopify) return call;
    if (
      call.name !== "create_refund"
      && call.name !== "cancel_order"
      && call.name !== "create_gift_card"
      && !LINE_ITEM_WRITES.has(call.name)
    ) return call;
    if (
      call.name === "create_refund"
      && typeof (call.input as { amount?: unknown })?.amount === "string"
      && (call.input as { amount: string }).amount.trim()
    ) {
      // Compatibility for legacy/model-authored plans. New prompts omit this;
      // execution still re-quotes and refuses any mismatch.
      return call;
    }
    let parsed: unknown;
    try {
      parsed = parseToolInput(call.name, call.input);
    } catch (error) {
      // Plan validation owns malformed model input. Do not turn its useful
      // invalid-plan evidence into an unrelated provider-preflight failure.
      if (error instanceof ToolInputValidationError) return call;
      throw error;
    }
    try {
      const quoted = await quoteWriteForApproval(call.name, parsed, shopify);
      if (quoted) return { ...call, input: quoted };
    } catch (error) {
      // Shopify's answer rules the step out: the order can't be priced as it
      // stands, the gift card's customer isn't in the store, or Shopify refused
      // the request itself. Planning again gets the same answer, so the plan is
      // kept for the merchant, unable to run. A failure Shopify might not repeat
      // still fails the attempt, which retries.
      if (!(error instanceof ShopifyInputError) && !isShopifyRefusal(error)) throw error;
      logger.warn(
        { orgId: ctx.orgId, threadId: ctx.thread.id, tool: call.name, err: error instanceof Error ? error.message : String(error) },
        "[planner] Shopify refused to quote a write; the plan can't be approved",
      );
      refusedQuoteIds.add(call.id);
      return call;
    }
    const lineItems = call.name === "create_return"
      ? await returnApprovalLineItems(parsed as CreateReturnInput, shopify)
      : call.name === "create_exchange"
        ? await exchangeApprovalLineItems(parsed as CreateExchangeInput, shopify)
        : await orderEditApprovalLineItems(parsed as EditShopifyOrderInput, shopify);
    if (!lineItems) {
      unnamedTargetIds.add(call.id);
      return call;
    }
    return { ...call, input: { ...(parsed as Record<string, unknown>), approval_line_items: lineItems } };
  }));
  return { rawToolCalls: bound, unnamedTargetIds, refusedQuoteIds };
}


// A blank the store has already answered is filled from that saved answer, so
// the card shows it and the approval binds it; only an unanswered blank is
// asked. A blank answer the model wrote itself is dropped first. Reading Memory
// as free text left this to the model, which drafted a blank beside the saved
// answer it had been given (2026-11-03).
async function bindStoreAnswers(
  orgId: string,
  rawToolCalls: AgentPlan["rawToolCalls"],
): Promise<AgentPlan["rawToolCalls"]> {
  const unbound = rawToolCalls.map((call) => withStoreAnswers(call, {}));
  if (merchantAnswerSlotsInCalls(unbound).length === 0) return unbound;
  const saved = await readStoreFacts(orgId).catch((error: unknown) => {
    logger.warn(
      { err: error instanceof Error ? error.message : String(error), orgId },
      "[planner] Saved blank answers not read; the card asks for them",
    );
    return {};
  });
  return unbound.map((call) => withStoreAnswers(call, saved));
}

export async function planAgent(
  ctx: AgentContext,
  instruction: string,
  settings?: OrgSettings,
  options?: PlanAgentOptions,
): Promise<AgentPlan> {
  const startedAt = Date.now();
  const usageTotals = createModelUsageMetrics();
  const instructionHash = hashInstructionForLog(instruction);
  const modelInstruction = truncateContextText(instruction, CONTEXT_BUDGETS.instructionChars);
  const operatorMode = isOperatorChannel(ctx.thread.channelType);
  const historyWindow = operatorMode ? ctx.recentMessages.slice(-4) : ctx.recentMessages;
  const baseMessages = buildMessageHistory(historyWindow, modelInstruction, {
    segregateUntrusted: !operatorMode,
    ...(!operatorMode && ctx.currentCustomerMessageIds
      ? { currentCustomerMessageIds: ctx.currentCustomerMessageIds } : {}),
  });
  // Decided once so the prompt describes the tool set the model is offered.
  requireDurableAgentRuntime(options?.runtimeVersion);
  const resolvedSettings = resolveAgentSettings(settings);
  // Customer-originated planning only. A merchant who instructs, answers or
  // revises is already the person a missing photo would hand the claim to, and
  // a withheld-message follow-up proposes no compensation at all.
  const customerOriginated = !operatorMode
    && !options?.merchantInstruction
    && !options?.merchantContinuation
    && !options?.withheldMessageFollowUp;
  // A direct-message sender confirms the order before anything about it is
  // discussed or proposed, a photo request included.
  const orderVerification = customerOriginated ? orderVerificationState(ctx) : null;
  const orderUnconfirmed = orderVerification !== null && orderVerification.kind !== "verified";
  const asksOrderVerification = orderVerification?.kind === "asked" || orderVerification?.kind === "ask";
  // Routing and review read the claim's photo state whatever the order's
  // confirmation, so compensation proposed for an unconfirmed damage claim still
  // escalates; the photo is only asked for once the order is confirmed.
  const askedAbout = orderVerification?.kind === "verified"
    ? orderVerification.resumedRequest
    : orderVerification?.kind === "ask" || orderVerification?.kind === "asked"
      ? orderVerification.pendingRequest
      : null;
  const damageEvidence = customerOriginated
    ? damageEvidenceState(ctx, resolvedSettings, askedAbout?.facts ?? null)
    : null;
  const damagePhotoAsk = orderUnconfirmed ? null : damageEvidence;
  // The customer answered what the agent asked them for: the zip that confirmed
  // the order, on the turn it lands, or the photo of the damage.
  const answersAgentAsk = (orderVerification?.kind === "verified" && orderVerification.resumedRequest !== null)
    || (damageEvidence?.kind === "photos" && Boolean(ctx.requestEvidence?.photoRequestedAt));
  const { stable, volatile } = buildSystemPromptParts(ctx, settings, {
    exactDraftProposal: true, damageEvidence: damagePhotoAsk, orderVerification,
  });
  const systemPromptBlocks = buildSplitCachedSystemPrompt(stable, volatile);

  // A merchant-answer replan must reply to the customer with the supplied answer,
  // never re-park the ticket — so drop ask_operator from its tool set.
  const merchantAnswerReplan = options?.merchantContinuation === "answer";
  // A storefront shopper plans against their allowlist — the guest set, or the
  // verified set once they proved control of the email on an order. Narrowing
  // here rather than at execution means the model never drafts a plan step it
  // would be refused for, so the shopper is never promised a lookup that cannot
  // happen.
  const storefrontTools = storefrontToolNames(ctx);
  const grantedScopes = ctx.shopify?.grantedScopes ?? null;
  // The guest-safe shipping read is admitted to a thread whose sender is tied to
  // no Shopify customer — the same condition that makes a plan built on the
  // fuller order reads cost the merchant an approval. Without it the agent's
  // only way to answer "where is my order" on a social DM is a read that
  // discloses the order's personal detail, which is why every such question
  // reached the merchant.
  const unresolvedCustomer = hasUnresolvedShopifyCustomer(ctx, operatorMode);
  let availableTools = storefrontTools
    ? selectAgentTools(settings, storefrontTools, grantedScopes)
    : selectAgentTools(settings, null, grantedScopes)
        .filter((tool) => unresolvedCustomer || !isGuestOnlyTool(tool.name));
  if (merchantAnswerReplan) {
    availableTools = availableTools.filter(tool => tool.name !== "ask_operator");
  }
  // Offered only while a damage claim still needs its photo asked for, so every
  // other turn keeps a byte-identical tool list and prompt cache.
  availableTools = availableTools.filter(tool => (
    (tool.name !== AWAIT_CUSTOMER_PHOTO_TOOL || damagePhotoAsk?.kind === "ask")
    && (tool.name !== AWAIT_ORDER_VERIFICATION_TOOL || asksOrderVerification)
  ));
  const toolSelection = selectPlanningTools({
    availableTools,
    classifierSignals: ctx.classifierSignals,
    requestSourceMessageId: ctx.thread.requestSourceMessageId,
    latestCustomerMessageId: ctx.thread.latestCustomerMessageId,
    operatorMode,
    storefrontMode: Boolean(storefrontTools),
    merchantAnswerReplan,
    merchantInstruction: options?.merchantInstruction === true,
    ambiguousCustomerFollowUp: isAmbiguousCustomerFollowUp(ctx),
    withheldMessageFollowUp: options?.withheldMessageFollowUp === true,
    answersAgentAsk,
  });
  // Discovery applies only when this selection actually offers it.
  const offersDiscovery = toolSelection.tools.some((tool) => tool.name === DISCOVERY_TOOL_NAME);

  await enforceSpendCap(ctx.orgId, resolvedSettings);

  logger.info({
    orgId: ctx.orgId,
    threadId: ctx.thread.id,
    purpose: "agent_plan",
    channelType: ctx.thread.channelType,
    messageCount: baseMessages.length,
    toolCount: toolSelection.tools.length,
    tools: toolSelection.tools.map(tool => tool.name),
    toolSelectionBucket: toolSelection.bucket,
    toolSelectionReason: toolSelection.reason,
    toolSelectionNarrowed: toolSelection.narrowed,
    instructionLength: instruction.length,
    modelInstructionLength: modelInstruction.length,
    instructionHash,
  }, "[agent:plan] start");

  if (ctx.merchantPreferences?.length) {
    void recordMerchantPreferenceUsage(
      ctx.orgId,
      ctx.merchantPreferences.map((preference) => preference.id),
    ).catch((error) => {
      logger.warn({
        orgId: ctx.orgId,
        threadId: ctx.thread.id,
        err: error,
      }, "[agent:plan] merchant preference usage write failed");
    });
  }

  const maxIterations = resolvedSettings.maxIterations > 0
    ? resolvedSettings.maxIterations
    : DEFAULT_MAX_ITERATIONS;
  // A fresh copy per attempt: runAgentLoop appends assistant and tool-result
  // turns to this array in place, so handing the same one to a re-plan would
  // replay the discarded attempt's half-finished turns into the next model and
  // the API rejects the sequence ("tool_use ids without tool_result blocks").
  const planningSignal = AbortSignal.timeout(120_000);
  // A reply drafted after the knowledge base came up empty is written from
  // nothing the store told us. Refuse it inside the turn so the model asks the
  // merchant for the missing fact, rather than parking a draft behind a question
  // the model never wrote.
  //
  // A photo request is recorded by the step beside the reply that makes it, or
  // the customer's next message cannot be read as the answer to it. The loop
  // ends at the reply, so a reply proposed without that step goes back once.
  const refuseReply: RunAgentLoopParams["captureRefuseReply"] = (proposal) => {
    if (kbMissNeedsMerchant({
      ctx,
      merchantContinuation: options?.merchantContinuation,
      rawToolCalls: proposal.rawToolCalls,
      readBlocks: proposal.readBlocks,
      readStatusMap: proposal.readStatus,
    })) {
      return KB_MISS_REPLY_REFUSAL;
    }
    if (
      damagePhotoAsk?.kind === "ask"
      && !proposal.rawToolCalls.some(call => call.name === AWAIT_CUSTOMER_PHOTO_TOOL)
    ) {
      return DAMAGE_PHOTO_ASK_REFUSAL;
    }
    if (
      asksOrderVerification
      && !proposal.rawToolCalls.some(call => (
        call.name === AWAIT_ORDER_VERIFICATION_TOOL || call.name === "escalate_to_human"
      ))
    ) {
      return ORDER_VERIFICATION_ASK_REFUSAL;
    }
    // Validation would refuse this plan after the turn, when the action the
    // reply promises can no longer be proposed.
    const unfillable = [...new Set(proposal.rawToolCalls
      .filter(call => call.name === "send_reply")
      .flatMap(call => unfillableReplyPlaceholders(call, proposal.rawToolCalls)))];
    if (unfillable.length > 0) return unfillablePlaceholderRefusal(unfillable, offersDiscovery);
    return null;
  };
  // A return the merchant must finish, when the agent has nothing from the store
  // on how items go back, is already the whole plan: the turn ends there instead
  // of asking the merchant for a label Shopkeeper cannot use.
  const completeAtMerchantFollowUp: RunAgentLoopParams["captureCompleteTurn"] = (proposal) => (
    completesAtMerchantFollowUp({
      merchantDirected: options?.merchantInstruction === true,
      modelEndedTurn: proposal.modelEndedTurn,
      rawToolCalls: proposal.rawToolCalls,
      readBlocks: proposal.readBlocks,
      readStatusMap: proposal.readStatus,
    })
  );
  const runLoop = (model: string, tools = toolSelection.tools) => runAgentLoop({
    ctx,
    mode: "capture",
    tokenBudget: TOKEN_BUDGET,
    signal: planningSignal,
    beforeModelCall: () => enforceSpendCap(ctx.orgId, resolvedSettings),
    messages: [...baseMessages],
    systemPromptBlocks,
    tools,
    model,
    maxIterations,
    maxTokensPerCall: 4096,
    settings,
    usageTotals,
    captureReprompt: !operatorMode,
    captureRefuseReply: operatorMode ? undefined : refuseReply,
    captureCompleteTurn: operatorMode ? undefined : completeAtMerchantFollowUp,
    captureDiscovery: offersDiscovery
      ? {
        toolName: DISCOVERY_TOOL_NAME,
        // Candidates come from the set this actor is already authorized for —
        // the same set the widened retry used to plan against — so discovery
        // orders that set and never adds to it.
        resolve: (rawInput, activeToolNames) => runCapabilityDiscovery({
          authorizedTools: availableTools,
          activeToolNames,
          rawInput,
        }),
      }
      : undefined,
  });

  const tier = decidePlannerTier(ctx, { operatorMode });
  let loop = await runLoop(tier.useLowTier ? pickModel("agent_plan_low_risk") : pickModel("agent_run"));
  // The cheap tier is trusted to reply, ask, or escalate — nothing else. If it
  // proposed real work, throw the plan away and re-plan on the judgment tier
  // rather than let a mutative action be decided down-tier. Capture mode means
  // nothing was executed, so the discarded plan has no side effects; the cost of
  // being wrong is one wasted Haiku call.
  let tierDowngraded = tier.useLowTier;
  if (tier.useLowTier && !isLowRiskPlanOutcome(loop.rawToolCalls)) {
    logger.info({
      orgId: ctx.orgId,
      threadId: ctx.thread.id,
      purpose: "agent_plan",
      proposedToolCalls: loop.rawToolCalls.map(toolCall => toolCall.name),
      instructionHash,
    }, "[agent:plan] low-tier plan proposed non-trivial work — re-planning on judgment tier");
    tierDowngraded = false;
    loop = await runLoop(pickModel("agent_run"));
  }

  // The planner's model work ends here. Persisted like an operator turn's, so a
  // cold cache (the first call's 1h write) can be told apart from the cached
  // prefix being rebuilt mid-turn (a later 1h write, as discovery causes).
  try {
    await recordAgentTurnUsage({
      turnId: randomUUID(),
      orgId: ctx.orgId,
      threadId: ctx.thread.id,
      purpose: "agent_plan",
      channelType: ctx.thread.channelType,
      outcome: loop.stop,
      durationMs: Date.now() - startedAt,
      usage: usageTotals,
    });
  } catch (err) {
    // Never fatal: a metrics row, not part of the plan.
    logger.error({ err, orgId: ctx.orgId, threadId: ctx.thread.id }, "[agent:plan] failed to persist turn usage");
  }

  // Validate the model's captured proposal exactly as authored. An invalid plan
  // stays intact so the merchant can see what failed and routing cannot hide the
  // error by rewriting it into a different, executable plan. The one exception
  // is structural escalation evidence, which is derived from the merchant's data
  // and discards the proposal wholesale rather than repairing it.
  //
  // Shopify owns a full refund's balance on both runtimes. Exact-draft
  // proposals also bind item-refund pricing, the names of the line items a
  // write targets and who a gift card goes to. Execution quotes again and
  // refuses a changed amount before dispatch.
  const bound = await bindProviderApprovalFacts(ctx, loop.rawToolCalls);
  const { unnamedTargetIds, refusedQuoteIds } = bound;
  const authoredValidation = validatePlan({
    ctx,
    instruction,
    rawToolCalls: loop.rawToolCalls,
    readResults: Object.fromEntries(loop.readResults),
    singleCustomerMessage: true,
    unnamedTargetIds,
    refusedQuoteIds,
  });
  let validation = authoredValidation;
  let rawToolCalls = await bindStoreAnswers(ctx.orgId, bound.rawToolCalls);

  const signalCodes: ProducedPlanSignalCode[] = [];
  // Blocking, so `decideAutonomy` sends this draft to the merchant: a customer
  // message about a failed or unfinished approved action is never auto-sent.
  if (options?.withheldMessageFollowUp) signalCodes.push("approved_message_withheld");
  appendInitialPlanningSignals({ ctx, operatorMode, codes: signalCodes, damageEvidence });
  appendPlanningReadSignals({
    codes: signalCodes,
    readBlocks: loop.readBlocks,
    readResultsMap: loop.readResults,
    readStatusMap: loop.readStatus,
    recentOrders: ctx.recentOrders,
  });

  // Persist facts, not a derived disposition. The pure autonomy decision is
  // recomputed wherever the plan is surfaced or executed.
  let routingEvidence: PlanRoutingEvidence = {
    classifierState: "not_applicable",
    codes: [],
  };
  let routingDecision: ReturnType<typeof decideAutonomy>["kind"] | null = null;
  if (!operatorMode) {
    const built = buildPlanRoutingEvidence({
      ctx,
      rawToolCalls,
      readBlocks: loop.readBlocks,
      readStatusMap: loop.readStatus,
      readResultsMap: loop.readResults,
      settings: resolvedSettings,
      withheldMessageFollowUp: options?.withheldMessageFollowUp === true,
      merchantContinuation: options?.merchantContinuation,
      damageEvidence,
      orderVerification,
    });
    routingEvidence = built.evidence;
    signalCodes.push(...built.signalCodes);
    const originalSteps = buildPlanSteps(rawToolCalls);
    const originalSignals = buildPlanSignals(signalCodes, rawToolCalls, verifiedOrderRefs(ctx));
    const verdict = decideAutonomy({
      instruction,
      steps: originalSteps,
      rawToolCalls,
      signals: originalSignals,
      validation: authoredValidation,
      routingEvidence,
    }, resolvedSettings);
    routingDecision = verdict.kind;
    // `escalationReason` is set only by structural evidence, so this rewrites
    // the plan for a system-derived escalation and leaves a model-authored one
    // (`explicit_escalation`) exactly as proposed.
    if (verdict.kind === "escalate" && routingEvidence.escalationReason) {
      rawToolCalls = applyEscalationRouting(
        rawToolCalls,
        verdict.escalationReason ?? "Needs human review.",
        { keepReply: isStorefrontContext(ctx) },
      );
      // The merchant approves the plan that ships, and execution refuses an
      // invalid one — so validity has to describe the materialized calls, not
      // the discarded proposal. A kept storefront reply is re-checked here
      // rather than inherited.
      validation = validatePlan({
        ctx,
        instruction,
        rawToolCalls,
        readResults: Object.fromEntries(loop.readResults),
        singleCustomerMessage: true,
        unnamedTargetIds,
        refusedQuoteIds,
      });
    }
  }

  const steps = buildPlanSteps(rawToolCalls);
  // Severity is resolved here, against the finished tool calls: a plan the router
  // rewrote is the plan the merchant sees, and the one signals must describe.
  signalCodes.push(...validation.issues.map((issue) => issue.code));
  // A reply the claim check flags is held for the merchant with the flag on the
  // card, never made unapprovable (decision B). The check reads phrasing and
  // misreads true replies ("your shipping address" as a shipment), so it may
  // force review but never decide that a plan cannot run.
  if (detectUngroundedReplyText(rawToolCalls, { ctx, readResults: Object.fromEntries(loop.readResults) }).length > 0) {
    signalCodes.push("ungrounded_customer_reply");
  }
  // The model declares the promise on the reply, so this reads a field rather
  // than the wording. On an operator turn the merchant wrote the instruction.
  if (!operatorMode && replyPromisesUnownedFollowUp(rawToolCalls)) {
    signalCodes.push("reply_promises_follow_up");
  }
  const signals = buildPlanSignals(signalCodes, rawToolCalls, verifiedOrderRefs(ctx));
  const validationIssueCounts = validation.issues.reduce<Record<string, number>>((counts, issue) => {
    counts[issue.code] = (counts[issue.code] ?? 0) + 1;
    return counts;
  }, {});
  logger.info({
    orgId: ctx.orgId,
    threadId: ctx.thread.id,
    purpose: "agent_plan",
    durationMs: Date.now() - startedAt,
    iterations: loop.iterations,
    reprompted: loop.reprompted,
    loopStop: loop.stop,
    routingDecision,
    routingEvidenceCodes: routingEvidence.codes,
    damageEvidence: damageEvidence?.kind ?? null,
    orderVerification: orderVerification?.kind ?? null,
    classifierState: routingEvidence.classifierState,
    modelCalls: usageTotals.modelCalls,
    usageTotals,
    // Rollout observability: group by plannerTierReason to see which intents are
    // being downgraded, and watch plannerTierDowngraded against reply quality.
    plannerTierReason: tier.reason,
    plannerTierDowngraded: tierDowngraded,
    toolSelectionBucket: toolSelection.bucket,
    toolSelectionReason: toolSelection.reason,
    toolSelectionNarrowed: toolSelection.narrowed,
    toolSelectionInitialCount: toolSelection.tools.length,
    readToolCalls: loop.readBlocks.map(block => block.name),
    rawToolCallCount: rawToolCalls.length,
    rawToolCalls: rawToolCalls.map(toolCall => toolCall.name),
    visibleStepCount: steps.length,
    visibleSteps: steps.map(step => step.tool),
    signalCount: signals.length,
    signalCodes: signals.map(signal => signal.code),
    validationStatus: validation.status,
    validationIssueCodes: validation.issues.map(issue => issue.code),
    validationIssueCounts,
    // Keeps a discarded invalid proposal diagnosable once routing has replaced
    // it with a system-authored escalation.
    supersededValidationIssueCodes: validation === authoredValidation
      ? null
      : authoredValidation.issues.map(issue => issue.code),
    instructionHash,
  }, "[agent:plan] complete");

  const readResults = loop.readResults.size > 0
    ? Object.fromEntries(loop.readResults)
    : undefined;
  // Derived from the finished calls, after routing, because those are what the
  // merchant approves. Null only for a plan validation has already refused.
  const communication = !operatorMode
    ? deriveProposalCommunication(rawToolCalls, ctx.thread)
    : null;
  return {
    instruction,
    steps,
    rawToolCalls,
    readResults,
    signals: signals.length > 0 ? signals : undefined,
    validation,
    routingEvidence,
    ...(communication ? { communication } : {}),
    // Beside `damage_photo_attached`, which the same state raised.
    ...(damageEvidence?.kind === "photos" ? { damagePhotos: damageEvidence.photos } : {}),
  };
}

/**
 * The plan for a message the merchant's request already wrote out word for
 * word. It is validated like any captured proposal and binds the same exact
 * draft, but no model is asked to write it, so what the merchant approves is
 * what they (or the operator agent for them) wrote.
 */
export function planWrittenDraft(
  ctx: AgentContext,
  instruction: string,
  rawToolCalls: AgentPlan["rawToolCalls"],
  moduleTools?: Record<string, AgentToolDefinition>,
): AgentPlan {
  const communication = deriveProposalCommunication(rawToolCalls, ctx.thread);
  return {
    instruction,
    steps: buildPlanSteps(rawToolCalls, moduleTools),
    rawToolCalls,
    validation: validatePlan({ ctx, instruction, rawToolCalls, singleCustomerMessage: true, moduleTools }),
    routingEvidence: { classifierState: "not_applicable", codes: [] },
    ...(communication ? { communication } : {}),
  };
}
