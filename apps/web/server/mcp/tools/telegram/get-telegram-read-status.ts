import { z } from 'zod'
const chat = z.string().regex(/^-?\d{1,20}$/)

export default defineKindTool({
  name: 'get-telegram-read-status', kind: 'telegram', category: 'read',
  title: 'Get Telegram read status', summary: 'Checks live read status.',
  description: 'Fetch the live Telegram unread count, follow-up unread mark, and inbox/outbox read message boundaries for one approved chat. This does not change read state. Forum and monoforum dialogs are unsupported.',
  
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: { chatId: chat },
  handler: async ({ chatId }) => {
    const { scope } = useMcpAuth()
    assertChatAllowed(scope, chatId)
    try { return { ...await useTelegramBridge().readState(chatId) } }
    catch (error) { relayBridgeError(error, 'read Telegram status') }
  },
})
