import { telegramChatContextSchema, telegramHistoryReviewSchema } from '#shared/telegram-chat-context'
import type { TelegramChatContext } from '#shared/telegram-chat-context'
import type { McpAuth } from './mcp-auth'
import { archiveChatAllowed } from './telegram-archive-policy'

/** The agent can fill gaps and save proposals, never confirm facts or override saved ones. */
export function mergeTentativeTelegramReview(profile: TelegramChatContext, review: ReturnType<typeof telegramHistoryReviewSchema.parse>) {
  if (profile.verification === 'confirmed') throw createError({ statusCode: 409, message: 'Owner-confirmed profiles cannot be changed by this tool.' })
  const result = { ...profile, historyReview: review, verification: 'suggested' as const }
  for (const key of ['business', 'userRole', 'contactRole', 'tone'] as const) {
    if (!result[key] && review.proposed[key]) result[key] = review.proposed[key]!
  }
  if (result.relationship === 'unknown' && review.proposed.relationship) result.relationship = review.proposed.relationship
  if ((!result.summary || result.summary.startsWith('Unclassified:')) && review.proposed.summary) result.summary = review.proposed.summary
  return telegramChatContextSchema.parse(result)
}

export async function saveTelegramContextReview(auth: McpAuth, chatId: string, revision: number, input: Omit<ReturnType<typeof telegramHistoryReviewSchema.parse>, 'reviewedAt' | 'evidence'> & { evidence: Array<{ messageId: number, note: string }> }) {
  if (auth.kind !== 'telegram' || !auth.telegram.accountUserId) throw createError({ statusCode: 403, message: 'Telegram account required.' })
  assertChatAllowed(auth.scope, chatId)
  const chat = await telegramChat(auth.instance, chatId)
  if (!chat || !archiveChatAllowed(chat, [chatId])) throw createError({ statusCode: 403, message: 'Chat is excluded or unavailable.' })
  const sql = await appDb()
  const [row] = await sql<Array<{ profile: unknown, revision: number }>>`SELECT profile, revision FROM app.telegram_chat_contexts
    WHERE instance = ${auth.instance.id} AND account_user_id = ${auth.telegram.accountUserId} AND chat_id = ${chatId}`
  if (!row || row.revision !== revision) throw createError({ statusCode: 409, message: 'Load the current profile revision before saving a review.' })
  const profile = telegramChatContextSchema.parse(row.profile)
  if (profile.verification === 'confirmed') throw createError({ statusCode: 409, message: 'Owner-confirmed profiles cannot be changed by this tool.' })
  const evidence = []
  for (const item of input.evidence) {
    const source = await telegramAttachmentContext(auth.instance, chatId, item.messageId)
    if (!source) throw createError({ statusCode: 400, message: 'Evidence message is unavailable in this approved chat.' })
    evidence.push({ messageId: item.messageId, timestamp: source.timestamp, note: item.note })
  }
  const review = telegramHistoryReviewSchema.parse({ ...input, evidence, reviewedAt: new Date().toISOString() })
  const updated = mergeTentativeTelegramReview(profile, review)
  const rows = await sql`UPDATE app.telegram_chat_contexts SET profile = ${sql.json(updated)}, revision = revision + 1, updated_at = now(), updated_by = ${auth.user.id}
    WHERE instance = ${auth.instance.id} AND account_user_id = ${auth.telegram.accountUserId} AND chat_id = ${chatId} AND revision = ${revision} RETURNING revision`
  if (!rows.length) throw createError({ statusCode: 409, message: 'Profile changed concurrently. Reload before saving.' })
  console.info(JSON.stringify({ event: 'telegram_context_history_review_saved', tokenId: auth.tokenId, chatId, revision: rows[0]!.revision, status: review.status, evidenceCount: evidence.length }))
  return { chatId, revision: rows[0]!.revision, chatContext: await telegramChatContextForRead(auth, chatId),
    note: 'Tentative context only. Source IDs and timestamps verified; interpretation and coverage are agent-reported. No read, send, consent, routing or permission changes.' }
}

export async function listTelegramContextReview(auth: McpAuth, lane: 'review' | 'questions', limit: number) {
  if (auth.kind !== 'telegram' || !auth.telegram.accountUserId || auth.scope.allChats) throw createError({ statusCode: 403, message: 'An explicit approved Telegram chat scope is required.' })
  const ids = auth.scope.chatJids
  const sql = await appDb()
  const rows = ids.length ? await sql<Array<{ chat_id: string, review: { status: string } | null }>>`SELECT chat_id, profile->'historyReview' AS review
    FROM app.telegram_chat_contexts WHERE instance = ${auth.instance.id} AND account_user_id = ${auth.telegram.accountUserId}
    AND chat_id IN ${sql(ids)} AND profile->>'verification' = 'suggested'` : []
  const counts = { needsHistory: 0, partial: 0, awaitingOwner: 0, evidenceReviewed: 0 }
  for (const row of rows) {
    if (!row.review) counts.needsHistory++
    else if (row.review.status === 'partial') counts.partial++
    else if (row.review.status === 'awaiting-owner') counts.awaitingOwner++
    else counts.evidenceReviewed++
  }
  const eligible = rows.filter(row => lane === 'questions' ? row.review?.status === 'awaiting-owner' : !row.review || row.review.status === 'partial').map(row => row.chat_id)
  const page = eligible.length ? await listTelegramChats(auth.instance, { allowedChatIds: eligible, take: limit, skip: 0 }) : { chats: [], hasMore: false }
  const chats = page.chats.filter(chat => archiveChatAllowed(chat, ids))
  const contexts = await telegramChatContexts(auth, chats)
  return { lane, counts, count: chats.length, hasMore: page.hasMore, chats: chats.map(chat => ({ chatId: chat.chatId, title: chat.title,
    lastMessageAt: chat.lastMessageAt, history: chat.history, chatContext: contexts.get(chat.chatId) })),
    note: 'Read-only saved-profile work queue ordered by recent chat activity; no live Telegram scan. Counts are scoped saved-profile statuses, not unread counts or proof of full history review. Save a partial checkpoint to resume; awaiting-owner questions and evidence-reviewed tentative profiles are separate. Revisit material new activity with existing chat/unread monitoring.' }
}
