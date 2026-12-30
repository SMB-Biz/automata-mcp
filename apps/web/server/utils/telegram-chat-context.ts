import { telegramChatContextSchema, telegramContextGuidance, telegramLeaveVisibility, suggestTelegramChatContext } from '#shared/telegram-chat-context'
import type { TelegramChatContext } from '#shared/telegram-chat-context'
import type { McpAuth } from './mcp-auth'
import type { AppInstance } from './app-db'
import { archiveChatAllowed } from './telegram-archive-policy'
import { consentedTelegramChats } from './telegram-consent'

type ContextRow = { chat_id: string, profile: TelegramChatContext, revision: number, updated_at: string }

/** Callers pass MCP auth already intersected with current consent. No unrestricted lookup. */
export async function telegramChatContexts(auth: McpAuth, chats: Array<{ chatId: string, title?: string, username?: string }>) {
  if (auth.kind !== 'telegram') throw createError({ statusCode: 403, message: 'Telegram connection required.' })
  const allowed = chats.filter(chat => archiveChatAllowed(chat, auth.scope.allChats ? chats.map(c => c.chatId) : auth.scope.chatJids))
  for (const chat of allowed) assertChatAllowed(auth.scope, chat.chatId)
  const ids = allowed.map(chat => chat.chatId)
  const sql = await appDb()
  const rows = ids.length ? await sql<ContextRow[]>`
    SELECT chat_id, profile, revision, updated_at FROM app.telegram_chat_contexts
    WHERE instance = ${auth.instance.id} AND account_user_id = ${auth.telegram.accountUserId!} AND chat_id IN ${sql(ids)}` : []
  const result = new Map<string, unknown>()
  for (const chat of allowed) {
    const row = rows.find(r => r.chat_id === chat.chatId)
    const profile = row ? telegramChatContextSchema.parse(row.profile) : suggestTelegramChatContext(chat.title)
    // Never disclose an out-of-scope routing target, even from an approved profile.
    if (profile) {
      for (const key of ['privateChatId', 'coreGroupChatId'] as const) {
        const targetId = profile[key]
        if (!targetId) continue
        const targetAllowed = auth.scope.allChats || auth.scope.chatJids.includes(targetId)
        const target = targetAllowed ? await telegramChat(auth.instance, targetId) : undefined
        if (!target || !archiveChatAllowed(target, [targetId])) delete profile[key]
      }
    }
    const stale = row ? Date.now() - Date.parse(row.updated_at) > 90 * 86400000 : false
    result.set(chat.chatId, { profile: profile ?? null, revision: row?.revision ?? 0, updatedAt: row?.updated_at,
      guidance: telegramContextGuidance(profile, stale), source: row ? 'connection-manager' : profile ? 'directory-hint' : 'not-classified' })
  }
  return result
}

export async function telegramChatContextForRead(auth: McpAuth, chatId: string) {
  assertChatAllowed(auth.scope, chatId)
  const chat = await telegramChat(auth.instance, chatId)
  if (!chat) return { profile: null, guidance: telegramContextGuidance() }
  const context = (await telegramChatContexts(auth, [chat])).get(chatId)
  return context ? { ...context as Record<string, unknown>, leave: telegramLeaveVisibility(chat.type) } : { profile: null, excluded: true }
}

/** Session UI requires management before entering here; account binding survives relinking safely. */
export async function telegramManagedContextAccess(instance: AppInstance, chatId: string) {
  const telegram = telegramCredentialsForInstance(instance)
  if (!telegram) throw createError({ statusCode: 409, message: 'Telegram is not linked.' })
  const state = await createTelegramBridge(telegram).state('skip')
  const account = state.me?.id
  if (!account) throw createError({ statusCode: 409, message: 'Verify the linked Telegram account first.' })
  const c = useRuntimeConfig()
  const ids = consentedTelegramChats([c.telegramAiConsent, c.telegramAiConsentPart2, c.telegramAiConsentPart3, c.telegramAiConsentPart4].join(''), instance.id, account)
  if (!ids.includes(chatId)) ids.push(...(await withTelegramChatGrants(instance, account, [])))
  if (!ids.includes(chatId)) throw createError({ statusCode: 403, message: 'Chat is not currently approved and consented.' })
  const chat = await telegramChat(instance, chatId)
  if (!chat || !archiveChatAllowed(chat, ids)) throw createError({ statusCode: 403, message: 'Chat context is excluded or unavailable.' })
  return { account, chat, ids }
}

export async function readManagedTelegramContext(instance: AppInstance, chatId: string) {
  const { account, chat } = await telegramManagedContextAccess(instance, chatId)
  const sql = await appDb()
  const [row] = await sql<ContextRow[]>`SELECT chat_id, profile, revision, updated_at FROM app.telegram_chat_contexts WHERE instance = ${instance.id} AND account_user_id = ${account} AND chat_id = ${chatId}`
  return { chatId, title: chat.title, profile: row?.profile ?? telegramChatContextSchema.parse({}), revision: row?.revision ?? 0, updatedAt: row?.updated_at, leave: telegramLeaveVisibility(chat.type) }
}

export async function saveManagedTelegramContext(instance: AppInstance, chatId: string, profile: TelegramChatContext, expectedRevision: number, actorId: string) {
  const { account, ids } = await telegramManagedContextAccess(instance, chatId)
  for (const targetId of [profile.privateChatId, profile.coreGroupChatId].filter((id): id is string => Boolean(id))) {
    if (!ids.includes(targetId)) throw createError({ statusCode: 403, message: 'Routing target must be currently approved and consented.' })
    const target = await telegramChat(instance, targetId)
    if (!target || !archiveChatAllowed(target, ids)) throw createError({ statusCode: 403, message: 'Routing target is excluded or unavailable.' })
  }
  const sql = await appDb()
  const rows = expectedRevision === 0
    ? await sql`INSERT INTO app.telegram_chat_contexts(instance, account_user_id, chat_id, profile, updated_by)
      VALUES(${instance.id}, ${account}, ${chatId}, ${sql.json(profile)}, ${actorId}) ON CONFLICT DO NOTHING RETURNING revision`
    : await sql`UPDATE app.telegram_chat_contexts SET profile = ${sql.json(profile)}, revision = revision + 1, updated_at = now(), updated_by = ${actorId}
      WHERE instance = ${instance.id} AND account_user_id = ${account} AND chat_id = ${chatId} AND revision = ${expectedRevision} RETURNING revision`
  if (!rows.length) throw createError({ statusCode: 409, message: 'This profile changed. Load it again before saving.' })
  console.info(JSON.stringify({ event: 'telegram_context_updated', instance: instance.id, actorId, revision: rows[0]!.revision }))
  return await readManagedTelegramContext(instance, chatId)
}
