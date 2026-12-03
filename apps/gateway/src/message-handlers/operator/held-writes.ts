import { db } from '@shopkeeper/db';
import { buildContext } from '@shopkeeper/agent/build-context';
import { planWrittenDraft } from '@shopkeeper/agent/planner';
import { resolveAgentSettings } from '@shopkeeper/agent/settings';
import { buildAgentPlanCacheRecord } from '@shopkeeper/agent/plan-cache';
import { hashInstruction, hashPlan } from '@shopkeeper/agent/agent-actions';
import { settleAgentTaskClaim, type TaskClaimIdentity } from '@shopkeeper/agent/task-ledger';
import type { RawToolCall } from '@shopkeeper/agent/types';
import { ConflictError } from '@shopkeeper/shared/errors';
import { appendPendingPlan, getContext, toPendingPlanToolCalls } from '../../operator-context.js';
import logger from '../../logger.js';
import { clearPendingPlan } from './pending-plan-actions.js';
import { getOperatorPlanQueueMax } from '../../config/runtime-config.js';
import { gatewayThreadSink } from '../support-plan/agent-thread-sink.js';
import { buildOperatorShopTools } from './operator-shop-tools.js';

/**
 * Parks the writes a merchant's turn held for their yes (decision 2026-11-28)
 * as that turn's proposal on their own thread, the way a ticket's draft is
 * parked: the plan is cached, the task waits on its exact calls, and the queue
 * holds it, so a yes from any surface runs them through the one approval path.
 * Returns false when the claim was lost before anything was recorded.
 */
export async function settleHeldWrites(input: TaskClaimIdentity & {
  claimToken: string;
  requestId: string;
  threadId: string;
  memberKey: string;
  instruction: string;
  runtimeVersion: number;
  held: RawToolCall[];
}): Promise<boolean> {
  const org = await db.organization.findUniqueOrThrow({
    where: { id: input.organizationId }, select: { settings: true },
  });
  const settings = resolveAgentSettings(org.settings);
  const ctx = await buildContext(input.threadId, input.organizationId, gatewayThreadSink, {
    runtimeVersion: input.runtimeVersion,
  });
  const plan = planWrittenDraft(
    ctx, input.instruction, input.held, buildOperatorShopTools({ organizationId: input.organizationId }),
  );
  // The merchant's own thread has no customer message the plan answers.
  const cache = buildAgentPlanCacheRecord({
    instruction: input.instruction, lastCustomerMessageId: null, settings, plan,
  });
  // The proposal is the cached plan's own bundle, so its hash is the card's and
  // an approval of the card names exactly this proposal.
  const settled = await settleAgentTaskClaim({
    organizationId: input.organizationId,
    taskId: input.taskId,
    expectedRevision: input.expectedRevision,
    claimToken: input.claimToken,
    requestId: input.requestId,
    settlement: {
      status: 'waiting_approval',
      proposal: {
        proposalId: cache.planId!,
        instruction: cache.instruction,
        rawToolCalls: cache.plan.rawToolCalls,
        ...(cache.plan.communication ? { communication: cache.plan.communication } : {}),
        sourceRequestIds: [input.requestId],
      },
    },
    planCache: { threadId: input.threadId, sourceMessageId: null, cache },
  });
  if (!settled) return false;
  await appendPendingPlan(input.organizationId, input.memberKey, {
    threadId: input.threadId,
    instruction: input.instruction,
    rawToolCalls: toPendingPlanToolCalls(cache.plan.rawToolCalls),
    planId: cache.planId!,
    sourceMessageId: null,
    planHash: hashPlan(cache.plan),
    instructionHash: hashInstruction(input.instruction),
    actionLabel: cache.plan.steps.map((step) => step.description).join('; '),
    ...(cache.plan.validation ? { validation: cache.plan.validation } : {}),
    heldForYes: true,
  }, getOperatorPlanQueueMax());
  return true;
}

/**
 * A held card is answered by the merchant's next message. A bare yes or no
 * decides it before any turn starts, so a turn means they moved past it, and
 * only a yes to the latest reply can run one: left queued, it would wait where
 * no yes reaches it, and count as one more plan when a ticket card asks which
 * they meant. One whose yes is already running is theirs to finish.
 */
export async function dismissUnansweredHeldPlans(
  organizationId: string,
  memberKey: string,
  clerkUserId: string,
): Promise<void> {
  const { pendingPlans } = await getContext(organizationId, memberKey);
  for (const plan of pendingPlans.filter((pending) => pending.heldForYes)) {
    try {
      await clearPendingPlan(organizationId, memberKey, clerkUserId, plan);
    } catch (error) {
      if (!(error instanceof ConflictError)) throw error;
      logger.info({ organizationId, planId: plan.planId }, '[Operator] Held change is already running; left in place');
    }
  }
}
