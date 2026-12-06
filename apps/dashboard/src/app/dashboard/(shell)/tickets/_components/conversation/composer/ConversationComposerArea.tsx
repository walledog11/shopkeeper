"use client"

import type { MerchantAnswers } from "@shopkeeper/agent/types"
import { useCallback, useMemo, useState, type Ref } from "react"
import { AnimatePresence, LazyMotion, domAnimation, m } from "motion/react"
import { decideAutonomy, isEscalationOnlyPlan } from "@shopkeeper/agent/autonomy"
import { planReplyText } from "@shopkeeper/agent/plan-preview"
import { useMediaQuery } from "@/hooks/useMediaQuery"
import Composer from "./Composer"
import MobileFloatingReplyComposer from "./MobileFloatingReplyComposer"
import { PlanReviewSurface } from "./PlanReviewSurface"
import type { ComposerAttachments } from "../../../_hooks/useComposerAttachments"
import type { AgentPlan, PlanCardOutcome, RawToolCall, Ticket } from "@/types"

interface Props {
  containerRef?: Ref<HTMLDivElement>
  planCardRef?: Ref<HTMLDivElement>
  agentInstruction: string
  isAgentMode: boolean
  isPlanExecuting: boolean
  isRegenerating: boolean
  onChange: (text: string) => void
  onClearAgentMode: () => void
  onPlanApprove: (approvedToolCalls: RawToolCall[], merchantAnswers?: MerchantAnswers) => Promise<void>
  onPlanEdit?: () => void | Promise<void>
  onPlanDismiss?: () => void | Promise<void>
  onFocusShopifyLink?: () => void
  onPlanRegenerate: () => void
  onSend: (isNote: boolean) => void
  onAnswered: (result?: { saveToKb: boolean }) => void
  pendingPlan: AgentPlan | null
  planExecutionOutcome: PlanCardOutcome | null
  threadId: string
  composer: {
    customerName: string
    channelType: Ticket["channelType"]
    customerPlatformId?: string
    isSending: boolean
    replyText: string
    attachments: ComposerAttachments
    sendError: string | null
    shopifyCustomerId?: string | null
    lastCustomerMessageAt: string | null
  }
}

interface MobileManualEditState {
  pendingPlan: AgentPlan | null
  enabled: boolean
}

