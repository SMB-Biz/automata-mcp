import type { AppInstance } from './app-db'
import { archiveChatAllowed } from './telegram-archive-policy'
import { consentedTelegramChats } from './telegram-consent'

export async function telegramGrantDirectory(instance: AppInstance, account: string) {
  const sql = await appDb()
  return await sql<Array<{ chat_id: string, title: string, participant_count: number | null, expiry: string }>>`
    SELECT chat_id, title, participant_count, valid_until::text AS expiry
    FROM app.telegram_chat_grants WHERE instance = ${instance.id} AND account_user_id = ${account}
      AND revoked_at IS NULL AND valid_until > now()`
}

// Additive only. No expansion of token actions, attachment archives or bulk classification.
export async function withTelegramChatGrants(instance: AppInstance, account: string, baseline: string[]) {
  if (!account) return []
  try {
    const grants = await telegramGrantDirectory(instance, account)
    if (!grants.length) return baseline
    const ids = grants.map(g => g.chat_id)
    const matching: string[] = []
    for (let i = 0; i < ids.length; i += 500) {
      const { chats } = await listTelegramChats(instance, { allowedChatIds: ids.slice(i, i + 500), take: 500, skip: 0 })
      for (const chat of chats) {
        const grant = grants.find(g => g.chat_id === chat.chatId)
        if (grant && grant.title === chat.title && grant.participant_count === (chat.participantCount ?? null)
          && !chat.migratedTo && archiveChatAllowed(chat, ids)) matching.push(chat.chatId)
      }
    }
    const eligible = await telegramAutomationChatIds(instance, matching)
    return [...new Set([...baseline, ...eligible])]
  }
  catch {
    console.error('Additional Telegram grants unavailable. Retaining configured scope only.')
    return baseline
  }
}

export async function telegramGrantAccount(instance: AppInstance) {
  const credentials = telegramCredentialsForInstance(instance)
  if (!credentials) throw createError({ statusCode: 409, message: 'Telegram disconnected.' })
  const account = (await createTelegramBridge(credentials).state('skip')).me?.id
  if (!account) throw createError({ statusCode: 409, message: 'Account unavailable.' })
  const c = useRuntimeConfig()
  const raw = [c.telegramAiConsent, c.telegramAiConsentPart2, c.telegramAiConsentPart3, c.telegramAiConsentPart4].join('')
  const baseline = consentedTelegramChats(raw, instance.id, account)
  const expiries = (JSON.parse(raw || '[]') ?? []).filter((r: { instanceId: string, accountUserId: string }) =>
    r.instanceId === instance.id && r.accountUserId === account)
    .map((r: { validUntil: string }) => Date.parse(r.validUntil)).filter((ms: number) => ms > Date.now())
  return { account, baseline, nextExpiry: expiries.length ? new Date(Math.min(...expiries)).toISOString() : null }
}
