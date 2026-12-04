import { randomUUID } from "node:crypto";
import { createInternalNoteOnce, createMessage } from "@shopkeeper/db";
import { sentMessageText } from "./message-history.js";
import { resolveAgentSettings } from "./settings.js";
import { serializeAgentTurn } from "./turns.js";
import { ConflictError } from "./errors.js";
import type { LockProvider } from "./lock/index.js";
import type { AgentContext, AgentActionMode, AgentResult, TaskModelBudget } from "./agent-context.js";
import type { AgentActionApproval } from "./agent-actions.js";
import type { AgentActionTaskAuthority } from "./agent-actions.js";
import type { AgentToolDefinition } from "./tools/registry/index.js";
import type { MerchantAnswers, OrgSettings, ProposalCommunication, RawToolCall } from "./types.js";

// Options executeAgentTurn forwards to the injected runAgent. The host's runAgent
// wrapper resolves `failureRoute` into its ops-alert recorder and builds the
// failure-counter client; the package never touches that infra.
export interface ExecuteTurnRunOptions {
  failureRoute?: string;
  turnId?: string;
  mode?: AgentActionMode;
  approval?: AgentActionApproval;
  executionId?: string;
  taskAuthority?: AgentActionTaskAuthority;
  approvedCommunication?: ProposalCommunication;
  merchantAnswers?: MerchantAnswers;
  // Host-injected tools for this turn (e.g. the gateway's operator control and
  // shop tools). Forwarded to runAgent, which offers them to the model and runs
  // an approved call that names one. Keeps host-specific tools out of the shared
  // registry.
  moduleTools?: Record<string, AgentToolDefinition>;
}

export type ExecuteTurnRunAgent = (
  ctx: AgentContext,
  instruction: string,
  approvedToolCalls: RawToolCall[] | undefined,
  settings: OrgSettings,
  options: ExecuteTurnRunOptions,
) => Promise<AgentResult>;

// Host-injected seams (Track 4.1). The dashboard supplies its Upstash lock,
// thread-io-sink context builder, and ops-alert runAgent wrapper; the gateway
// worker supplies its ioredis lock + own context/runAgent (Track 4.2/4.3).
export interface ExecuteAgentTurnDeps {
  lock: LockProvider;
  buildContext: (
    threadId: string,
    orgId: string,
    mode?: AgentActionMode,
    operatorLedger?: string,
    operatorDeskMode?: boolean,
  ) => Promise<AgentContext>;
  runAgent: ExecuteTurnRunAgent;
}

export interface ExecuteAgentTurnParams {
  orgId: string;
  threadId: string;
  instruction: string;
  // Hosts with a durable inbound event may supply its UUID so AgentAction and
  // audit-note rows can be correlated directly during recovery. Other callers
  // keep the generated per-turn identity.
  turnId?: string;
  /** Durable request/task linkage for resumable runtimes. */
  agentRequestId?: string;
  agentTaskId?: string;
  taskAuthority?: AgentActionTaskAuthority;
  /** Host-owned durable claim guard, checked before every tool execution. */
  assertExecutionAllowed?: () => void;
  /** Host-owned durable model budget for the enclosing task, if there is one. */
  taskBudget?: TaskModelBudget;
  failureRoute?: string;
  orgSettings?: Partial<OrgSettings> | null;
  approvedToolCalls?: RawToolCall[];
  persistUserMessage?: boolean;
  persistAgentMessage?: boolean;
  persistAuditNote?: boolean;
  persistAuditNoteWhenNoActions?: boolean;
  auditMode?: "human_approved" | "auto_executed" | "read_only";
  approval?: AgentActionApproval;
  executionId?: string;
  /** The communication an approved runtime-v2 proposal binds; absent for legacy plans. */
  approvedCommunication?: ProposalCommunication;
  /** The merchant's values for that communication's blanks, given with their approval. */
  merchantAnswers?: MerchantAnswers;
  // Operator freeform turns only: the host-rendered pending-state ledger passed
  // into buildContext, and the operator control tools passed into runAgent.
  operatorLedger?: string;
  operatorDeskMode?: boolean;
  moduleTools?: Record<string, AgentToolDefinition>;
  /** Hold the writes that wait for the merchant's yes; the result carries them. */
  holdWritesForYes?: boolean;
  auditMetadata?: {
    senderPhone?: string | null;
    clerkUserId?: string | null;
  };
}

