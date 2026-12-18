import { z } from 'zod'
const chat = z.string().regex(/^-?\d{1,20}$/)

export default defineKindTool({
  name: 'get-telegram-read-status', kind: 'telegram', category: 'read',
  title: 'Get Telegram read status', summary: 'Checks live read status.',
  description: 'Dialog and topic counters can differ because Telegram keeps separate read scopes. For an unexplained aggregate gap use read-unread-telegram-messages forumDialog:true to retrieve actual messages across topics without changing state; never replace the count with zero or clear it without processing. Fetch the live Telegram unread count, follow-up unread mark, and inbox/outbox read message boundaries for one approved chat. This does not change read state. Forum chats return a page of topic metadata. Supply topicId for its exact unread count and boundary; pass nextTopicOffset as topicOffset for more topic metadata. Forum aggregate counts do not replace topic verification. Monoforum direct-message topics remain unsupported.',
  
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: { chatId: chat, topicId: z.number().int().positive().max(2147483647).optional(), topicOffset: z.object({ date: z.number().int().nonnegative(), id: z.number().int().nonnegative(), topic: z.number().int().nonnegative() }).optional() },
  handler: async ({ chatId, topicId, topicOffset }) => {
    const { scope } = useMcpAuth()
    assertChatAllowed(scope, chatId)
    try {
      const state = await useTelegramBridge().readState(chatId, topicId, topicOffset)
      await recordTelegramTriageState(useMcpAuth(), state, topicId)
      return { ...state, chatContext: await telegramChatContextForRead(useMcpAuth(), chatId) }
    }
    catch (error) { relayBridgeError(error, 'read Telegram status') }
  },
})
