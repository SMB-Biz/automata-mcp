import { z } from 'zod'
const chat = z.string().regex(/^-?\d{1,20}$/)
import { verifyTelegramReadReceipt } from '~~/server/utils/telegram-read-receipt'

export default defineKindTool({
  name: 'mark-telegram-read', kind: 'telegram', category: 'write',
  title: 'Mark Telegram read', summary: 'Marks only the processed message boundary as read.',
  description: 'Use only a markEligible incoming message receipt, never an outgoing/service target. forumDialog:true is allowed only with the matching forumDialog unread-window receipt, no topicId, and explicit owner authorization after reviewing the consecutive aggregate prefix across topics; never cross an important or unchecked item. Change real Telegram read state only after explicit user approval and successful processing. Supply the exact last consecutively processed messageId and that message’s readReceipt from read-unread-telegram-messages. This can mark only a safe prefix; stop before any message still needing user attention. The page-level receipt is only for its last returned message. Never use a newer id or a zero/all-messages boundary. For forums supply the same topicId used for the unread fetch; receipts cannot cross topics. Success confirms only verifiedThroughId, not that newer messages or other topics are read. This may send read receipts to participants.',
  optIn: true,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: { chatId: chat, forumDialog: z.boolean().default(false), topicId: z.number().int().positive().max(2147483647).optional(), messageId: z.number().int().positive().max(2147483647), readReceipt: z.string().max(1000) },
  handler: async ({ chatId, topicId, messageId, readReceipt, forumDialog }) => {
    const auth = useMcpAuth()
    assertChatAllowed(auth.scope, chatId)
    if (forumDialog && topicId !== undefined) throw createError({ statusCode: 400, message: 'forumDialog and topicId are separate read scopes.' })
    if (auth.kind !== 'telegram' || !verifyTelegramReadReceipt(`${auth.telegram.apiKey}:${auth.telegram.accountUserId}`, auth.tokenId, chatId, messageId, readReceipt, Date.now(), topicId, { forumDialog, requireMarkEligible: true })) {
      throw createError({ statusCode: 403, message: 'A valid receipt for this token, chat and exact returned message boundary is required.' })
    }
    try {
      const result = await useTelegramBridge().markRead(chatId, messageId, topicId, forumDialog)
      if (result.verified !== true || result.verifiedThroughId !== messageId || (forumDialog && result.readScope !== 'forum-dialog')) throw createError({ statusCode: 502, message: 'Requested read boundary was not verified; reconcile status before retrying.', data: { code: 'read_unverified' } })
      console.info(JSON.stringify({ event: 'telegram_read_verified', tokenId: auth.tokenId, chatId, topicId,
        readScope: forumDialog ? 'forum-dialog' : topicId === undefined ? 'dialog' : 'topic', requestedThroughId: messageId, verifiedThroughId: result.verifiedThroughId, unreadCount: result.unreadCount,
        chatUnreadCount: result.chatUnreadCount }))
      try { await recordTelegramTriageMark(auth, chatId, messageId, result.chatUnreadCount ?? result.unreadCount, result.asOf, result.markedUnread) }
      catch { console.warn(JSON.stringify({ event: 'telegram_triage_checkpoint_failed', tokenId: auth.tokenId })) }
      return { ...result }
    }
    catch (error) { relayBridgeError(error, 'mark Telegram messages read') }
  },
})
