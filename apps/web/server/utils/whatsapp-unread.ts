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
/** Read only exact approved metadata, in provider batches; never fetch last-message payloads. */
export async function whatsappReadStatesBatch(auth: Auth, requested: string[]) {
  const jids = [...new Set(requested)]
  if (jids.length > 250) throw createError({ statusCode: 400, message: 'Unread metadata batch too large.' })
  const links = await lidLinks(auth.instance)
  const expansions = jids.map(jid => { assertChatAllowed(auth.scope, jid); return { jid, chat: expandChat(auth.scope, links, jid) } })
  const labels = await chatLabels(auth.instance, [...new Set(expansions.flatMap(e => e.chat.jids))])
  const protectedName = (name: string) => /^eve|(?:^|[^a-z])eve(?:e|ai|bot)?(?:[^a-z]|$)/i.test(name)
  const allowed = expansions.filter(e => !e.chat.jids.some(id => protectedName(labels.get(id) ?? ''))).map(e => e.jid)
  const excludedCount = jids.length - allowed.length
  const states: Array<{ jid: string, unreadCount: number, markedUnread: boolean, observedAt: string, source: string }> = []
  const unknown: Array<{ jid: string, error: string }> = []
  for (let offset = 0; offset < allowed.length; offset += 100) {
    const batch = allowed.slice(offset, offset + 100)
    let response: { asOf?: string, states?: Array<{ jid?: string, unreadCount?: number, markedUnread?: boolean }> }
    try {
      response = await evolutionClientForInstance(auth.instance)<{ asOf?: string, states?: Array<{ jid?: string, unreadCount?: number, markedUnread?: boolean }> }>(`/chat/readStatesBounded/${encodeURIComponent(auth.instance.name)}`, {
        method: 'POST', body: { jids: batch }, timeout: 15000,
      })
    } catch {
      unknown.push(...batch.map(jid => ({ jid, error: 'Provider state unavailable; keep queued and retry after checking the connection.' })))
      continue
    }
    const byJid = new Map((Array.isArray(response.states) ? response.states : []).map(r => [r.jid, r]))
    for (const jid of batch) {
      const row = byJid.get(jid)
      if (!row || !Number.isInteger(row.unreadCount) || row.unreadCount! < 0 || typeof row.markedUnread !== 'boolean') {
        unknown.push({ jid, error: 'No synchronized chat state available. Unknown is not zero.' }); continue
      }
      states.push({ jid, unreadCount: row.unreadCount!, markedUnread: row.markedUnread,
        observedAt: new Date().toISOString(), source: 'WhatsApp-synchronized provider snapshot' })
    }
  }
  return { states, unknown, excludedCount }
}
export async function whatsappReadState(auth: Auth, jid: string) {
  const result = await whatsappReadStatesBatch(auth, [jid])
  if (result.excludedCount) throw createError({ statusCode: 403, message: 'This chat is excluded from messaging review.' })
  const state = result.states[0]
  if (!state) throw createError({ statusCode: 503, message: 'WhatsApp unread state is unavailable; do not assume zero or mark this chat.' })
  return { ...state, note: 'Exact JID only. Phone synchronization can lag; linked JIDs must be checked separately. Unknown is never zero.' }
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
  let result: { read?: string, boundedRead?: boolean }
  try {
    result = await evolutionClientForInstance(auth.instance)<{ read?: string, boundedRead?: boolean }>(`/chat/markMessageAsReadBounded/${encodeURIComponent(auth.instance.name)}`, {
      method: 'POST', body: { readMessages: rows.map(row => ({ ...row.key, fromMe: false })), reviewDigest: whatsappReadDigest(rows) }, timeout: 20000,
    })
  } catch {
    throw createError({ statusCode: 503, message: 'WhatsApp could not verify the bounded read-state change. Keep these messages unread and report the blocker; do not retry unchanged requests or use a broader/database-only fallback. Reading messages and attachments remains available.' })
  }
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
