import { z } from 'zod'

/**
 * Write tool: react to one stored message. The message is looked up inside the
 * requested chat only (`storedMessageKey`), and its stored key, including
 * `participant` in a group, is what Evolution reacts to.
 */
export default defineKindTool({
  name: 'send-whatsapp-reaction',
  kind: 'whatsapp',
  title: 'React to WhatsApp message',
  description:
    'React to a WhatsApp message with an emoji, as the connected account. Pass the chat `jid` and the '
    + 'message `id` exactly as read-messages or search-messages returned them. An empty `emoji` removes the '
    + 'account\'s reaction. The account must be in the `open` state. Everyone in the chat sees the reaction.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    jid: z.string().min(1).max(200).describe('Chat identifier from list-chats or read-messages, exactly as returned'),
    messageId: z.string().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/, 'a WhatsApp message id').describe('The message `id` from read-messages'),
    emoji: z.string().max(16).describe('One emoji, or an empty string to remove the reaction'),
  },
  handler: async ({ jid, messageId, emoji }) => {
    const key = await storedMessageKey(jid, messageId)
    return sendWhatsApp('/message/sendReaction', key.remoteJid, {
      key: { id: key.id, remoteJid: key.remoteJid, fromMe: Boolean(key.fromMe), ...(key.participant && { participant: key.participant }) },
      reaction: emoji,
    })
  },
})