function requiresFailClosedLock(params: ExecuteAgentTurnParams): boolean {
  return params.auditMode !== "read_only";
}

export async function executeAgentTurn(
  params: ExecuteAgentTurnParams,
  deps: ExecuteAgentTurnDeps,
): Promise<AgentResult> {
  const lock = await deps.lock.acquire(params.threadId, {
    failClosed: requiresFailClosedLock(params),
  });
  if (!lock) {
    throw new ConflictError("Agent is already running on this thread. Try again in a few seconds.");
  }

  try {
    const settings = resolveAgentSettings(params.orgSettings ?? null);

    if (params.persistUserMessage) {
      await createMessage({
        threadId: params.threadId,
        senderType: "customer",
        contentText: params.instruction,
        ...(params.agentRequestId ? { agentRequestId: params.agentRequestId } : {}),
        ...(params.agentTaskId ? { agentTaskId: params.agentTaskId } : {}),
      });
    }

    const turnId = params.turnId ?? randomUUID();
    const ctx = await deps.buildContext(
      params.threadId,
      params.orgId,
      params.auditMode,
      params.operatorLedger,
      params.operatorDeskMode,
    );
    if (params.agentRequestId) ctx.agentRequestId = params.agentRequestId;
    if (params.agentTaskId) ctx.agentTaskId = params.agentTaskId;
    const priorGuard = ctx.assertExecutionAllowed;
    ctx.assertExecutionAllowed = () => {
      priorGuard?.();
      params.assertExecutionAllowed?.();
      if (requiresFailClosedLock(params) && lock.isLost?.()) {
        throw new ConflictError("Agent lock ownership was lost. Execution stopped; review completed actions before retrying.");
      }
    };
    ctx.assertExecutionAllowed();
    if (params.taskBudget) ctx.taskBudget = params.taskBudget;
    const result = await deps.runAgent(
      ctx,
      params.instruction,
      params.approvedToolCalls,
      settings,
      {
        ...(params.failureRoute ? { failureRoute: params.failureRoute } : {}),
        turnId,
        ...(params.auditMode ? { mode: params.auditMode } : {}),
        ...(params.approval ? { approval: params.approval } : {}),
        ...(params.executionId ? { executionId: params.executionId } : {}),
        ...(params.taskAuthority ? { taskAuthority: params.taskAuthority } : {}),
        ...(params.approvedCommunication ? { approvedCommunication: params.approvedCommunication } : {}),
        ...(params.merchantAnswers ? { merchantAnswers: params.merchantAnswers } : {}),
        ...(params.moduleTools ? { moduleTools: params.moduleTools } : {}),
        ...(params.holdWritesForYes ? { holdWritesForYes: true } : {}),
      }
    );

    if (params.persistAgentMessage) {
      await createMessage({
        threadId: params.threadId,
        senderType: "agent",
        contentText: result.summary,
        ...(result.runtimeFooter ? { runtimeFooter: result.runtimeFooter } : {}),
        ...(params.agentRequestId ? { agentRequestId: params.agentRequestId } : {}),
        ...(params.agentTaskId ? { agentTaskId: params.agentTaskId } : {}),
      });
    }

    if ((params.persistAuditNote ?? true) && ((params.persistAuditNoteWhenNoActions ?? true) || result.actionsPerformed.length > 0)) {
      await createInternalNoteOnce({
        threadId: params.threadId,
        senderType: "note",
        externalMessageId: `agent-audit:${turnId}`,
        ...(params.agentRequestId ? { agentRequestId: params.agentRequestId } : {}),
        ...(params.agentTaskId ? { agentTaskId: params.agentTaskId } : {}),
        contentText: serializeAgentTurn({
          id: turnId,
          instruction: params.instruction,
          actions: result.actionsPerformed,
          summary: sentMessageText(result.summary, result.runtimeFooter),
          error: null,
          ...(params.auditMode ? { mode: params.auditMode } : {}),
          senderPhone: params.auditMetadata?.senderPhone ?? null,
          clerkUserId: params.auditMetadata?.clerkUserId ?? null,
        }),
      });
    }

    return result;
  } finally {
    await lock.release();
  }
}
