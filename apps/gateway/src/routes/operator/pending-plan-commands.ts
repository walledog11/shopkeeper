import { db, SenderType } from '@shopkeeper/db';
import { resolveOperatorThread } from '@shopkeeper/agent/internal-thread';
import logger from '../../logger.js';
import { getGatewayDashboardUrl } from '../../config/env.js';
import {
  extractOrderNumber,
  expectedPlanIdentity,
  isPendingPlanInvalid,
  mostRecentPendingPlan,
  normalizeApprovedToolCalls,
  pendingPlanNeedsThreadReview,
  pendingPlanOrdinals,
  summarizePendingPlan,
  type OperatorContext,
  type PendingPlan,
} from '../../operator-context.js';
import { runApprovedPendingPlan, clearPendingPlan } from '../../message-handlers/operator/pending-plan-actions.js';
import { ConflictError } from '@shopkeeper/shared/errors';
import { merchantAnswerSlotsInCalls } from '@shopkeeper/agent/reply-placeholders';
import { blankQuestion } from '../../message-handlers/support-plan/planning-notifications/format-plan.js';
import type { PendingPlanCommand } from './command-parser.js';
import type { OperatorMessageContext } from '../operator-message.js';

function threadLink(threadId: string): string {
  return `${getGatewayDashboardUrl()}/dashboard/tickets?thread=${threadId}`;
}

// A bare yes/no answers whatever the merchant read last. Cards, questions and
// digests are pushed and mirrored onto the operator thread without a task; the
// agent's own chat reply is written by its turn and carries that turn's task. When
// the agent spoke last, only the agent knows what "yes" agrees to — unless its
// turn held writes for that yes, which is the task the latest reply names.
async function latestAgentReplyTask(organizationId: string, memberKey: string): Promise<string | null> {
  const thread = await resolveOperatorThread(organizationId, memberKey);
  const latest = await db.message.findFirst({
    where: { organizationId, threadId: thread.id, senderType: SenderType.agent, deletedAt: null },
    orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
    select: { agentTaskId: true },
  });
  return latest?.agentTaskId ?? null;
}

async function heldPlanTask(organizationId: string, plan: PendingPlan): Promise<string | null> {
  if (!plan.heldForYes || !plan.planId) return null;
  const proposal = await db.agentProposal.findFirst({
    where: { id: plan.planId, organizationId },
    select: { taskId: true },
  });
  return proposal?.taskId ?? null;
}

