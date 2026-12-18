import type { McpAuth } from './mcp-auth'
import { issueWhatsappReadProof, verifyWhatsappReadProof, whatsappReadDigest } from './whatsapp-read-proof'
type Auth = Extract<McpAuth, { kind: 'whatsapp' }>
/** Deny protected names before retrieving message content. Scope is never inferred from a label. */
export async function assertWhatsappReviewChat(auth: Auth, jid: string) {
  assertChatAllowed(auth.scope, jid)
  const links = await lidLinks(auth.instance)
  const chat = expandChat(auth.scope, links, jid)
  const names = await chatLabels(auth.instance, [...chat.jids])
  if ([...names.values()].some(name => /^eve|(?:^|[^a-z])eve(?:e|ai|bot)?(?:[^a-z]|$)/i.test(name))) {
    throw createError({ statusCode: 403, message: 'This chat is excluded from messaging review.' })
  }
}
export async function whatsappReadState(auth: Auth, jid: string) {
  await assertWhatsappReviewChat(auth, jid)
  const response = await evolutionClientForInstance(auth.instance)<unknown>(`/chat/findChats/${encodeURIComponent(auth.instance.name)}`, {
    method: 'POST', body: { where: { remoteJid: jid } }, timeout: 15000,
  })
  const row = Array.isArray(response) ? response.find(r => r.remoteJid === jid) : undefined
  if (!row || !Number.isInteger(row.unreadCount) || row.unreadCount < 0 || typeof row.markedAsUnread !== 'boolean') {
    throw createError({ statusCode: 503, message: 'WhatsApp unread state is unavailable; do not assume zero or mark this chat.' })
  }
  return { jid, unreadCount: row.unreadCount as number, markedUnread: row.markedAsUnread as boolean,
    observedAt: new Date().toISOString(), providerUpdatedAt: row.updatedAt,
    source: 'WhatsApp-synchronized provider snapshot',
    note: 'Exact JID only. Phone synchronization can lag; linked JIDs must be checked separately. Unknown is never zero.' }
}
export async function whatsappUnreadWindow(auth: Auth, jid: string, limit: number) {
  const state = await whatsappReadState(auth, jid)
  const rows = await whatsappUnreadRows(auth.instance, jid, limit + 1)
  const consistent = state.unreadCount >= rows.length && (rows.length > limit || rows.length === state.unreadCount)
  if (!consistent) throw createError({ statusCode: 409, message: 'WhatsApp chat counter and incoming unread records disagree. Leave unread and retry after synchronization.' })
  return { state, rows: rows.slice(0, limit), hasMore: state.unreadCount > limit }
}
export async function readWhatsappUnread(auth: Auth, jid: string, limit: number) {
  const { state, rows, hasMore } = await whatsappUnreadWindow(auth, jid, limit)
  const shaped = await shapeWhatsappRecords(auth.instance, [jid], rows)
  // Do not authorize a prefix across a hidden control record or unreadable edit.
  const messages = shaped.messages.map(message => {
    const index = rows.findIndex(row => row.key?.id === message.id)
    const prefix = rows.slice(0, index + 1)
    const safe = prefix.every(r => shaped.messages.some(m => m.id === r.key?.id && !m.unreadable))
    return { ...message, ...(safe && { readProof: issueWhatsappReadProof(auth.instance.api_key!, auth.tokenId, auth.instance.id, jid, prefix) }) }
  })
  return { ...state, messages, hasMore, count: messages.length, controlRecordsExcluded: shaped.protocolMessagesExcluded,
    note: 'Oldest unread first. Fetching does not mark read. Review every consecutive prefix item and its attachments; retain important, uncertain, unchecked and newer messages. A proof authenticates fetched content, not a judgment that it is routine. After marking a safe prefix, fetch again. Linked JIDs are separate.' }
}
export async function markWhatsappReviewed(auth: Auth, jid: string, messageIds: string[], proof: string) {
  const ids = [...new Set(messageIds)]
  if (ids.length !== messageIds.length) throw createError({ statusCode: 400, message: 'Duplicate message IDs.' })
  const { state, rows } = await whatsappUnreadWindow(auth, jid, ids.length)
  if (rows.length !== ids.length || rows.some((r, i) => r.key?.id !== ids[i])
    || !verifyWhatsappReadProof(auth.instance.api_key!, auth.tokenId, auth.instance.id, jid, rows, proof)) {
    throw createError({ statusCode: 409, message: 'Read proof expired or unread prefix changed. Re-fetch and review; no read action was performed.' })
  }
  const result = await evolutionClientForInstance(auth.instance)<{ read?: string, boundedRead?: boolean }>(`/chat/markMessageAsReadBounded/${encodeURIComponent(auth.instance.name)}`, {
    method: 'POST', body: { readMessages: rows.map(row => ({ ...row.key, fromMe: false })), reviewDigest: whatsappReadDigest(rows) }, timeout: 20000,
  })
  if (!result.boundedRead) throw createError({ statusCode: 502, message: 'Provider did not verify bounded chat synchronization. Do not claim success or retry a broader mark.' })
  const after = await whatsappReadState(auth, jid)
  const remaining = await whatsappUnreadRows(auth.instance, jid, 51)
  const targetRemains = remaining.some(row => ids.includes(row.key?.id ?? ''))
  const verified = !targetRemains && after.unreadCount <= state.unreadCount - ids.length
  console.info(JSON.stringify({ event: 'whatsapp_bounded_read', tokenId: auth.tokenId, jid, ids, verified, before: state.unreadCount, after: after.unreadCount }))
  return { jid, messageIds: ids, verified, marked: verified ? ids.length : 0, before: state, after,
    ...(!verified && { error: 'Read action submitted but provider synchronization is unverified. Keep this work open; do not report it as marked.' }) }
}

export async function whatsappAttachmentContext(instance: Auth['instance'], jid: string, messageId: string) {
  const rows = await whatsappAttachmentRow(instance, jid, messageId)
  const page = await shapeWhatsappRecords(instance, [jid], rows)
  const message = page.messages[0]
  return message ? { caption: message.text, sender: message.author, senderId: message.authorId, fromMe: message.fromMe, timestamp: message.timestamp } : undefined
}
