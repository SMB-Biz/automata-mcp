import { z } from 'zod'
export default defineKindTool({
  name: 'list-unread-whatsapp-chats', kind: 'whatsapp', category: 'read', title: 'List unread WhatsApp chats',
  summary: 'Checks one bounded metadata page for provider-synchronized unread counts.',
  description: 'Check 100 directory entries per page for exact-JID provider-synchronized unread counts. Follow nextPage even if chats is empty until hasMore=false. Deduplicate overlapping pages when activity changes ordering. unknown lists unavailable states; excludedCount separately counts protected chats without exposing their IDs. Unknown never means zero. Eve/possible Eve is excluded before retrieving content. No message body is returned and nothing is marked read. A snapshot can lag the phone. Linked privacy-alias and phone-number JIDs are separate read scopes; check both approved jids from list-chats.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: { page: z.number().int().min(1).max(100000).default(1) },
  handler: async ({ page }) => {
    const auth = useMcpAuth()
    if (auth.kind !== 'whatsapp') throw createError({ statusCode: 403 })
    const listing = await listChats(auth.instance, { take: 100, skip: (page - 1) * 100, strict: true, metadataOnly: true })
    const visible = filterChatsToScope(auth.scope, listing.chats)
    const ids = [...new Set(visible.flatMap(chat => 'jids' in chat && Array.isArray(chat.jids) ? chat.jids as string[] : [chat.jid]))]
    const { states, unknown, excludedCount } = await whatsappReadStatesBatch(auth, ids)
    return { page, pageSize: 100, scanVersion: 'provider-batch-v1', excludedCount, hasMore: listing.hasMore, ...(listing.hasMore && { nextPage: page + 1 }),
      checked: states.length, unknown, chats: states.filter(s => s.unreadCount > 0 || s.markedUnread),
      complete: !listing.hasMore && page === 1 && unknown.length === 0,
      note: 'If pageSize or scanVersion changed, restart metadata paging once while preserving message-review checkpoints. Never treat an empty out-of-range page as full coverage. One bounded page only. Finish every metadata page before claiming account coverage. Unread triage requires reviewing messages and attachments, not counters alone.' }
  },
})