export async function handlePendingPlanCommand(
  organizationId: string,
  clerkUserId: string,
  message: OperatorMessageContext,
  command: PendingPlanCommand,
  context: OperatorContext,
): Promise<boolean> {
  const { chatId, senderRef: memberKey, reply, presence } = message;
  const replyTask = await latestAgentReplyTask(organizationId, memberKey);
  const newest = mostRecentPendingPlan(context.pendingPlans);
  // The agent's last reply asked for yes to the writes its own turn held, so a
  // bare yes or no is the answer to that card, decided here outside any turn:
  // a turn holds the merchant's thread, where the held card waits.
  const heldCard = replyTask !== null && newest && await heldPlanTask(organizationId, newest) === replyTask
    ? newest
    : null;
  if (replyTask !== null && !heldCard) {
    logger.info({ chatId, command: command.type }, '[Operator] Decision answers the agent turn — handing to the model');
    return false;
  }
  const pendingPlan = heldCard ?? newest;
  if (!pendingPlan) {
    // A bare yes/no is a decision about a specific draft. With none queued
    // there is nothing to decide, and falling through to the model turned the
    // word "Yes" into a fresh instruction it satisfied by attempting the refund
    // itself (2026-09-10). Answer it here instead — unless a question is
    // pending, which a bare "yes" can legitimately be answering.
    if (context.pendingQuestion) return false;
    logger.info({ chatId, command: command.type }, '[Operator] Decision with nothing queued');
    await reply(
      "Nothing is waiting for your approval right now, so I haven't done anything. If you still want it done, open the conversation and ask me again.",
    );
    return true;
  }
  // A bare yes/no names no card. With one waiting it can only mean that one;
  // with several it could mean any, and the newest may have arrived after the
  // merchant started typing about another. Run nothing and ask which, numbering
  // each plan as the agent that reads the answer will resolve the number.
  if (!heldCard && context.pendingPlans.length > 1) {
    logger.info({ chatId, command: command.type, waiting: context.pendingPlans.length }, '[Operator] Bare decision with several plans waiting');
    const ordinals = pendingPlanOrdinals(context.pendingPlans, context.pendingDigest);
    const lines = context.pendingPlans
      .map((plan, index) => ({ ordinal: ordinals[index] ?? null, summary: summarizePendingPlan(plan) }))
      .sort((a, b) => (a.ordinal ?? Number.MAX_SAFE_INTEGER) - (b.ordinal ?? Number.MAX_SAFE_INTEGER))
      .map(({ ordinal, summary }) => (ordinal ? `${ordinal}. ${summary}` : summary));
    await reply([
      `${context.pendingPlans.length} are waiting on you, so I haven't done anything yet. Which one did you mean?`,
      ...lines,
      'Tell me which, by number or name.',
    ].join('\n'));
    return true;
  }
  if (pendingPlanNeedsThreadReview(pendingPlan, context.pendingDigest)) {
    await reply(`I can't show you what they asked here, so open the conversation before deciding: ${threadLink(pendingPlan.threadId)}`);
    return true;
  }
  const { threadId, instruction, rawToolCalls } = pendingPlan;
  if (command.type === 'plan-dismiss') {
    try {
      const dismissed = await clearPendingPlan(organizationId, memberKey, clerkUserId, pendingPlan);
      if (!dismissed) {
        await reply('That one was already handled or replaced, so there was nothing to cancel.');
        return true;
      }
    } catch (error) {
      if (error instanceof ConflictError) {
        await reply("That's already underway or done, so I can't stop it now.");
        return true;
      }
      throw error;
    }
    // Older parked plans carry no actionLabel; a held change's label is its own sentence.
    const dismissed = pendingPlan.heldForYes
      ? "OK, I won't make that change."
      : pendingPlan.actionLabel ? `OK, I won't ${pendingPlan.actionLabel}.` : "OK, I won't do it.";
    await reply(dismissed);
    return true;
  }

  if (isPendingPlanInvalid(pendingPlan)) {
    await reply("I can't run this one: part of it isn't valid, so none of it will go through. Tell me what to change, or say no to drop it.");
    return true;
  }

  // A card with a blank is approved by answering it. "Yes" fills nothing, so
  // nothing runs: the merchant is asked the question again.
  const blanks = merchantAnswerSlotsInCalls(rawToolCalls);
  if (blanks.length > 0) {
    await reply(`I need your answer before this can go out. ${blankQuestion(blanks)}`);
    return true;
  }

  const approvedRawToolCalls = normalizeApprovedToolCalls(rawToolCalls);

  logger.info({ chatId, threadId, toolCallCount: approvedRawToolCalls.length }, '[Operator] Approving plan');

  let execution: Awaited<ReturnType<typeof runApprovedPendingPlan>>;
  try {
    execution = await presence(
      {
        kind: 'plan-run',
        orderNumber: extractOrderNumber(instruction),
        instruction,
      },
      () => runApprovedPendingPlan({
        organizationId,
        memberKey,
        clerkUserId,
        threadId,
        instruction,
        approvedToolCalls: approvedRawToolCalls,
        ...(expectedPlanIdentity(pendingPlan) ? { expectedIdentity: expectedPlanIdentity(pendingPlan) } : {}),
        pendingPlan,
      }),
    );
  } catch (err) {
    logger.error({ err }, '[Operator] Operator agent turn failed (plan approval)');
    // It failed partway, so some of it may have gone through: never suggest a
    // blind retry, which is how a customer gets refunded twice.
    await reply(`Something went wrong partway through, and I can't tell what went through. Check the conversation before trying again: ${threadLink(threadId)}`);
    return true;
  }

  await reply(execution.summary);
  return true;
}
