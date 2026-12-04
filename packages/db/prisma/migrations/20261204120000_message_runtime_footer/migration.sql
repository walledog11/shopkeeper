-- The runtime's own line after the agent's words in one reply (a held change
-- and how to approve it). Stored apart from content_text so the agent's history
-- shows that line as the runtime's, not as words the agent wrote.
ALTER TABLE "messages" ADD COLUMN "runtime_footer" TEXT;
