import { db } from '@shopkeeper/db';
import {
  getLatestConversationMessage,
  requireOrgThread,
} from '@shopkeeper/agent/thread-auth';
import { readAgentPlanCache } from '@shopkeeper/agent/plan-cache';
import { consumeThreadCachedPlan } from '@shopkeeper/agent/plan-execution';
import { resolveAgentSettings, isWithinBusinessHours } from '@shopkeeper/agent/settings';
import { CHANNEL } from '../../constants.js';
import logger from '../../logger.js';
import { burstAnswersPhotoRequest, getConversationBurst } from './conversation-burst.js';
import { generateThreadIntelligence } from './intelligence.js';
import { evaluateOrderVerificationAnswers, OrderVerificationLookupError } from './order-verification-answers.js';
import {
  precomputeThreadPlan,
  sendAutoAck,
  shouldSkipRequestWork,
} from '../support-plan/planning.js';
import {
  sendOperatorAutoExecutionNotification,
  sendOperatorPlanNotification,
  sendOperatorQuestionNotification,
} from '../support-plan/planning-notifications.js';
import { autoExecutionOnlyHandedOff, shouldNotifyAutoExecution } from '../support-plan/planning-types.js';
import type { AiSummaryJobData } from '../../types.js';
import { timeStep } from '@shopkeeper/agent/step-timings';

export function resolveAiSummarySourceMessageId(
  queuedSourceMessageId: string,
  latestConversation: { id: string; senderType: string } | null,
): string {
  return latestConversation?.senderType === 'customer'
    ? latestConversation.id
    : queuedSourceMessageId;
}

// Messaging channels with nothing else to tell a waiting customer. Handed to a
// person, an Instagram customer hears nothing until the merchant acts.
// Storefront chat shows the same sentence in its widget, and an email customer
// does not expect an instant reply.
const HANDOFF_ACK_CHANNELS: ReadonlySet<string> = new Set([CHANNEL.IG_DM]);

async function acknowledgeHandoff(organizationId: string, threadId: string, channelType: string): Promise<void> {
  if (!HANDOFF_ACK_CHANNELS.has(channelType)) return;
  await sendAutoAck(organizationId, threadId, 'handoff');
}

type PublishDecision =
  | { publish: true; requestSummary: string | null }
  | { publish: false; reason: 'superseded' | 'parks_no_work' };

// The one gate in front of every merchant-facing park, run against a fresh read
// immediately before publishing rather than the snapshot the plan was built
// from. Between planning and here the customer can send again and the newer
// burst's verdict can land, so a disposition read any earlier may belong to a
// request this plan was not drafted for.
async function resolvePublishDecision(
  organizationId: string,
  threadId: string,
  identity: { planId: string; sourceMessageId: string | null } | undefined,
  skipSummary?: boolean,
  answeredAgentAsk?: boolean,
): Promise<PublishDecision> {
  if (!identity) return { publish: true, requestSummary: null };
  const [thread, latest, burst] = await Promise.all([
    requireOrgThread(threadId, organizationId),
    getLatestConversationMessage(threadId, organizationId),
    getConversationBurst(threadId),
  ]);
  const cached = readAgentPlanCache(thread.cachedPlan);
  const isCurrent = latest?.senderType === 'customer'
    && latest.id === identity.sourceMessageId
    && thread.cachedPlanMessageId === identity.sourceMessageId
    && cached?.planId === identity.planId;
  const sourceMessageId = identity.sourceMessageId;
  if (!isCurrent || !sourceMessageId) return { publish: false, reason: 'superseded' };

  // Only a verdict written against this exact request may speak for it. The
  // classifier compare-and-sets the request fields, so a burst that moved
  // underneath it leaves the *previous* request's disposition and summary in
  // place — and suppressing a refund because the message before it was "thanks"
  // is the one failure this gate must never produce.
  const verdictIsForThisRequest = thread.requestSourceMessageId === sourceMessageId;
  if (
    verdictIsForThisRequest
    && shouldSkipRequestWork(thread, burst, sourceMessageId, skipSummary, answeredAgentAsk)
  ) {
    return { publish: false, reason: 'parks_no_work' };
  }
  return {
    publish: true,
    requestSummary: verdictIsForThisRequest ? thread.requestSummary : null,
  };
}

