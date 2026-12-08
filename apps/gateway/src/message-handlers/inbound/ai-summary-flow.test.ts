import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findThread: vi.fn(),
  updateThreads: vi.fn(),
  answeredOrderConfirmation: vi.fn(),
  answeredPhoto: vi.fn(),
  findOrganization: vi.fn(),
  latestConversation: vi.fn(),
  requireOrgThread: vi.fn(),
  readPlanCache: vi.fn(),
  consumePlanCache: vi.fn(),
  intelligence: vi.fn(),
  precompute: vi.fn(),
  autoAck: vi.fn(),
  autoNotification: vi.fn(),
  burst: vi.fn(),
  planNotification: vi.fn(),
  questionNotification: vi.fn(),
  withinBusinessHours: vi.fn(),
}));

vi.mock('@shopkeeper/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shopkeeper/db')>();
  return {
    ...actual,
    db: {
      ...actual.db,
      thread: { ...actual.db.thread, findUnique: mocks.findThread, updateMany: mocks.updateThreads },
      organization: { ...actual.db.organization, findUnique: mocks.findOrganization },
    },
  };
});

vi.mock('@shopkeeper/agent/thread-auth', () => ({
  getLatestConversationMessage: mocks.latestConversation,
  getLatestCustomerMessageText: vi.fn(),
  requireOrgThread: mocks.requireOrgThread,
}));

vi.mock('@shopkeeper/agent/plan-cache', () => ({
  readAgentPlanCache: mocks.readPlanCache,
}));

vi.mock('@shopkeeper/agent/plan-execution', () => ({
  consumeThreadCachedPlan: mocks.consumePlanCache,
}));

vi.mock('@shopkeeper/agent/settings', () => ({
  resolveAgentSettings: vi.fn(() => ({ autoPlanOnOpen: true })),
  isWithinBusinessHours: mocks.withinBusinessHours,
}));

vi.mock('./intelligence.js', () => ({ generateThreadIntelligence: mocks.intelligence }));
vi.mock('./conversation-burst.js', () => ({
  getConversationBurst: mocks.burst,
  burstAnswersPhotoRequest: mocks.answeredPhoto,
}));
vi.mock('./order-verification-answers.js', () => ({
  evaluateOrderVerificationAnswers: mocks.answeredOrderConfirmation,
  OrderVerificationLookupError: class OrderVerificationLookupError extends Error {},
}));
vi.mock('../support-plan/planning.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../support-plan/planning.js')>(),
  precomputeThreadPlan: mocks.precompute,
  sendAutoAck: mocks.autoAck,
}));
vi.mock('../support-plan/planning-notifications.js', () => ({
  sendOperatorAutoExecutionNotification: mocks.autoNotification,
  sendOperatorPlanNotification: mocks.planNotification,
  sendOperatorQuestionNotification: mocks.questionNotification,
}));

import { processAiSummaryJob } from './ai-summary-flow.js';
import { shouldNotifyAutoExecution, mayParkMerchantWork } from '../support-plan/planning-types.js';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findThread.mockResolvedValue({
    channelType: 'email',
    filterDecidedAt: null,
    filterStatus: 'genuine',
    requestSourceMessageId: null,
  });
  mocks.findOrganization.mockResolvedValue({ settings: {} });
  mocks.answeredOrderConfirmation.mockResolvedValue(false);
  mocks.answeredPhoto.mockResolvedValue(false);
  mocks.updateThreads.mockResolvedValue({ count: 1 });
  mocks.latestConversation.mockResolvedValue({ id: 'message_1', senderType: 'customer' });
  mocks.intelligence.mockResolvedValue({
    filterStatus: 'genuine',
    aiSummary: 'Needs an order lookup.',
    requestDisposition: 'merchant_action',
    requestSourceMessageId: 'message_1',
  });
  mocks.burst.mockResolvedValue({
    isFollowUp: false,
    messages: [{ id: 'message_1', contentText: 'Please refund my order.' }],
  });
  mocks.withinBusinessHours.mockReturnValue(false);
  mocks.readPlanCache.mockReturnValue({ planId: 'plan_1' });
  mocks.requireOrgThread.mockResolvedValue({
    cachedPlan: {},
    cachedPlanMessageId: 'message_1',
    requestSourceMessageId: 'message_1',
    requestDisposition: 'merchant_action',
    requestSummary: 'Customer asks for a refund on order #1042.',
  });
});

