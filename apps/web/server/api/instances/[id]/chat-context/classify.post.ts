import { z } from 'zod'
import { telegramNameRuleSchema, classifyTelegramChatName, reconcileTelegramNameContext } from '#shared/telegram-name-context'
import { telegramChatContextSchema } from '#shared/telegram-chat-context'
import { archiveChatAllowed } from '~~/server/utils/telegram-archive-policy'
import { consentedTelegramChats } from '~~/server/utils/telegram-consent'

/** Management session only; no MCP write grant and no message/history/read-state access. */
export default defineEventHandler(async event => {
  const { instance, actor } = await requireManagedInstanceOfKind(event, getRouterParam(event, 'id'), 'telegram')
  const { offset, rules } = await parseBody(event, z.object({
    offset: z.number().int().min(0).max(100000).default(0),
    rules: z.array(telegramNameRuleSchema).max(10).default([]),
  }).strict())
  const credentials = telegramCredentialsForInstance(instance)
  if (!credentials) throw createError({ statusCode: 409, message: 'Telegram is not linked.' })
  const state = await createTelegramBridge(credentials).state('skip')
  const account = state.me?.id
  if (!account) throw createError({ statusCode: 409, message: 'Verify the linked Telegram account first.' })
  const c = useRuntimeConfig()
  const ids = [...new Set(consentedTelegramChats([c.telegramAiConsent, c.telegramAiConsentPart2, c.telegramAiConsentPart3, c.telegramAiConsentPart4].join(''), instance.id, account))].sort()
  const pageIds = ids.slice(offset, offset + 100)
  const page = pageIds.length ? await listTelegramChats(instance, { allowedChatIds: pageIds, take: 100, skip: 0, sort: 'name', dir: 'asc' }) : { chats: [] }
  const sql = await appDb()
  const existingRows = pageIds.length ? await sql<Array<{ chat_id: string, profile: unknown, revision: number }>>`SELECT chat_id, profile, revision FROM app.telegram_chat_contexts
    WHERE instance = ${instance.id} AND account_user_id = ${account} AND chat_id IN ${sql(pageIds)}` : []
  const existing = new Map(existingRows.map(row => [row.chat_id, row]))
  let saved = 0, confirmed = 0, preserved = 0, excluded = 0, unresolved = 0, updated = 0, currentConfirmed = 0, currentTentative = 0
  const questions: Array<{ chatId: string, title: string, business: string, relationship: string }> = []
  for (const chat of page.chats) {
    if (!archiveChatAllowed(chat, pageIds)) { excluded++; continue }
    const profile = classifyTelegramChatName(chat.title ?? chat.username ?? '', chat.type, rules)
    const old = existing.get(chat.chatId)
    if (old) {
      const previous = telegramChatContextSchema.parse(old.profile)
      const replacement = reconcileTelegramNameContext(chat.title ?? chat.username ?? '', previous, old.revision, profile, rules)
      const result = replacement ? await sql`UPDATE app.telegram_chat_contexts SET profile = ${sql.json(replacement)}, revision = revision + 1, updated_at = now(), updated_by = ${actor.user.id}
        WHERE instance = ${instance.id} AND account_user_id = ${account} AND chat_id = ${chat.chatId} AND revision = ${old.revision} RETURNING revision` : []
      if (result.length) updated++; else preserved++
      const current = result.length ? replacement! : previous
      if (current.verification === 'confirmed') currentConfirmed++; else currentTentative++
      continue
    }
    // Insert-only: owner edits and concurrent saves ALWAYS win. Safe to resume/retry.
    const rows = await sql`INSERT INTO app.telegram_chat_contexts(instance, account_user_id, chat_id, profile, updated_by)
      VALUES(${instance.id}, ${account}, ${chat.chatId}, ${sql.json(profile)}, ${actor.user.id})
      ON CONFLICT DO NOTHING RETURNING revision`
    if (!rows.length) { preserved++; continue }
    saved++
    if (profile.verification === 'confirmed') { confirmed++; currentConfirmed++ }
    else {
      currentTentative++
      unresolved++
      if (questions.length < 10) questions.push({ chatId: chat.chatId, title: chat.title ?? chat.username ?? chat.chatId, business: profile.business, relationship: profile.relationship })
    }
  }
  console.info(JSON.stringify({ event: 'telegram_context_batch_saved', instance: instance.id, offset, saved, confirmed, preserved, excluded, unresolved, updated, currentConfirmed, currentTentative }))
  return { offset, nextOffset: offset + pageIds.length, total: ids.length, hasMore: offset + pageIds.length < ids.length,
    saved, confirmed, preserved, excluded, unresolved, updated, currentConfirmed, currentTentative, questions,
    note: 'Name-only classification, not history review. Owner aliases may normalize business names; other saved facts preserved. No read, send, permission or membership action.' }
})
