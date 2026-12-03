import { defineTool, OPERATOR_TOOL_LABELS, stringArg, toolError, toolOk, toolUnknown, type AgentToolDefinition, type ToolResult } from '@shopkeeper/agent/tools';
import { ConflictError } from '@shopkeeper/shared/errors';
import { withdrawActionAuthority, type SupportContext } from '@shopkeeper/agent/context';
import { merchantAnswerSlotsInCalls, parseMerchantAnswers } from '@shopkeeper/agent/reply-placeholders';
import type { MerchantAnswers } from '@shopkeeper/agent/types';
import logger from '../../logger.js';
import {
  expectedPlanIdentity,
  isPendingPlanInvalid,
  resolvePendingQuestionContext,
  normalizeApprovedToolCalls,
  selectPendingPlan,
  type OperatorContext,
} from '../../operator-context.js';
import { runApprovedPendingPlan, clearPendingPlan } from './pending-plan-actions.js';

import { applyOperatorAnswerReplan } from './operator-answer-replan.js';

// Why the rest of an approval turn may not act. The merchant's message
// authorized one drafted plan; without this the model answers a failed approval
// by doing the thing itself, as on 2026-09-10, when it attempted a real refund
// with no plan, no execution claim and no approver.
const NO_LONGER_QUEUED = 'the merchant approved a plan that is no longer queued, so nothing in this turn is approved. Tell them the draft is gone and ask them to reopen the conversation.';
const NOTHING_RAN = "the merchant's approval did not run a plan, so nothing in this turn is approved. Tell them why and wait for their next instruction.";
const DID_NOT_COMPLETE = "the plan the merchant approved did not complete, so nothing else in this turn is approved. Report its outcome and do not retry any part of it yourself.";

export interface OperatorSessionToolDeps {
  organizationId: string;
  clerkUserId: string;
  /** `member:<orgMemberId>` — the pending queue these tools read and resolve. */
  memberKey: string;
  /** `telegram:<chatId>` / `imessage:<senderId>`; absent on the dashboard. */
  deliveryRef?: string;
  // Snapshot of the operator context at the start of the turn. Supplies the
  // pending plan / question the control tools act on; the model interprets the
  // merchant's intent and fires the matching tool.
  context: OperatorContext;
  /** The merchant's message this turn answers: a blank's value must be in it. */
  merchantMessage: string;
}

interface PlanRefInput {
  plan_ref?: string;
}

interface ApproveInput extends PlanRefInput {
  answer?: string;
}

/**
 * The merchant's answer to a card's blank, as the customer will read it: words
 * of their own message, copied, never words the model chose. Null with a reason
 * when the answer cannot fill the blank.
 */
export function blankAnswersFromMessage(
  rawToolCalls: readonly { name: string; input?: unknown }[],
  answer: string | undefined,
  merchantMessage: string,
): { answers: MerchantAnswers } | { error: string } {
  const slots = merchantAnswerSlotsInCalls(rawToolCalls);
  if (slots.length === 0) return { answers: {} };
  const text = answer?.trim();
  if (!text) return { error: `Error: this plan has a blank. Ask the merchant: ${slots.map((slot) => slot.question).join(' ')}` };
  if (!merchantMessage.includes(text)) {
    return { error: "Error: answer must be words copied exactly from the merchant's message." };
  }
  // One blank today; its value is the merchant's answer.
  const answers = parseMerchantAnswers(Object.fromEntries(slots.map((slot) => [slot.name, text])));
  return answers ? { answers } : { error: 'Error: that answer is too long to put in the reply. Ask the merchant for a short answer.' };
}

interface ReviseGuidanceInput extends PlanRefInput {
  guidance: string;
}

interface AnswerQuestionInput {
  answer: string;
}

// Picks which queued plan a control tool acts on when several are pending. With
// one plan the ref is ignored; with several and no/ambiguous ref the model is
// told to ask which one. Shared by approve/reject/revise.
const planRefField = stringArg(
  'Which pending plan to act on when several are waiting — its number from the pending-plans list, or the customer name. Omit if only one is pending.',
  { required: false },
);

