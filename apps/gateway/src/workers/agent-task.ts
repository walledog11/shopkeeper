import { Worker } from 'bullmq';
import { recordStepTiming } from '@shopkeeper/agent/step-timings';
import { db } from '@shopkeeper/db';
import {
  claimAgentTask,
  claimWithheldMessageFollowUp,
  failAgentTaskClaim,
  settleAgentTaskClaim,
  ticketRequestEmail,
} from '@shopkeeper/agent/task-ledger';
import { withAgentTaskClaim } from '@shopkeeper/agent/task-run';
import type { TaskSettlement } from '@shopkeeper/agent/task-ledger';
import { QUEUE } from '../constants.js';
import logger from '../logger.js';
import { getContext, loadLiveOperatorContext, normalizeApprovedToolCalls } from '../operator-context.js';
import { runOperatorFreeFormTurn } from '../message-handlers/operator/operator-free-form-turn.js';
import { dismissUnansweredHeldPlans, settleHeldWrites } from '../message-handlers/operator/held-writes.js';
import { runWithheldMessageFollowUp } from '../message-handlers/support-plan/withheld-message-follow-up.js';
import type { AgentTaskJobData } from '../types.js';
import { registerJobFailureLogging } from './failure.js';
import type { SharedGatewayWorkerOptions } from './resources.js';
import { operatorBindingStillValid, operatorTaskMessage } from './operator-event.js';
import { completeOperatorTaskReply } from '../operator-event-reply.js';
import { notifyCommittedComposerTask, runComposerTask } from '../message-handlers/support-plan/composer-task.js';
import { OperatorNotifyError } from '../operator-notify.js';

const LEASE_MS = 300_000;

// A support task whose approved message was withheld. Its approved writes ran,
// so `claimAgentTask` rightly refuses it; this claim admits it only when every
// write settled, and the attempt may only draft.
async function processWithheldMessageFollowUp(data: AgentTaskJobData): Promise<boolean> {
  const claimed = await claimWithheldMessageFollowUp({
    organizationId: data.organizationId,
    taskId: data.taskId,
    expectedRevision: data.revision,
    leaseMs: LEASE_MS,
  });
  if (!claimed) return false;
  const request = await db.agentRequest.findFirst({
    where: { organizationId: data.organizationId, taskId: data.taskId },
    orderBy: [{ acceptedAt: 'desc' }, { id: 'desc' }],
    select: { id: true },
  });
  const claim = {
    organizationId: data.organizationId,
    taskId: data.taskId,
    expectedRevision: data.revision,
    claimToken: claimed.claimToken,
  };
  await withAgentTaskClaim(claim, control => runWithheldMessageFollowUp({
    ...claim,
    threadId: claimed.task.threadId,
    objective: claimed.task.objective,
    runtimeVersion: claimed.task.runtimeVersion,
    requestId: request?.id ?? data.taskId,
    followUp: claimed.followUp,
  }, control.taskBudget));
  return true;
}

