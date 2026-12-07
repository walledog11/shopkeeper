export const CHANNEL_TYPE = {
  IG_DM: 'ig_dm',
  EMAIL: 'email',
  SHOPIFY: 'shopify',
  // Storefront chat widget. Distinct from SHOPIFY, which is merchant-side and
  // falls back to email — this one delivers into the shopper's open widget.
  SHOPIFY_CHAT: 'shopify_chat',
  OPERATOR: 'operator',
} as const;

// Operator-facing channels (Concierge + Telegram/iMessage). Single source of truth for
// the operator-class predicate — do not re-spell `channelType === ...` for this.
export const OPERATOR_CHANNEL_TYPES = new Set<string>([
  CHANNEL_TYPE.OPERATOR,
]);

export function isOperatorChannel(channelType: string | null | undefined): boolean {
  if (!channelType) return false;
  return OPERATOR_CHANNEL_TYPES.has(channelType);
}

// Direct-message channels where a sender with no linked Shopify customer
// confirms an order by its email or zip (order-verification).
export const ORDER_VERIFICATION_CHANNELS: ReadonlySet<string> = new Set([CHANNEL_TYPE.IG_DM]);

// What a channel is called in front of a person — badges, KB provenance, digest
// copy. One map, because it had drifted into two that disagreed.
//
// `operator` is deliberately not a provider name. It is the merchant's own
// thread with the agent and it carries Telegram *and* iMessage, so naming
// either one mislabels the other. It was `sms_agent` until 2026-09-11, which
// named a third transport it has never used. The provider is knowable from
// `OperatorEvent.channel` where it matters; it is not a property of the thread.
export const CHANNEL_DISPLAY_NAME: Readonly<Record<string, string>> = {
  [CHANNEL_TYPE.EMAIL]: 'Email',
  [CHANNEL_TYPE.IG_DM]: 'Instagram',
  [CHANNEL_TYPE.SHOPIFY]: 'Shopify',
  [CHANNEL_TYPE.SHOPIFY_CHAT]: 'Storefront chat',
  [CHANNEL_TYPE.OPERATOR]: 'Messages',
};

export function channelDisplayName(
  channelType: string | null | undefined,
  fallback: string,
): string {
  return (channelType && CHANNEL_DISPLAY_NAME[channelType]) || fallback;
}

export const THREAD_STATUS = {
  OPEN: 'open',
  PENDING: 'pending',
  CLOSED: 'closed',
} as const;

export const SENDER_TYPE = {
  CUSTOMER: 'customer',
  AGENT: 'agent',
  NOTE: 'note',
  AI: 'ai',
} as const;

export const AGENT_NOTE_PREFIX = "__shopkeeper_agent_note__";

export function isAgentNoteContent(contentText: string | null | undefined): boolean {
  if (!contentText) return false;
  return contentText.startsWith(AGENT_NOTE_PREFIX);
}

export function stripAgentNotePrefix(contentText: string): string {
  return contentText.startsWith(AGENT_NOTE_PREFIX)
    ? contentText.slice(AGENT_NOTE_PREFIX.length)
    : contentText;
}

// The holding line a customer handed to a person receives is stored as a note,
// so it never becomes the last conversation message a plan is checked against.
// Its key is the once-per-wait claim and what marks the note as sent.
const HANDOFF_ACKNOWLEDGEMENT_KEY_PREFIX = "handoff-ack:";

export function handoffAcknowledgementKey(threadId: string, lastReplyId: string | null): string {
  return `${HANDOFF_ACKNOWLEDGEMENT_KEY_PREFIX}${threadId}:${lastReplyId ?? "start"}`;
}

/** Whether a message row is a holding line the customer was sent. */
export function isHandoffAcknowledgement(message: {
  senderType: string;
  externalMessageId?: string | null;
}): boolean {
  return message.senderType === SENDER_TYPE.NOTE
    && Boolean(message.externalMessageId?.startsWith(HANDOFF_ACKNOWLEDGEMENT_KEY_PREFIX));
}
