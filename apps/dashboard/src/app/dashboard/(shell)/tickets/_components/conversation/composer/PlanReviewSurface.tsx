"use client"

import MerchantAnswerForm from "@/components/agent/MerchantAnswerForm"
import {
  SupportCardEscalationCallout,
  SupportCardFooter,
  SupportCardPrimaryButton,
} from "@/components/support-card/card"
import { supportCardSecondaryButtonClassName } from "@/components/support-card/styles"
import type { MerchantAnswers } from "@shopkeeper/agent/types"
import type { AgentPlan, PlanCardOutcome, RawToolCall } from "@/types"
import { cn } from "@/lib/ui/cn"
import ActionPlanCard from "./ActionPlanCard"

export function PlanReviewSurface({
  customerName,
  handoff,
  isExecuting,
  isRegenerating,
  layout,
  executionOutcome,
  onAnswered,
  onApprove,
  onDismiss,
  onEdit,
  onFocusShopifyLink,
  onRegenerate,
  pendingPlan,
  question,
  threadId,
}: {
  customerName: string
  /** Set when the plan only escalates: a handoff the merchant never approves (decision O). */
  handoff: { reason: string | null } | null
  isExecuting: boolean
  isRegenerating: boolean
  layout?: "default" | "mobile-sticky"
  executionOutcome: PlanCardOutcome | null
  onAnswered: (result?: { saveToKb: boolean }) => void
  onApprove: (approvedToolCalls: RawToolCall[], merchantAnswers?: MerchantAnswers) => Promise<void>
  onDismiss?: () => void
  onEdit?: () => void
  onFocusShopifyLink?: () => void
  onRegenerate: () => void
  pendingPlan: AgentPlan
  question: string | null
  threadId: string
}) {
  if (question) {
    return (
      <SupportCardFooter className="pointer-events-auto p-0">
        <div className="px-5 py-4 sm:px-6">
          <MerchantAnswerForm
            threadId={threadId}
            question={question}
            onAnswered={onAnswered}
          />
        </div>
      </SupportCardFooter>
    )
  }

  if (handoff) {
    return (
      <SupportCardFooter className="pointer-events-auto p-0">
        <div className="px-5 pb-4 sm:px-6" data-testid="plan-handoff">
          <SupportCardEscalationCallout reason={handoff.reason} />
          <div className="mt-3 flex gap-2">
            {onEdit && (
              <SupportCardPrimaryButton data-testid="plan-handoff-reply" onClick={onEdit} className="flex-1">
                Reply myself
              </SupportCardPrimaryButton>
            )}
            {onDismiss && (
              <button
                type="button"
                data-testid="plan-handoff-dismiss"
                onClick={onDismiss}
                className={cn(supportCardSecondaryButtonClassName, "flex-1")}
              >
                Dismiss
              </button>
            )}
          </div>
        </div>
      </SupportCardFooter>
    )
  }

  return (
    <ActionPlanCard
      key={pendingPlan.planId ?? `${pendingPlan.instruction}:${pendingPlan.rawToolCalls.map(toolCall => toolCall.id).join(",")}`}
      plan={pendingPlan}
      customerName={customerName}
      isExecuting={isExecuting}
      executionOutcome={executionOutcome}
      isRegenerating={isRegenerating}
      layout={layout}
      onApprove={onApprove}
      onDismiss={onDismiss}
      onEdit={onEdit}
      onFocusShopifyLink={onFocusShopifyLink}
      onRegenerate={onRegenerate}
    />
  )
}