// A plan carrying an identity is the only kind the publish gate inspects.
const PLAN_WITH_IDENTITY = {
  plan: { steps: [{ tool: 'refund_order' }], rawToolCalls: [] },
  instruction: 'Refund order #1042',
  identity: { planId: 'plan_1', sourceMessageId: 'message_1' },
};

const JOB = {
  threadId: 'thread_1',
  organizationId: 'org_1',
  sourceMessageId: 'message_1',
  customerName: null,
  channelType: 'email' as const,
};

// 2026-11-03 audit: the customer's "78703" retitled a refund ticket "Refund
// Verification For Order 1050" in the inbox. A live run the same day: it also
// blanked the request, so the handoff that followed told the merchant only "I
// couldn't complete this request".
describe('processAiSummaryJob ticket title', () => {
  it('keeps the title and request an order-confirmation answer resumes', async () => {
    mocks.findThread.mockResolvedValue({
      id: 'thread_1',
      aiTitle: 'Refund for order 1050',
      requestSummary: 'Customer asks for a full refund on order #1050.',
    });
    mocks.answeredOrderConfirmation.mockResolvedValue(true);
    mocks.precompute.mockResolvedValue(null);

    await processAiSummaryJob(JOB);

    expect(mocks.updateThreads).toHaveBeenCalledWith({
      where: { id: 'thread_1', organizationId: 'org_1', requestSourceMessageId: 'message_1' },
      data: { aiTitle: 'Refund for order 1050', requestSummary: 'Customer asks for a full refund on order #1050.' },
    });
  });

  // 2026-12-08: the photo an Instagram customer sent when the agent asked for
  // one read to the classifier as no request, so the damage claim was never
  // planned and no card reached the merchant.
  it('resumes and plans the damage claim a requested photo answers', async () => {
    mocks.findThread.mockResolvedValue({
      id: 'thread_1',
      aiTitle: 'Torn item refund',
      requestSummary: 'Customer reports order #1019 arrived torn and asks for a full refund.',
    });
    mocks.intelligence.mockResolvedValue({
      filterStatus: 'genuine',
      requestDisposition: 'none',
      requestSourceMessageId: 'message_1',
    });
    mocks.answeredPhoto.mockResolvedValue(true);
    mocks.precompute.mockResolvedValue(null);

    await processAiSummaryJob(JOB);

    expect(mocks.updateThreads).toHaveBeenCalledWith({
      where: { id: 'thread_1', organizationId: 'org_1', requestSourceMessageId: 'message_1' },
      data: { aiTitle: 'Torn item refund', requestSummary: 'Customer reports order #1019 arrived torn and asks for a full refund.' },
    });
    expect(mocks.precompute).toHaveBeenCalledWith(
      'org_1', 'thread_1', expect.anything(), expect.objectContaining({ answeredAgentAsk: true }),
    );
  });

  it('lets a message that is not an answer retitle the ticket', async () => {
    mocks.findThread.mockResolvedValue({ id: 'thread_1', aiTitle: 'Refund for order 1050' });
    mocks.precompute.mockResolvedValue(null);

    await processAiSummaryJob(JOB);

    expect(mocks.updateThreads).not.toHaveBeenCalled();
  });
});

describe('processAiSummaryJob merchant-work gate', () => {
  beforeEach(() => {
    mocks.withinBusinessHours.mockReturnValue(true);
    mocks.precompute.mockResolvedValue(PLAN_WITH_IDENTITY);
  });

  it('does not suppress an earlier request with a latest-email preclassification', async () => {
    mocks.requireOrgThread.mockResolvedValue({
      cachedPlan: {},
      cachedPlanMessageId: 'message_1',
      requestSourceMessageId: 'message_1',
      requestDisposition: 'acknowledgement',
      requestSummary: 'Customer says thanks.',
    });
    mocks.burst.mockResolvedValue({
      isFollowUp: false,
      messages: [
        { id: 'message_0', contentText: 'Where is my order?' },
        { id: 'message_1', contentText: 'Thanks!' },
      ],
    });

    await processAiSummaryJob({ ...JOB, skipSummary: true });

    expect(mocks.consumePlanCache).not.toHaveBeenCalled();
    expect(mocks.planNotification).toHaveBeenCalledOnce();
  });

  it('never suppresses on a verdict written against an older request', async () => {
    // The classifier compare-and-sets, so a burst that moved leaves the previous
    // request's disposition behind. Trusting it here would drop the refund
    // because the message before it was "thanks".
    mocks.requireOrgThread.mockResolvedValue({
      cachedPlan: {},
      cachedPlanMessageId: 'message_1',
      requestSourceMessageId: 'message_0',
      requestDisposition: 'acknowledgement',
      requestSummary: 'Customer says thanks.',
    });

    await processAiSummaryJob(JOB);

    expect(mocks.consumePlanCache).not.toHaveBeenCalled();
    expect(mocks.planNotification).toHaveBeenCalledOnce();
    // The stale summary is withheld too — the builder falls back to the
    // instruction rather than labelling the wrong request as what just arrived.
    expect(mocks.planNotification.mock.calls[0]![4]).toBeNull();
  });

  it('drops a superseded plan without clearing a newer one from the cache', async () => {
    mocks.requireOrgThread.mockResolvedValue({
      cachedPlan: {},
      cachedPlanMessageId: 'message_2',
      requestSourceMessageId: 'message_2',
      requestDisposition: 'merchant_action',
      requestSummary: 'Customer asks for a refund on order #1042.',
    });

    await processAiSummaryJob(JOB);

    expect(mocks.planNotification).not.toHaveBeenCalled();
    expect(mocks.consumePlanCache).not.toHaveBeenCalled();
  });
});

