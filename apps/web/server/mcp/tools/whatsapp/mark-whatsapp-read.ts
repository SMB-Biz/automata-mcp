import { z } from 'zod'
import { CHAT_JID_MESSAGE, CHAT_JID_PATTERN, MAX_CHAT_JID_LENGTH } from '~~/server/utils/chat-jid'

/**
 * Write tool: send read receipts for received messages. The ids are looked up
 * together, in one read, inside the requested chat only (`storedMessageKeys`);
 * one missing id refuses the whole call. Changes what the sender sees (blue
 * ticks), so it is opt-in: "All actions" does not include it.
 */
export default defineKindTool({
  name: 'mark-whatsapp-read',
  kind: 'whatsapp',
  category: 'send',
  title: 'Mark WhatsApp messages read',
  optIn: true,
  description:
    'Mark received WhatsApp messages as read. The sender sees blue ticks when the account has read receipts on. '
    + 'Pass the chat `jid` and message ids exactly as read-messages returned them; messages the account sent '
    + 'are skipped. Only call this when the user asks. The account must be in the `open` state.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    jid: z.string().max(MAX_CHAT_JID_LENGTH).regex(CHAT_JID_PATTERN, CHAT_JID_MESSAGE).describe('Chat identifier from list-chats or read-messages, exactly as returned'),
    messageIds: z.array(z.string().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/, 'a WhatsApp message id')).min(1).max(50),
  },
  handler: async ({ jid, messageIds }) => {
    const keys = await storedMessageKeys(jid, messageIds, '[mark-read]')
    const readMessages = keys.filter(key => !key.fromMe)
      .map(key => ({ id: key.id, remoteJid: key.remoteJid, fromMe: false, ...(key.participant && { participant: key.participant }) }))
    if (!readMessages.length) return { marked: 0, note: 'Every message given was sent by this account, so there was nothing to mark.' }
    await sendWhatsApp('/chat/markMessageAsRead', readMessages[0]!.remoteJid, { readMessages })
    return { marked: readMessages.length }
  },
})
