import { z } from 'zod'
const chat = z.string().regex(/^-?\d{1,20}$/)

export default defineKindTool({
  name: 'mark-telegram-unread', kind: 'telegram', category: 'write',
  title: 'Mark Telegram unread', summary: 'Marks a chat for follow-up in Telegram.',
  description: 'After explicit user approval, set Telegram’s real unread follow-up mark. This does not reverse read receipts or restore unread counts for previously read messages.',
  optIn: true,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: { chatId: chat },
  handler: async ({ chatId }) => {
    assertChatAllowed(useMcpAuth().scope, chatId)
    try { return { ...await useTelegramBridge().markUnread(chatId) } }
    catch (error) { relayBridgeError(error, 'mark Telegram chat unread') }
  },
})
