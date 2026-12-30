import { z } from 'zod'

export default defineEventHandler(async event => {
  const { instance, actor } = await requireManagedInstanceOfKind(event, getRouterParam(event, 'id'), 'telegram')
  if (actor.role !== 'admin') throw createError({ statusCode: 403 })
  setHeader(event, 'Cache-Control', 'private, no-store')
  const { q, skip } = z.object({ q: z.string().trim().max(120).default(''), skip: z.coerce.number().int().nonnegative().max(1000000).default(0) }).parse(getQuery(event))
  const { account, baseline, nextExpiry } = await telegramGrantAccount(instance)
  const grants = await telegramGrantDirectory(instance, account)
  const pending = await telegramPendingDirectory(instance, [...baseline, ...grants.map(g => g.chat_id)], skip, q)
  const eligible = await telegramAutomationChatIds(instance, pending.map(p => p.id))
  const active = await withTelegramChatGrants(instance, account, [])
  return { account, nextExpiry, configured: baseline.length, total: Number(pending[0]?.total ?? 0),
    pending: pending.map(p => ({ ...p, eligible: p.title !== p.id && eligible.includes(p.id) })),
    grants: grants.map(g => ({ ...g, active: active.includes(g.chat_id) })) }
})
