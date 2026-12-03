import { heldWritesFooter } from "./held-writes.js";
import { buildPlanSteps } from "./planner-steps.js";
import logger from "./logger.js";
import type { UnansweredLimitEvent } from "./observability/unanswered-limit.js";
import { randomUUID } from "node:crypto";
import {
  authorizeAgentActionDispatch,
  beginAgentActionAttempt,
  completeAgentActionAttempt,
  failAgentActionBeforeDispatch,
  markAgentActionSubmitted,
  type AgentActionTaskAuthority,
} from "./agent-actions.js";
import { buildCachedSystemPrompt, buildSplitCachedSystemPrompt } from "./ai/anthropic.js";
import { pickModel } from "./ai/index.js";
import type { MerchantAnswers, OrgSettings, ProposalCommunication, RawToolCall } from "./types.js";
import {
  AWAIT_ORDER_VERIFICATION_TOOL,
  selectAgentTools,
  TOOL_CATEGORIES,
  type AgentToolDefinition,
} from "./tools/registry/index.js";
import { buildSystemPromptParts, buildComposerAskPrompt } from "./prompt.js";
import { DRAFT_PLAN_TOOL } from "./composer-plan-handoff.js";
import { AWAIT_CUSTOMER_PHOTO_TOOL } from "./damage-evidence.js";
import { isOperatorChannel } from "./intent.js";
import { buildMessageHistory } from "./message-history.js";
import { runAgentLoop } from "./agent-loop.js";
import {
  hasUnresolvedShopifyCustomer,
  isGuestOnlyTool,
  isStorefrontAllowedTool,
  storefrontToolNames,
} from "./guest-policy.js";
import type { ActionEntry, BaseAgentContext, AgentResult } from "./agent-context.js";
import type { PersistedAgentAction } from "./agent-actions.js";
import { createModelUsageMetrics, hashInstructionForLog } from "./usage.js";
import { enforceSpendCap } from "./spend.js";
import {
  READ_TOOL_NAMES,
  TOKEN_BUDGET,
  resolveRunPolicy,
  type RunAgentPolicyOptions,
} from "./run-policy.js";
import {
  approvedActionsCompleteOutcome,
  selectExecutableApprovedToolCalls,
  summarizeApprovedDashboardActions,
} from "./run-approved-actions.js";
import {
  summarizeApprovalOnlyTurn,
  summarizeCommittedApproval,
  summarizeOperatorTurnDispatchFailure,
} from "./message-dispatch.js";
import {
  createAgentFailureRecorder,
  executeAgentToolCalls,
  finishAgentRun,
  isSupportContext,
  type ApprovedMessage,
  type RecordToolFailure,
} from "./run-execution.js";
import {
  CONTEXT_BUDGETS,
  truncateContextText,
} from "./context-budget.js";

export interface RunAgentOptions extends RunAgentPolicyOptions {
  // Injected tool-failure recorder. The dashboard wires this to its ops-alert
  // counter; a thread-less / gateway host may omit it. Keeping it injected is
  // what keeps alerting infra (env, ops-alerts) out of the shared core.
  recordToolFailure?: RecordToolFailure;
  // Pre-generated turn id so the caller can embed it in the agent-turn note
  // and join AgentAction rows back to the note when rendering inline.
  turnId?: string;
  onActionsPersisted?: (actions: PersistedAgentAction[]) => void;
  // Called when the run reached its step limit or token budget and its closing
  // answer failed or came back empty, so the merchant got the fallback line.
  // Each host sends it to its own Sentry, keeping error reporting out of the core.
  onUnansweredLimit?: (event: UnansweredLimitEvent) => void;
  // Host-injected module tools appended to the selected tool set for this run
  // (e.g. the gateway's operator control tools). Resolved ahead of the shared
  // registry by the executor. Read-only mode offers only read-category ones.
  // Keeping them injected keeps host-specific tools out of the shared registry.
  moduleTools?: Record<string, AgentToolDefinition>;
  // Shadow/enforced durable plan execution row that owns this run's actions.
  executionId?: string;
  taskAuthority?: AgentActionTaskAuthority;
  // A merchant's own turn holds the writes that wait for their yes rather than
  // running them; the turn returns them as `heldForYes` to be parked for approval.
  holdWritesForYes?: boolean;
  // The communication an approved proposal binds (runtime v2). Its customer
  // message is sent exactly as approved, placeholders filled from receipts, and
  // only if every approved write succeeded. Absent for legacy plans.
  approvedCommunication?: ProposalCommunication;
  // The merchant's values for the approved message's blanks, given with their
  // approval. Filled into the message exactly as given.
  merchantAnswers?: MerchantAnswers;
}