describe('processAiSummaryJob safe replies', () => {
  it.each(['none', 'acknowledgement'])('does not auto-ack an off-hours %s request', async (requestDisposition) => {
    mocks.precompute.mockResolvedValue(null);
    mocks.intelligence.mockResolvedValue({
      filterStatus: 'genuine',
      requestDisposition,
      requestSourceMessageId: 'message_1',
    });

    await processAiSummaryJob(JOB);

    expect(mocks.autoAck).not.toHaveBeenCalled();
  });

  it('notifies the merchant when the automatic clarification itself fails', async () => {
    mocks.precompute.mockResolvedValue({
      plan: { steps: [{ tool: 'send_reply' }], rawToolCalls: [] },
      instruction: 'Ask for the order number',
      autoExecuted: true,
      autoExecutionKind: 'safe_reply',
      autoExecutionStatus: 'error',
      autoExecutionError: 'Provider unavailable',
    });

    await processAiSummaryJob({
      threadId: 'thread_1',
      organizationId: 'org_1',
      sourceMessageId: 'message_1',
      customerName: null,
      channelType: 'email',
    });

    expect(mocks.autoAck).not.toHaveBeenCalled();
    expect(mocks.autoNotification).toHaveBeenCalledOnce();
  });
});

describe('mayParkMerchantWork', () => {
  it('refuses to park work for a request that asked for nothing', () => {
    expect(mayParkMerchantWork('none')).toBe(false);
    expect(mayParkMerchantWork('acknowledgement')).toBe(false);
  });

  it('parks work for a real ask, and for anything it cannot read', () => {
    expect(mayParkMerchantWork('merchant_action')).toBe(true);
    expect(mayParkMerchantWork('unclear')).toBe(true);
    // A null disposition is every thread the classifier has not verdicted yet
    // and every proactive monitor thread. Treating it as `none` would let an
    // absent verdict swallow a refund request.
    expect(mayParkMerchantWork(null)).toBe(true);
    expect(mayParkMerchantWork(undefined)).toBe(true);
  });

  it('leaves informational eligible so a declined safe reply still surfaces', () => {
    // The safe-reply lane answers routine questions without asking anyone, so a
    // plan that reaches the parking decision is one that lane declined. Dropping
    // it would answer nobody and tell nobody.
    expect(mayParkMerchantWork('informational')).toBe(true);
  });
});


describe('handoff notification ownership', () => {
  it('leaves successful handoffs to the escalation notice but keeps failures and other effects visible', () => {
    const handoff = {
      autoExecutionStatus: 'success' as const,
      autoExecutionActions: [{ tool: 'escalate_to_human', status: 'escalated' as const, result: 'Handed over' }],
    };
    expect(shouldNotifyAutoExecution(handoff)).toBe(false);
    expect(shouldNotifyAutoExecution({ ...handoff, autoExecutionStatus: 'error' })).toBe(true);
    expect(shouldNotifyAutoExecution({ ...handoff, failureReplanAwaitingApproval: true })).toBe(true);
    expect(shouldNotifyAutoExecution({
      ...handoff, autoExecutionActions: [...handoff.autoExecutionActions,
        { tool: 'create_refund', status: 'success', result: 'Refund committed' }],
    })).toBe(true);
  });
});