export default function ConversationComposerArea({
  containerRef,
  planCardRef,
  agentInstruction,
  isAgentMode,
  isPlanExecuting,
  isRegenerating,
  onChange,
  onClearAgentMode,
  onPlanApprove,
  onPlanEdit,
  onPlanDismiss,
  onFocusShopifyLink,
  onPlanRegenerate,
  onSend,
  onAnswered,
  pendingPlan,
  planExecutionOutcome,
  threadId,
  composer,
}: Props) {
  const isMobile = useMediaQuery("(max-width: 767px)") === true
  const { merchantQuestion, handoff } = useMemo(() => {
    if (!pendingPlan) return { merchantQuestion: null, handoff: null }
    const verdict = decideAutonomy(pendingPlan, null)
    return {
      merchantQuestion: verdict.kind === "needs_merchant_input" ? verdict.question : null,
      // The same test the server refuses an approval with (decision O).
      handoff: isEscalationOnlyPlan(pendingPlan.rawToolCalls)
        ? { reason: verdict.kind === "escalate" ? verdict.escalationReason : null }
        : null,
    }
  }, [pendingPlan])
  const [mobileManualEditState, setMobileManualEditState] = useState<MobileManualEditState>(() => ({
    pendingPlan,
    enabled: false,
  }))
  const mobileManualEdit = mobileManualEditState.enabled
    && mobileManualEditState.pendingPlan === pendingPlan
  const showMobileFloatingSurface =
    isMobile && (Boolean(pendingPlan) || mobileManualEdit)
  const showDesktopPlan = !isMobile && Boolean(pendingPlan)
  const showFullComposer = !showMobileFloatingSurface && !showDesktopPlan

  const setMobileManualEdit = useCallback((enabled: boolean) => {
    setMobileManualEditState({ pendingPlan, enabled })
  }, [pendingPlan])

  const handleMobilePlanEdit = useCallback(() => {
    if (!pendingPlan) return
    const invalid = pendingPlan.validation?.status === "invalid"
    const text = invalid ? null : planReplyText(pendingPlan)
    if (invalid) onChange("")
    if (text) onChange(text)
    setMobileManualEdit(true)
  }, [pendingPlan, onChange, setMobileManualEdit])

  const handleMobileSend = useCallback(async (isNote: boolean) => {
    await onPlanDismiss?.()
    setMobileManualEdit(false)
    onSend(isNote)
  }, [onPlanDismiss, onSend, setMobileManualEdit])

  const sharedComposerProps = {
    customerName: composer.customerName,
    channelType: composer.channelType,
    shopifyCustomerId: composer.shopifyCustomerId,
    customerPlatformId: composer.customerPlatformId,
    lastCustomerMessageAt: composer.lastCustomerMessageAt,
    isSending: composer.isSending,
    attachments: composer.attachments,
    onSend,
  }

  return (
    <LazyMotion features={domAnimation}>
    <div ref={containerRef} className="mobile-ticket-composer-row relative z-20 shrink-0 flex flex-col">
      <AnimatePresence initial={false} mode="wait">
        {showMobileFloatingSurface && (
          <m.div
            key={mobileManualEdit ? "mobile-manual-edit" : "mobile-draft-review"}
            ref={planCardRef}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 6 }}
            transition={{ duration: 0.2, ease: "easeOut" }}
            className="pointer-events-auto w-full shrink-0 px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-1 sm:px-5"
          >
            {mobileManualEdit ? (
              <MobileFloatingReplyComposer
                customerName={composer.customerName}
                channelType={composer.channelType}
                shopifyCustomerId={composer.shopifyCustomerId}
                customerPlatformId={composer.customerPlatformId}
                lastCustomerMessageAt={composer.lastCustomerMessageAt}
                value={composer.replyText}
                isSending={composer.isSending}
                error={composer.sendError}
                onChange={onChange}
                onSend={handleMobileSend}
                onBackToPlan={() => setMobileManualEdit(false)}
              />
            ) : pendingPlan ? (
              <PlanReviewSurface
                customerName={composer.customerName}
                handoff={handoff}
                isExecuting={isPlanExecuting}
                isRegenerating={isRegenerating}
                layout="mobile-sticky"
                onAnswered={onAnswered}
                onApprove={onPlanApprove}
                onDismiss={onPlanDismiss}
                onEdit={handleMobilePlanEdit}
                onFocusShopifyLink={onFocusShopifyLink}
                onRegenerate={onPlanRegenerate}
                pendingPlan={pendingPlan}
                executionOutcome={planExecutionOutcome}
                question={merchantQuestion}
                threadId={threadId}
              />
            ) : null}
          </m.div>
        )}

        {showDesktopPlan && pendingPlan && (
          <m.div
            ref={planCardRef}
            key="desktop-plan"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 4 }}
            transition={{ duration: 0.2, ease: "easeOut" }}
            className="pointer-events-auto shrink-0"
          >
            <PlanReviewSurface
              customerName={composer.customerName}
              handoff={handoff}
              isExecuting={isPlanExecuting}
              isRegenerating={isRegenerating}
              onAnswered={onAnswered}
              onApprove={onPlanApprove}
              onDismiss={onPlanDismiss}
              onEdit={onPlanEdit}
              onFocusShopifyLink={onFocusShopifyLink}
              onRegenerate={onPlanRegenerate}
              pendingPlan={pendingPlan}
              executionOutcome={planExecutionOutcome}
              question={merchantQuestion}
              threadId={threadId}
            />
          </m.div>
        )}
      </AnimatePresence>

      {showFullComposer && (
        <Composer
          {...sharedComposerProps}
          value={isAgentMode ? agentInstruction : composer.replyText}
          isAgentMode={isAgentMode}
          error={composer.sendError}
          onChange={onChange}
          onClearAgentMode={onClearAgentMode}
        />
      )}
    </div>
    </LazyMotion>
  )
}