// The operator agent writes to customers through drafts the merchant approves
// (its draft_ticket_reply and draft_email module tools), never by sending. It
// talks to the merchant directly, so it asks them in its reply: ask_operator and
// escalate_to_human hand a ticket to the merchant, and in their own chat that
// reported the agent's question as an escalation no answer could resolve. The
// thread tools act on the thread the agent runs in, which here is the merchant's
// own chat: asked to close a customer's ticket, update_thread_status closed the
// merchant's conversation and the agent reported the ticket closed.
const OPERATOR_HIDDEN_TOOL_NAMES = new Set([
  "ask_operator",
  "escalate_to_human",
  "send_reply",
  "send_email",
  "add_internal_note",
  "update_thread_status",
  "update_thread_tag",
]);

export async function runAgent(
  ctx: BaseAgentContext,
  instruction: string,
  approvedToolCalls?: RawToolCall[],
  settings?: OrgSettings,
  options?: RunAgentOptions,
): Promise<AgentResult> {
  const startedAt = Date.now();
  const usageTotals = createModelUsageMetrics();
  const executedToolCalls: string[] = [];
  const instructionHash = hashInstructionForLog(instruction);
  const {
    approval,
    effectiveMode,
    maxIterations,
    readOnly,
    settings: s,
  } = resolveRunPolicy(settings, options);
  const recordToolFailure = options?.recordToolFailure;
  const actionsPerformed: ActionEntry[] = [];
  const heldForYes: RawToolCall[] = [];
  const journaledActions = new Set<ActionEntry>();
  const turnId = options?.turnId ?? randomUUID();
  // Thread/customer are present only on a SupportContext; capture them once so the
  // thread-less path (Track 3) logs/audits with nulls instead of dereferencing.
  const supportThread = isSupportContext(ctx) ? ctx.thread : null;
  const supportCustomer = isSupportContext(ctx) ? ctx.customer : null;
  const operatorMode = supportThread != null && isOperatorChannel(supportThread.channelType);
  const gatewayOperatorMode = supportThread?.channelType === "operator";
  const failureAlertPromises: Promise<unknown>[] = [];
  let escalationReason: string | null = null;
  const finish = (result: AgentResult, outcome: string) => finishAgentRun({
    ctx,
    result: heldForYes.length > 0
      ? {
          ...result,
          summary: `${result.summary.trim()}\n\n${heldWritesFooter(
            buildPlanSteps(heldForYes, options?.moduleTools).map((step) => step.description),
          )}`,
          heldForYes,
        }
      : result,
    outcome,
    failureAlertPromises,
    supportThread,
    supportCustomer,
    effectiveMode,
    instruction,
    summaryStartedAt: startedAt,
    usageTotals,
    readOnly,
    approvedToolCallCount: approvedToolCalls?.length ?? 0,
    executedToolCalls,
    instructionHash,
    turnId,
    journaledActions,
    ...(approval ? { approval } : {}),
    ...(options?.executionId ? { executionId: options.executionId } : {}),
    ...(options?.onActionsPersisted
      ? { onActionsPersisted: options.onActionsPersisted }
      : {}),
  });
  const recordAgentFailureSafely = createAgentFailureRecorder({
    ctx,
    readOnly,
    recordToolFailure,
    supportThread,
    failureAlertPromises,
  });
  let actionIndex = 0;
  const executeToolCalls = (
    toolCalls: { id: string; name: string; input: unknown }[],
    executionOptions?: {
      stopOnDefiniteFailure?: boolean;
      approvedMessage?: ApprovedMessage;
      quoteModelRefunds?: boolean;
      merchantApproved?: boolean;
      holdWritesForYes?: boolean;
    },
  ) =>
    executeAgentToolCalls(toolCalls, {
      ctx,
      settings,
      readOnly,
      supportThread,
      actionsPerformed,
      executedToolCalls,
      beginAction: async (call, operationId, providerOperationKey) => {
        const attempt = await beginAgentActionAttempt({
          orgId: ctx.orgId,
          threadId: supportThread?.id,
          customerId: supportCustomer?.id,
          mode: effectiveMode,
          turnId,
          instruction,
          approval,
          executionId: options?.executionId,
          taskAuthority: options?.taskAuthority,
          operationId,
          actionIndex: actionIndex++,
          action: {
            tool: call.name,
            input: call.input,
            providerOperationKey,
            category: options?.moduleTools?.[call.name]?.category,
          },
        });
        return {
          authorizeDispatch: () => authorizeAgentActionDispatch(attempt),
          markSubmitted: () => markAgentActionSubmitted(attempt),
          failBeforeDispatch: (action) => failAgentActionBeforeDispatch(attempt, action),
          complete: async (action) => {
            journaledActions.add(action);
            await completeAgentActionAttempt(attempt, action);
            try {
              options?.onActionsPersisted?.([{
                id: attempt.id,
                category: options?.moduleTools?.[call.name]?.category
                  ?? TOOL_CATEGORIES[call.name]
                  ?? "unknown",
                organizationId: ctx.orgId,
                status: action.status,
                tool: call.name,
              }]);
            } catch (err) {
              logger.error({ err, turnId }, "[agent] action observer failed");
            }
          },
        };
      },
      recordAgentFailure: recordAgentFailureSafely,
      setEscalationReason: reason => {
        escalationReason = reason;
      },
      ...(options?.moduleTools ? { moduleTools: options.moduleTools } : {}),
      operationScopeId: options?.executionId ?? turnId,
      ...(executionOptions?.stopOnDefiniteFailure
        ? { stopOnDefiniteFailure: true }
        : {}),
      ...(executionOptions?.approvedMessage
        ? { approvedMessage: executionOptions.approvedMessage }
        : {}),
      ...(executionOptions?.quoteModelRefunds ? { quoteModelRefunds: true } : {}),
      ...(executionOptions?.merchantApproved ? { merchantApproved: true } : {}),
      ...(executionOptions?.holdWritesForYes ? { heldForYes } : {}),
    });

  try {
    // An approved plan runs exactly the calls the merchant approved — its
    // customer message included, as drafted — and nothing the model writes after.
    if (!readOnly && approvedToolCalls && approvedToolCalls.length > 0) {
      const executableToolCalls = selectExecutableApprovedToolCalls(approvedToolCalls);
      const approvedMessage: ApprovedMessage | undefined = options?.approvedCommunication
        ? {
          communication: options.approvedCommunication,
          ...(options.merchantAnswers ? { merchantAnswers: options.merchantAnswers } : {}),
          writeCallIds: executableToolCalls
            .filter((call) => TOOL_CATEGORIES[call.name] === "action")
            .map((call) => call.id),
        }
        : undefined;

      await executeToolCalls(executableToolCalls, {
        stopOnDefiniteFailure: true,
        ...(approvedMessage ? { approvedMessage } : {}),
        // An auto-executed plan arrives here too; only a human's approval
        // stands in for the customer identity the support guard asks for.
        ...(effectiveMode === "human_approved" ? { merchantApproved: true } : {}),
      });

      if (escalationReason) {
        return finish({
          summary: `Escalated to merchant: ${escalationReason}`,
          actionsPerformed,
        }, "escalated");
      }

      return finish({
        summary: summarizeApprovedDashboardActions(
          actionsPerformed,
          supportThread && supportCustomer
            ? { name: supportCustomer.name, channelType: supportThread.channelType }
            : undefined,
          options?.moduleTools,
        ),
        actionsPerformed,
      }, approvedActionsCompleteOutcome());
    }

    // The operator channel is now one durable thread per binding, so its history is
    // the merchant's real conversation — widen the window from the legacy 4. Composer
    // read-only stays narrow.
    const history = operatorMode
      ? ctx.recentMessages.slice(-20)
      : readOnly
        ? ctx.recentMessages.slice(-4)
        : ctx.recentMessages;
    const boundedInstruction = truncateContextText(instruction, CONTEXT_BUDGETS.instructionChars);
    const messageInstruction = readOnly
      ? `Private question from the support operator. Do not contact the customer.\n\n${boundedInstruction}`
      : boundedInstruction;
    const messages = buildMessageHistory(history, messageInstruction, {
      segregateUntrusted: !operatorMode,
      operatorMode,
    });
    // runAgent is the support/composer entry: it builds a support-shaped system
    // prompt and tool set. A thread-less module runs through the shared loop
    // (runAgentLoop) via its own entrypoint, not here — the executor and loop are
    // thread-optional, so nothing blocks it.
    if (!isSupportContext(ctx)) {
      return finish({ summary: "This agent run requires a support context.", actionsPerformed }, "unsupported_context");
    }
    // Storefront narrowing composes with read-only rather than replacing it: a
    // composer-ask on a storefront thread gets the intersection, which is the
    // stricter of the two in every case.
    const storefrontTools = storefrontToolNames(ctx);
    const storefrontMode = storefrontTools !== null;
    const grantedScopes = ctx.shopify?.grantedScopes ?? null;
    // Mirrors the planner: a thread with no Shopify customer behind it reaches
    // the guest-safe shipping read, so an approved plan can execute the step the
    // planner was allowed to draft.
    const guestOnlyReachable = storefrontMode || hasUnresolvedShopifyCustomer(ctx, operatorMode);
    const selectedCoreTools = readOnly
      ? selectAgentTools(settings, storefrontMode
          ? READ_TOOL_NAMES.filter((name) => isStorefrontAllowedTool(ctx, name))
          : READ_TOOL_NAMES, grantedScopes).filter((tool) => guestOnlyReachable || !isGuestOnlyTool(tool.name))
      : selectAgentTools(settings, storefrontTools, grantedScopes).filter((tool) => (
          (guestOnlyReachable || !isGuestOnlyTool(tool.name))
          && (!gatewayOperatorMode || !OPERATOR_HIDDEN_TOOL_NAMES.has(tool.name))
          // Only the support planner offers these, while their request is
          // outstanding; an approved plan that contains one still executes it.
          && tool.name !== AWAIT_CUSTOMER_PHOTO_TOOL
          && tool.name !== AWAIT_ORDER_VERIFICATION_TOOL
        ));
    const tools = [
      ...selectedCoreTools,
      ...Object.values(options?.moduleTools ?? {})
        .filter((def) => !readOnly || def.category === "read")
        .map((def) => ({
          name: def.name,
          description: def.description,
          input_schema: def.inputSchema,
        })),
    ];
    let systemPromptBlocks;
    if (readOnly) {
      systemPromptBlocks = buildCachedSystemPrompt(buildComposerAskPrompt(ctx, settings, {
        planHandoff: tools.some((tool) => tool.name === DRAFT_PLAN_TOOL),
      }));
    } else {
      const { stable, volatile } = buildSystemPromptParts(ctx, settings);
      systemPromptBlocks = buildSplitCachedSystemPrompt(stable, volatile);
    }
    // The read-only composer-ask loop stays on Haiku; the mutative agent loop
    // (operator + end-to-end runs) is a judgment/mutative path, so it runs on Sonnet.
    const iterationModel = pickModel(readOnly ? "composer_ask" : "agent_run");

    // Spend cap is a backstop, not a per-call meter — check once before the model
    // loop. The approved-execution path above returns with zero model calls, so it
    // is ungated.
    await enforceSpendCap(ctx.orgId, s);

    const loop = await runAgentLoop({
      ctx,
      mode: readOnly ? "read_only" : "execute",
      messages,
      systemPromptBlocks,
      tools,
      model: iterationModel,
      maxIterations,
      // Composer-ask on Haiku 5.5 thinks by default, and thinking counts toward this.
      maxTokensPerCall: 4096,
      settings,
      usageTotals,
      runTools: (toolCalls) => executeToolCalls(toolCalls, {
        quoteModelRefunds: true,
        ...(options?.holdWritesForYes ? { holdWritesForYes: true } : {}),
      }),
      getEscalationReason: () => escalationReason,
      answerAtLimit: true,
      ...(readOnly ? {} : { tokenBudget: TOKEN_BUDGET }),
    });

    switch (loop.stop) {
      case "escalated":
        return finish({
          summary: `Escalated to merchant: ${escalationReason}`,
          actionsPerformed,
        }, "escalated");
      case "max_iterations":
      case "token_budget": {
        // At either limit the loop has already made its closing call, so
        // finalText is the model's answer from what the turn found. A line of our
        // own is only for when that call failed or said nothing, and it claims
        // nothing about what ran: earlier steps of the turn may have.
        const dispatchFailure = gatewayOperatorMode
          ? summarizeOperatorTurnDispatchFailure(actionsPerformed)
          : null;
        if (!dispatchFailure && !loop.finalText) {
          try {
            options?.onUnansweredLimit?.({
              stop: loop.stop,
              orgId: ctx.orgId,
              threadId: supportThread?.id ?? null,
              turnId,
              readOnly,
            });
          } catch (error) {
            logger.error({ err: error, orgId: ctx.orgId }, "[agent] unanswered-limit report failed");
          }
        }
        return finish({
          summary: dispatchFailure
            ?? loop.finalText
            ?? (readOnly
              ? "I could not finish answering that. Try asking a narrower question."
              : "I couldn't finish that one. Ask again, or name the ticket or customer and I'll go straight to it."),
          actionsPerformed,
        }, loop.stop);
      }
      case "max_tokens":
        return finish({
          summary: readOnly
            ? "The answer was cut off because the request was too large. Try asking a more specific question."
            : "Agent response was cut off - the request may be too complex. Try breaking it into smaller steps.",
          actionsPerformed,
        }, "max_tokens");
      default:
        return finish({
          summary: readOnly
            ? (loop.finalText?.trim() || "I do not have enough information to answer that.")
            : ((gatewayOperatorMode ? summarizeApprovalOnlyTurn(actionsPerformed) : null) ?? loop.finalText ?? "Done."),
          actionsPerformed,
        }, "end_turn");
    }
  } catch (error) {
    // The merchant's approval already ran and only the rest of the turn failed
    // (its wrap-up, usually): say what was done, not that nothing finished.
    const approved = gatewayOperatorMode ? summarizeCommittedApproval(actionsPerformed) : null;
    if (approved) {
      logger.error({ err: error, orgId: ctx.orgId }, "[agent] operator turn failed after its approval ran");
      return finish({ summary: `${approved}\n\nI hit an error after that and stopped.`, actionsPerformed }, "error");
    }
    await finish({
      summary: "Execution stopped unexpectedly. Review the recorded actions before retrying.",
      actionsPerformed,
    }, "error");
    throw error;
  }

}
