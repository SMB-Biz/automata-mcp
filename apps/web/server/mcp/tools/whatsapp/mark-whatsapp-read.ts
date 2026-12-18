import { z } from 'zod'
import { chatJidSchema } from '~~/server/utils/chat-jid'
export default defineKindTool({
  name: 'mark-whatsapp-read', kind: 'whatsapp', category: 'send', title: 'Mark reviewed WhatsApp messages read', optIn: true,
  summary: 'Marks only an exact fetched and reviewed oldest unread prefix; verifies provider state.',
  description: 'After user authorization, mark only a fully reviewed routine consecutive prefix returned by read-unread-whatsapp-messages. Pass its ordered messageIds and the last safe message readProof. Never cross important, unchecked, uncertain or newer messages. Uses real WhatsApp read receipts and bounded chat synchronization. verified=false is not success. No outgoing messages are sent, but senders may see blue ticks. Eve is excluded.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: { jid: chatJidSchema, messageIds: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,200}$/)).min(1).max(50), readProof: z.string().min(1).max(20000) },
  handler: async ({ jid, messageIds, readProof }) => { const auth = useMcpAuth(); if (auth.kind !== 'whatsapp') throw createError({ statusCode: 403 }); return markWhatsappReviewed(auth, jid, messageIds, readProof) },
})
