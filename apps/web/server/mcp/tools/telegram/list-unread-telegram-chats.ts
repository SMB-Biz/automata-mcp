import { z } from 'zod'
const chat = z.string().regex(/^-?\d{1,20}$/)

export default defineKindTool({
  name: 'list-unread-telegram-chats', kind: 'telegram', category: 'read',
  title: 'List unread Telegram chats', summary: 'Lists live unread counts for approved chats.',
  description: 'List live unread counts and follow-up marks, restricted to explicitly consented chats allowed by this token. Each page scans at most 20 approved chat ids; walk nextPage even if this page has no unread chats. Errors are reported per chat, never interpreted as zero unread.',
  
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: { page: z.number().int().min(1).default(1) },
  handler: async ({ page }) => {
    const { scope } = useMcpAuth()
    const ids = scopedTelegramChatIds(scope) ?? []
    const bridge = useTelegramBridge()
    const chats = []
    const errors = []
    for (const chatId of ids.slice((page - 1) * 20, page * 20)) {
      try {
        const state = await bridge.readState(chatId)
        if (state.unreadCount > 0 || state.markedUnread) chats.push(state)
      }
      catch { errors.push({ chatId, error: 'Live status unavailable; unread count unknown.' }) }
    }
    return { chats, errors, hasMore: ids.length > page * 20,
      ...(ids.length > page * 20 && { nextPage: page + 1 }) }
  },
})