// Deterministic state-transition tools for the operator agent turn. The model
// interprets the merchant's reply and calls one of these; the tool effects the
// transition without authoring the action — approval fires the exact stored
// tool calls the merchant was shown, verbatim. Built per turn so they close over
// the live message/context. Passed to runAgent as moduleTools: category "action"
// with categoryPermission off (no workspace tool toggle can hide an approval),
// empty capabilities (they need only org identity, present on every context).
// The surrounding operator turn owns presence, so these tools never nest their
// own "working on it" feedback.
export function buildOperatorSessionTools(
  deps: OperatorSessionToolDeps,
): Record<string, AgentToolDefinition> {
  const { organizationId, clerkUserId, memberKey, deliveryRef, context, merchantMessage } = deps;

  const approvePendingPlan = defineTool({
    name: 'approve_pending_plan',
    description:
      'Approve and execute a plan the merchant is being shown. Call this when the merchant clearly agrees to send it as drafted (yes / send it / go ahead / looks good). It runs exactly the drafted actions — you cannot change them. When more than one plan is pending, set plan_ref to the one they mean. When the plan has a blank, the merchant approves it by answering the blank\'s question: set answer to the words of their message that answer it.',
    fields: {
      plan_ref: planRefField,
      answer: stringArg(
        'Only for a plan with a blank: the words of the merchant\'s message that answer its question, copied exactly (for "it takes 1-2 business days", "1-2 business days"). They go into the customer\'s reply as written.',
        { required: false },
      ),
    },
    category: 'action',
    group: 'thread',
    capabilities: [],
    ...OPERATOR_TOOL_LABELS.approve_pending_plan,
    policy: { categoryPermission: false },
    execute: async (input: ApproveInput, ctx) => {
      // The merchant's decision authorized one drafted plan. Whenever that plan
      // does not run to completion, nothing else in this turn is approved either,
      // or the model answers the failed approval by doing the work itself.
      const notApproved = (message: string, result: ToolResult): ToolResult => {
        withdrawActionAuthority(ctx, { code: 'adjudicated_item_missing', message });
        return result;
      };
      const selected = selectPendingPlan(context.pendingPlans, input.plan_ref, context.pendingDigest);
      if ('error' in selected) {
        return notApproved(
          selected.code === 'none_pending' ? NO_LONGER_QUEUED : NOTHING_RAN,
          toolError(selected.error),
        );
      }
      const pendingPlan = selected.plan;
      if (isPendingPlanInvalid(pendingPlan)) {
        return notApproved(NOTHING_RAN, toolError('Error: this draft failed validation and cannot be approved. Revise it, dismiss it, or take over in the dashboard.'));
      }

      const blanks = blankAnswersFromMessage(pendingPlan.rawToolCalls, input.answer, merchantMessage);
      if ('error' in blanks) return notApproved(NOTHING_RAN, toolError(blanks.error));

      // The operator turn holds the operator thread's lock; approval runs on the
      // ticket thread's lock — different thread ids, no deadlock. Guard the
      // impossible same-thread case rather than deadlock on it.
      const currentThreadId = (ctx as Partial<SupportContext>).thread?.id;
      if (currentThreadId && pendingPlan.threadId === currentThreadId) {
        return notApproved(NOTHING_RAN, toolError(pendingPlan.heldForYes
          ? 'Error: a change held for the merchant\'s yes runs from a reply of just "yes", not from this turn. Nothing ran; ask them to reply yes.'
          : 'Error: the pending plan targets the current thread and cannot be approved from here.'));
      }

      let execution: Awaited<ReturnType<typeof runApprovedPendingPlan>>;
      try {
        execution = await runApprovedPendingPlan({
          organizationId,
          memberKey,
          clerkUserId,
          threadId: pendingPlan.threadId,
          instruction: pendingPlan.instruction,
          approvedToolCalls: normalizeApprovedToolCalls(pendingPlan.rawToolCalls),
          ...(expectedPlanIdentity(pendingPlan) ? { expectedIdentity: expectedPlanIdentity(pendingPlan) } : {}),
          pendingPlan,
          ...(Object.keys(blanks.answers).length > 0 ? { merchantAnswers: blanks.answers } : {}),
        });
      } catch (err) {
        logger.error({ err, organizationId, threadId: pendingPlan.threadId }, '[Operator] approve_pending_plan failed');
        return notApproved(DID_NOT_COMPLETE, toolError('Error: something went wrong running the plan. Please try again.'));
      }

      if (execution.outcome === 'unknown') {
        return notApproved(DID_NOT_COMPLETE, toolUnknown(execution.summary));
      }
      if (execution.outcome !== 'committed') {
        return notApproved(DID_NOT_COMPLETE, toolError(execution.summary));
      }

      return toolOk(execution.summary);
    },
  });

  const rejectPendingPlan = defineTool({
    name: 'reject_pending_plan',
    description:
      'Dismiss a plan the merchant is being shown. Call this when the merchant clearly declines it (no / don\'t / cancel / skip it). When more than one plan is pending, set plan_ref to the one they mean.',
    fields: { plan_ref: planRefField },
    category: 'action',
    group: 'thread',
    capabilities: [],
    ...OPERATOR_TOOL_LABELS.reject_pending_plan,
    policy: { categoryPermission: false },
    execute: async (input: PlanRefInput) => {
      const selected = selectPendingPlan(context.pendingPlans, input.plan_ref, context.pendingDigest);
      if ('error' in selected) return toolError(selected.error);
      try {
        const dismissed = await clearPendingPlan(organizationId, memberKey, clerkUserId, selected.plan);
        return dismissed
          ? toolOk('Plan dismissed.')
          : toolError('Error: that plan was already replaced or resolved.');
      } catch (error) {
        if (error instanceof ConflictError) {
          return toolError("Error: that plan is already running or completed, so it can't be dismissed.");
        }
        throw error;
      }
    },
  });

  const revisePendingPlan = defineTool({
    name: 'revise_pending_plan',
    description:
      'Re-draft a plan the merchant is being shown, folding in their guidance. Call this when the merchant supplies a fact, correction, or change for the drafted plan instead of approving or declining it. When more than one plan is pending, set plan_ref to the one they mean.',
    fields: {
      guidance: stringArg(
        'The merchant\'s guidance to fold into the new draft — their fact, correction, or requested change, in their words.',
        { required: true },
      ),
      plan_ref: planRefField,
    },
    category: 'action',
    group: 'thread',
    capabilities: [],
    ...OPERATOR_TOOL_LABELS.revise_pending_plan,
    policy: { categoryPermission: false },
    execute: async (input: ReviseGuidanceInput) => {
      const selected = selectPendingPlan(context.pendingPlans, input.plan_ref, context.pendingDigest);
      if ('error' in selected) return toolError(selected.error);
      const pendingPlan = selected.plan;
      const result = await applyOperatorAnswerReplan({
        organizationId,
        memberKey,
        clerkUserId,
        threadId: pendingPlan.threadId,
        answer: input.guidance,
        // Guidance on a drafted card ends that card's approval wait: the task is
        // continued rather than re-planned beside itself, and the proposal the
        // merchant is superseding stops being approvable.
        endsWait: 'proposal',
        ...(pendingPlan.planId ? { revisedPlanId: pendingPlan.planId } : {}),
        ...(deliveryRef ? { deliveryRef } : {}),
      });
      return result.status === 'failed' ? toolError(result.message) : toolOk(result.message);
    },
  });

  const answerOperatorQuestion = defineTool({
    name: 'answer_operator_question',
    description:
      'Record the merchant\'s answer to the customer ticket question listed under "## Pending state", then re-draft that ticket\'s reply. Call this when that question is pending and the merchant\'s message answers it. It is not for a question you asked in this conversation: when the merchant answers one of those, carry on with their answer.',
    fields: {
      answer: stringArg('The merchant\'s answer to the pending question, in their words.', { required: true }),
    },
    category: 'action',
    group: 'thread',
    capabilities: [],
    ...OPERATOR_TOOL_LABELS.answer_operator_question,
    policy: { categoryPermission: false },
    execute: async (input: AnswerQuestionInput) => {
      const pendingQuestion = context.pendingQuestion;
      if (!pendingQuestion) return toolError('Error: no question is awaiting the merchant\'s answer.');
      const result = await applyOperatorAnswerReplan({
        organizationId,
        memberKey,
        clerkUserId,
        threadId: pendingQuestion.threadId,
        answer: input.answer,
        endsWait: 'question',
        askingPlanId: pendingQuestion.planId ?? null,
        ...(deliveryRef ? { deliveryRef } : {}),
      });
      if (result.status === 'failed') return toolError(result.message);
      await resolvePendingQuestionContext(organizationId, memberKey, pendingQuestion);
      return toolOk(result.message);
    },
  });

  return {
    approve_pending_plan: approvePendingPlan,
    reject_pending_plan: rejectPendingPlan,
    revise_pending_plan: revisePendingPlan,
    answer_operator_question: answerOperatorQuestion,
  };
}
