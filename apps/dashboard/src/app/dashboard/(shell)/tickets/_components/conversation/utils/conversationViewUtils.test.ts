import { describe, expect, it } from "vitest"
import { partitionConversationMessages } from "./conversationViewUtils"
import type { Ticket } from "@/types"

const messages: Ticket["messages"] = [
  { id: "1", sender: "customer", text: "Need help", time: "1m", attachments: [] },
  { id: "2", sender: "note", text: "Investigating", time: "2m", attachments: [], author: "Raj" },
  { id: "3", sender: "agent", text: "Reply sent", time: "3m", attachments: [] },
  { id: "4", sender: "note", text: "Got it.", time: "4m", attachments: [], sentAutomatically: true },
]

describe("partitionConversationMessages", () => {
  // 2026-12-07: an Instagram customer read a holding line the ticket never
  // showed, so the merchant's conversation and the customer's disagreed.
  it("hides internal notes but shows the holding line the customer was sent", () => {
    const result = partitionConversationMessages(messages)

    expect(result.chatMessages.map(message => message.id)).toEqual(["1", "3", "4"])
    expect(result.displayMessages.map(message => message.id)).toEqual(["1", "3", "4"])
  })
})
