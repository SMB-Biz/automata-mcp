import { chatJidSchema } from '~~/server/utils/chat-jid'
export default defineKindTool({
  name: 'get-whatsapp-read-status', kind: 'whatsapp', category: 'read', title: 'Get WhatsApp read status',
  summary: 'Returns provider-synchronized unread counts for one approved chat.',
  description: 'Get exact-JID WhatsApp unread count and manual unread flag, with observation time. This is a provider-synchronized snapshot, not a guaranteed instantaneous phone read. Linked JIDs are separate. Unknown is not zero. Does not change read state.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: { jid: chatJidSchema },
  handler: async ({ jid }) => { const auth = useMcpAuth(); if (auth.kind !== 'whatsapp') throw createError({ statusCode: 403 }); return whatsappReadState(auth, jid) },
})