export async function processAgentTaskJob(data: AgentTaskJobData, enqueuedAt?: number): Promise<void> {
  if (await processWithheldMessageFollowUp(data)) return;
  const claimed = await claimAgentTask({
    organizationId: data.organizationId,
    taskId: data.taskId,
    expectedRevision: data.revision,
    leaseMs: LEASE_MS,
  });
  if (!claimed) {
    await notifyCommittedComposerTask({
      organizationId: data.organizationId, taskId: data.taskId, expectedRevision: data.revision,
    });
    return;
  }
  if (enqueuedAt !== undefined) {
    await recordStepTiming({
      organizationId: data.organizationId,
      threadId: claimed.task.threadId,
      step: 'task_queue_wait',
      startedAt: new Date(enqueuedAt),
      durationMs: Date.now() - enqueuedAt,
    });
  }

  // Newest first: a resumed task carries both the original instruction and the
  // answer that woke it, and the answer is what this attempt is running.
  const checkpoint = claimed.task.checkpoint;
  const planRequestId = checkpoint && typeof checkpoint === 'object' && !Array.isArray(checkpoint)
    && checkpoint.nextWork === 'ticket_plan' && typeof checkpoint.planRequestId === 'string'
    ? checkpoint.planRequestId : null;
  const request = await db.agentRequest.findFirst({
    where: { organizationId: data.organizationId, taskId: data.taskId, ...(planRequestId ? { id: planRequestId } : {}) },
    orderBy: [{ acceptedAt: 'desc' }, { id: 'desc' }],
  });
  const isComposer = request?.payload && typeof request.payload === 'object' && !Array.isArray(request.payload)
    && request.payload.kind === 'ticket_plan';
  const actorKey = isComposer ? request!.actorKey : claimed.task.initiatingActorKey;
  const memberId = actorKey.startsWith('member:')
    ? actorKey.slice('member:'.length)
    : null;
  const member = memberId
    ? await db.orgMember.findFirst({
        where: { id: memberId, organizationId: data.organizationId },
        select: { clerkUserId: true },
      })
    : null;
  const event = request?.sourceOperatorEventId
    ? await db.operatorEvent.findFirst({
        where: {
          id: request.sourceOperatorEventId, organizationId: data.organizationId,
          agentRequestId: request.id, clerkUserId: member?.clerkUserId,
        },
      })
    : null;

  if (
    !request || !member
    || (request.sourceOperatorEventId && (
      !event?.claimToken || event.status !== 'claimed'
      || !(await operatorBindingStillValid(event, event.claimToken))
    ))
  ) {
    await failAgentTaskClaim({
      organizationId: data.organizationId,
      taskId: data.taskId,
      expectedRevision: data.revision,
      claimToken: claimed.claimToken,
      requestId: request?.id ?? data.taskId,
      failureCode: 'invalid_task_owner',
    });
    return;
  }

  if (
    claimed.task.modelCallsUsed >= claimed.task.modelCallLimit
    || claimed.task.activeTimeMsUsed >= claimed.task.activeTimeMsLimit
    || claimed.task.spentNanoUsd >= claimed.task.spendNanoUsdLimit
  ) {
    await failAgentTaskClaim({
      organizationId: data.organizationId,
      taskId: data.taskId,
      expectedRevision: data.revision,
      claimToken: claimed.claimToken,
      requestId: request.id,
      failureCode: 'task_budget_exhausted',
    });
    await completeOperatorTaskReply({ organizationId: data.organizationId, taskId: data.taskId, requestId: request.id });
    return;
  }

  const claim = {
    organizationId: data.organizationId,
    taskId: data.taskId,
    expectedRevision: data.revision,
    claimToken: claimed.claimToken,
  };
  // The merchant's reply once the turn ends, or null when the composer's
  // committed card already answered them.
  const reply = await withAgentTaskClaim(claim, async (control): Promise<{ summary: string | undefined } | null> => {
    try {
      if (isComposer) {
        await runComposerTask({
          ...claim, requestId: request.id, threadId: claimed.task.threadId,
          sourceMessageId: request.sourceMessageId, instruction: request.normalizedInstruction,
          email: ticketRequestEmail(request.payload),
          runtimeVersion: claimed.task.runtimeVersion,
          assertExecutionAllowed: control.assertExecutionAllowed,
        }, control.taskBudget);
        return null;
      }
      const memberKey = claimed.task.initiatingActorKey;
      await dismissUnansweredHeldPlans(data.organizationId, memberKey, member.clerkUserId);
      const context = await loadLiveOperatorContext(
        data.organizationId,
        memberKey,
        await getContext(data.organizationId, memberKey),
      );
      const result = await runOperatorFreeFormTurn({
        organizationId: data.organizationId,
        clerkUserId: member.clerkUserId,
        requestId: request.id,
        taskId: data.taskId,
        taskAuthority: {
          kind: 'claim',
          taskId: data.taskId,
          expectedRevision: data.revision,
          claimToken: claimed.claimToken,
        },
        taskBudget: control.taskBudget,
        assertExecutionAllowed: control.assertExecutionAllowed,
        message: event ? operatorTaskMessage(event, memberKey) : {
          chatId: memberKey,
          body: request.normalizedInstruction,
          senderRef: memberKey,
          reply: async () => {},
          presence: (_progress, work) => work(),
        },
        context,
      });
      control.assertExecutionAllowed();

      const after = await getContext(data.organizationId, memberKey);
      // Ticket cards belong to their support tasks. A merchant's new instruction
      // must not copy another thread's waiting proposal onto its operator task.
      const question = after.pendingQuestion?.threadId === claimed.task.threadId ? after.pendingQuestion : null;
      // A held change belongs to the task that held it, as its proposal already.
      const plan = after.pendingPlans.find((pending) => pending.threadId === claimed.task.threadId && !pending.heldForYes);
      const hasUnknownOutcome = result.actionsPerformed.some((action) => action.status === 'unknown');
      if (result.heldForYes?.length && !hasUnknownOutcome) {
        const parked = await settleHeldWrites({
          ...claim,
          requestId: request.id,
          threadId: claimed.task.threadId,
          memberKey,
          instruction: request.normalizedInstruction,
          runtimeVersion: claimed.task.runtimeVersion,
          held: result.heldForYes,
        });
        if (!parked) throw new Error('Task claim was lost before its result could be recorded.');
        return { summary: result.summary };
      }
      const settlement: TaskSettlement = hasUnknownOutcome
        ? { status: 'reconciling', failureCode: 'unknown_provider_outcome' }
        : question
          ? { status: 'waiting_input', question: question.question }
          : plan
            ? {
                status: 'waiting_approval',
                proposal: {
                  // The parked card's plan ID becomes the proposal's ID, so an
                  // approval from any surface names the exact durable snapshot.
                  ...(plan.planId ? { proposalId: plan.planId } : {}),
                  instruction: plan.instruction,
                  rawToolCalls: normalizeApprovedToolCalls(plan.rawToolCalls),
                  sourceRequestIds: [request.id],
                },
              }
            : { status: 'completed' };
      const settled = await settleAgentTaskClaim({
        ...claim,
        requestId: request.id,
        settlement,
      });
      if (!settled) throw new Error('Task claim was lost before its result could be recorded.');
      return { summary: result.summary };
    } catch (error) {
      // The composer already committed its card. BullMQ retries delivery against
      // that identity without another claim, model call or provider action.
      if (isComposer && error instanceof OperatorNotifyError) throw error;
      logger.error({ err: error, taskId: data.taskId, requestId: request.id }, '[AgentTask] Turn failed');
      await failAgentTaskClaim({
        ...claim,
        requestId: request.id,
        failureCode: control.leaseLost() ? 'claim_lost' : 'turn_failed',
      });
      return { summary: undefined };
    }
  });
  if (reply) {
    await completeOperatorTaskReply({ organizationId: data.organizationId, taskId: data.taskId, requestId: request.id, summary: reply.summary });
  }
}

export function createAgentTaskWorker(options: { workerOptions: SharedGatewayWorkerOptions }) {
  const worker = new Worker<AgentTaskJobData>(
    QUEUE.AGENT_TASK,
    async (job) => processAgentTaskJob(job.data, job.timestamp),
    { ...options.workerOptions, concurrency: 4 },
  );
  registerJobFailureLogging(worker, {
    logMessage: '[AgentTask] Job failed permanently',
    alert: { category: 'agent_failure', queue: QUEUE.AGENT_TASK },
    logFields: (job) => ({ jobId: job?.id }),
    failureExtra: (job) => ({
      queue: QUEUE.AGENT_TASK,
      taskId: job?.data?.taskId,
      organizationId: job?.data?.organizationId,
      attemptsMade: job?.attemptsMade,
    }),
  });
  return worker;
}
