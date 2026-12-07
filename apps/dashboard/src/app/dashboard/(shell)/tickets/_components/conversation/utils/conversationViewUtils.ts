import type { Ticket } from "@/types"

export interface ConversationPartitions {
  chatMessages: Ticket["messages"]
  displayMessages: Ticket["messages"]
}

export function partitionConversationMessages(
  messages: Ticket["messages"],
): ConversationPartitions {
  // A holding line is a note only so it never counts as a reply; the customer
  // read it, so the conversation shows it.
  const chatMessages = messages.filter(message => message.sender !== "note" || message.sentAutomatically)

  return {
    chatMessages,
    displayMessages: chatMessages,
  }
}
