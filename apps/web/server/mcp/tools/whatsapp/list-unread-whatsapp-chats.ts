import { z } from 'zod'
export default defineKindTool({
  name: 'list-unread-whatsapp-chats', kind: 'whatsapp', category: 'read', title: 'List unread WhatsApp chats',
  summary: 'Checks one bounded metadata page for provider-synchronized unread counts.',
  description: 'Check 25 directory entries per page for exact-JID provider-synchronized unread counts. Follow nextPage even if chats is empty until hasMore=false. Deduplicate overlapping pages when activity changes ordering. unknown lists failed or excluded statuses; unknown never means zero. Eve/possible Eve is excluded before retrieving content. No message body is returned and nothing is marked read. A snapshot can lag the phone. Linked privacy-alias and phone-number JIDs are separate read scopes; check both approved jids from list-chats.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: { page: z.number().int().min(1).max(100000).default(1) },
  handler: async ({ page }) => {
    const auth = useMcpAuth()
    if (auth.kind !== 'whatsapp') throw createError({ statusCode: 403 })
    const listing = await listChats(auth.instance, { take: 25, skip: (page - 1) * 25, strict: true })
    const visible = filterChatsToScope(auth.scope, listing.chats)
    const states: Array<Awaited<ReturnType<typeof whatsappReadState>>> = []
    const unknown: Array<{ jid: string, error: string }> = []
    const ids = [...new Set(visible.flatMap(chat => 'jids' in chat && Array.isArray(chat.jids) ? chat.jids as string[] : [chat.jid]))]
    let index = 0
    await Promise.all(Array.from({ length: 3 }, async () => {
      while (index < ids.length) {
        const jid = ids[index++]!
        try { states.push(await whatsappReadState(auth, jid)) }
        catch (error) { unknown.push({ jid, error: httpStatusOf(error) === 403 ? 'Excluded or out of scope; do not open.' : 'Provider state unavailable; keep queued and retry.' }) }
      }
    }))
    return { page, hasMore: listing.hasMore, ...(listing.hasMore && { nextPage: page + 1 }),
      checked: states.length, unknown, chats: states.filter(s => s.unreadCount > 0 || s.markedUnread),
      complete: !listing.hasMore && page === 1 && unknown.length === 0,
      note: 'One bounded page only. Finish every metadata page before claiming account coverage. Unread triage requires reviewing messages and attachments, not counters alone.' }
  },
})