export async function processAiSummaryJob(data: AiSummaryJobData): Promise<void> {
  const {
    threadId,
    organizationId,
    sourceMessageId: queuedSourceMessageId,
    customerName,
    channelType,
    traceId,
    skipSummary,
  } = data;
  logger.info({ threadId, organizationId, traceId }, '[AISummary] Processing job');

  const [threadExists, latestConversation] = await Promise.all([
    db.thread.findUnique({ where: { id: threadId }, select: { id: true, aiTitle: true, requestSummary: true } }),
    getLatestConversationMessage(threadId, organizationId),
  ]);
  if (!threadExists) {
    logger.warn({ threadId, organizationId }, '[AISummary] Thread not found — skipping');
    return;
  }
  const sourceMessageId = resolveAiSummarySourceMessageId(
    queuedSourceMessageId,
    latestConversation,
  );
  if (sourceMessageId !== queuedSourceMessageId) {
    logger.info(
      {
        threadId,
        organizationId,
        queuedSourceMessageId,
        sourceMessageId,
      },
      '[AISummary] Reconciled out-of-order debounce payload to newest customer message',
    );
  }

  const org = await db.organization.findUnique({
    where: { id: organizationId },
    select: { settings: true },
  });
  const settings = resolveAgentSettings(org?.settings);
  const withinBusinessHours = isWithinBusinessHours(settings);

  // Classified before it is planned, on every channel: the planner's
  // instruction is the request the classifier summarised, never the raw body.
  // An email that opens its thread was classified inline, so this is a read.
  const updatedThread = await generateThreadIntelligence(threadId, { skipSummary });

  if (updatedThread?.filterStatus && updatedThread.filterStatus !== 'genuine') {
    logger.info(
      { threadId, organizationId, classification: updatedThread.filterStatus },
      '[AISummary] Non-genuine thread — skipping plan precompute and notification',
    );
    return;
  }

  // Compared after this burst is classified and before it is planned, so the
  // turn reads the stored outcome and a message asking something else is not
  // read as an answer. A Shopify lookup that failed retries the job, since its
  // answer is still uncompared; any other failure leaves the ask pending and the
  // turn planned as if nothing was answered, so a missing table never stops
  // planning.
  const answeredOrderVerification = await timeStep(
    { organizationId, threadId, step: 'order_check' },
    () => evaluateOrderVerificationAnswers(organizationId, threadId),
  )
    .catch((err: unknown) => {
      if (err instanceof OrderVerificationLookupError) throw err;
      logger.warn(
        { err: err instanceof Error ? err.message : String(err), threadId, organizationId },
        '[AISummary] Order confirmation check failed',
      );
      return false;
    });
  const answeredAgentAsk = answeredOrderVerification || await burstAnswersPhotoRequest(organizationId, threadId);

  // An answer to what the agent asked for (the zip "78703", or the photo of the
  // damage) is not a new request: the ticket keeps the title and summary of the
  // request it answers, which the planner, the card and a handoff all resume.
  // Only this burst's own verdict is replaced; a newer message's stands.
  const resumesRequest = answeredAgentAsk && Boolean(threadExists.aiTitle || threadExists.requestSummary);
  if (resumesRequest) {
    await db.thread.updateMany({
      where: { id: threadId, organizationId, requestSourceMessageId: sourceMessageId },
      data: {
        ...(threadExists.aiTitle ? { aiTitle: threadExists.aiTitle } : {}),
        ...(threadExists.requestSummary ? { requestSummary: threadExists.requestSummary } : {}),
      },
    }).catch((err: unknown) => {
      logger.warn({ err: err instanceof Error ? err.message : String(err), threadId }, '[AISummary] Resumed request not restored');
    });
  }
  const requestSummary = (resumesRequest ? threadExists.requestSummary : null) ?? updatedThread?.requestSummary ?? null;

  if (!withinBusinessHours) {
    const planResult = await precomputeThreadPlan(organizationId, threadId, settings, {
      allowAutoExecute: false,
      sourceMessageId,
      skipSummary,
      answeredAgentAsk,
    });
    if (planResult?.autoExecuted) {
      // Routine answers and clarification questions are useful immediately and
      // replace the generic acknowledgement. A failed send is different: the
      // merchant needs to know delivery did not happen.
      if (shouldNotifyAutoExecution(planResult)) {
        await sendOperatorAutoExecutionNotification(
          organizationId,
          threadId,
          customerName,
          channelType,
          requestSummary,
          planResult,
        );
      }
      // An auto-run handoff answered nobody, so it still owes the acknowledgement.
      if (!autoExecutionOnlyHandedOff(planResult)) return;
    }
    const burst = await getConversationBurst(threadId);
    if (shouldSkipRequestWork(updatedThread, burst, sourceMessageId, skipSummary, answeredAgentAsk)) {
      logger.info({ threadId, organizationId }, '[AISummary] Outside business hours — skipping auto-ack');
      return;
    }
    logger.info({ threadId, organizationId }, '[AISummary] Outside business hours — sending auto-ack');
    await sendAutoAck(organizationId, threadId);
    return;
  }

  const planResult = await precomputeThreadPlan(organizationId, threadId, settings, {
    allowAutoExecute: true,
    sourceMessageId,
    skipSummary,
    answeredAgentAsk,
  });

  if (!planResult) {
    logger.info({ threadId, organizationId }, '[AISummary] No plan precomputed — skipping operator notification');
    return;
  }

  if (planResult.autoExecuted) {
    if (shouldNotifyAutoExecution(planResult)) {
      await sendOperatorAutoExecutionNotification(
        organizationId,
        threadId,
        customerName,
        channelType,
        requestSummary,
        planResult,
      );
    }
    // The report above says a step failed and a follow-up needs approval. The
    // card carrying that follow-up has to reach the same channels, or the
    // merchant is told to approve something they cannot see. Both a handoff and
    // that card leave the customer waiting on the merchant, so they are told,
    // without waiting on the card.
    await Promise.all([
      planResult.failureReplanAwaitingApproval && planResult.plan
        ? sendOperatorPlanNotification(
          organizationId,
          threadId,
          customerName,
          channelType,
          requestSummary,
          planResult.plan,
          planResult.instruction,
          planResult.identity ? { identity: planResult.identity } : undefined,
        )
        : undefined,
      autoExecutionOnlyHandedOff(planResult) || planResult.failureReplanAwaitingApproval
        ? acknowledgeHandoff(organizationId, threadId, channelType)
        : undefined,
    ]);
    return;
  }

  const decision = await resolvePublishDecision(
    organizationId,
    threadId,
    planResult.identity,
    skipSummary,
    answeredAgentAsk,
  );
  if (!decision.publish) {
    if (decision.reason === 'parks_no_work') {
      // Nobody asked for anything, so nothing should be waiting on any surface.
      // Dropping the cached plan is what keeps the dashboard home from raising a
      // card for the same greeting the phone was just told not to mention —
      // conditioned on the source message, so a plan for a newer burst survives.
      await consumeThreadCachedPlan({
        orgId: organizationId,
        threadId,
        lastCustomerMessageId: planResult.identity?.sourceMessageId ?? null,
      });
    }
    logger.info(
      { organizationId, threadId, sourceMessageId, reason: decision.reason },
      '[AISummary] Plan withheld from the merchant',
    );
    return;
  }

  // The customer's acknowledgement does not wait on the merchant's card: it is
  // claimed once per wait, so a retry after a failed card never repeats it.
  if (planResult.merchantQuestion) {
    await Promise.all([
      acknowledgeHandoff(organizationId, threadId, channelType),
      sendOperatorQuestionNotification(
        organizationId,
        threadId,
        customerName,
        channelType,
        decision.requestSummary,
        planResult.merchantQuestion,
        planResult.instruction,
        planResult.identity ? {
          planId: planResult.identity.planId,
          sourceMessageId: planResult.identity.sourceMessageId,
        } : undefined,
      ),
    ]);
    return;
  }

  await Promise.all([
    acknowledgeHandoff(organizationId, threadId, channelType),
    sendOperatorPlanNotification(
      organizationId,
      threadId,
      customerName,
      channelType,
      decision.requestSummary,
      planResult.plan,
      planResult.instruction,
      planResult.identity ? { identity: planResult.identity } : undefined,
    ),
  ]);
}
