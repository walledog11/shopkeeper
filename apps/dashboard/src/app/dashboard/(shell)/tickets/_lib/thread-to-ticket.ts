import { toAttachmentDisplayUrl } from "@/lib/attachments/blob-ref";
import { getChannelInfo } from "@/lib/messaging/channels";
import { getCustomerName } from "@/lib/messaging/customer-name";
import { formatRelativeTime, formatTime } from "@/lib/format/date";
import { isAgentTurnContent } from "@shopkeeper/agent/tools";
import { getCurrentPlanForThread } from "@shopkeeper/agent/plan-cache-shape";
import { AGENT_DISPLAY_NAME } from "@shopkeeper/agent/settings";
import {
  isAgentNoteContent,
  isHandoffAcknowledgement,
  stripAgentNotePrefix,
  SENDER_TYPE,
} from "@shopkeeper/agent/thread-constants";
import type { Thread, Ticket } from "@/types";

export function threadToTicket(thread: Thread): Ticket {
  const channel = getChannelInfo(thread.channelType);
  const lastMsg = thread.messages.filter((message) => message.senderType !== SENDER_TYPE.NOTE).at(-1);
  const lastCustomerMsg = thread.messages.filter((message) => message.senderType === SENDER_TYPE.CUSTOMER).at(-1);
  // On an escalated thread the newest message is the agent's handoff reply, which
  // tells the merchant nothing about why it was escalated.
  const previewMsg = thread.escalatedAt ? lastCustomerMsg ?? lastMsg : lastMsg;
  const planIsForLastMessage = getCurrentPlanForThread(thread, thread.messages) !== null;

  return {
    id: thread.id,
    channelType: thread.channelType,
    platform: channel.name,
    logo: channel.logo,
    customer: getCustomerName(thread.customer),
    customerRecord: thread.customer,
    time: formatRelativeTime(thread.lastMessageAt),
    lastMessageAt: thread.lastMessageAt,
    subject: thread.subject || thread.aiTitle || thread.aiSummary || "New Inquiry",
    preview: previewMsg?.contentText || "No messages yet.",
    tag: thread.tag || "Support",
    tagColor: "text-slate-500 bg-slate-100 border-slate-200",
    escalatedAt: thread.escalatedAt ?? null,
    aiSummary: thread.aiSummary ?? "",
    aiTitle: thread.aiTitle ?? null,
    status: thread.status,
    lastCustomerMessageAt: lastCustomerMsg?.sentAt ?? null,
    hasPlan: planIsForLastMessage,
    cachedPlan: thread.cachedPlan,
    cachedPlanMessageId: thread.cachedPlanMessageId,
    shopifyCustomerId: thread.shopifyCustomerId,
    filterStatus: thread.filterStatus,
    filterReason: thread.filterReason,
    requestDisposition: thread.requestDisposition ?? null,
    messages: thread.messages.flatMap((message) => {
        if (message.senderType === SENDER_TYPE.NOTE && isAgentTurnContent(message.contentText)) return [];
        const isAgentNote =
          message.senderType === SENDER_TYPE.NOTE &&
          isAgentNoteContent(message.contentText);

        return [{
          id: message.id,
          sender: message.senderType,
          text: isAgentNote ? stripAgentNotePrefix(message.contentText!) : message.contentText,
          time: formatTime(message.sentAt),
          author:
            message.senderType === SENDER_TYPE.NOTE
              ? isAgentNote
                ? AGENT_DISPLAY_NAME
                : "You"
              : undefined,
          isAgentNote,
          sentAutomatically: isHandoffAcknowledgement(message),
          attachments: (message.attachments ?? []).map(toAttachmentDisplayUrl),
          sendStatus: message.sendStatus,
        }];
      }),
  };
}
