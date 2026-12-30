import { z } from 'zod'

const identity = z.object({ account: z.string().regex(/^\d{1,20}$/), id: z.string().regex(/^-?\d{1,20}$/) })
const decision = z.discriminatedUnion('action', [
  identity.extend({ action: z.literal('revoke') }).strict(),
  identity.extend({ action: z.literal('grant'), title: z.string().min(1).max(512),
    members: z.number().int().positive().nullable(), allParticipantsConsented: z.literal(true),
    evidence: z.string().trim().min(1).max(200), until: z.string().datetime() }).strict(),
])

export default defineEventHandler(async event => {
  const { instance, actor } = await requireManagedInstanceOfKind(event, getRouterParam(event, 'id'), 'telegram')
  if (actor.role !== 'admin') throw createError({ statusCode: 403 })
  const d = await parseBody(event, decision)
  const { account, baseline } = await telegramGrantAccount(instance)
  if (account !== d.account) throw createError({ statusCode: 409, message: 'Account changed.' })
  const sql = await appDb()
  if (d.action === 'revoke') {
    await sql`UPDATE app.telegram_chat_grants SET revoked_at = now(), revoked_by = ${actor.user.id}
      WHERE instance = ${instance.id} AND account_user_id = ${account} AND chat_id = ${d.id} AND revoked_at IS NULL`
    return { revoked: true }
  }
  const chat = await telegramChat(instance, d.id)
  if (!chat || chat.migratedTo || chat.title !== d.title || (chat.participantCount ?? null) !== d.members
    || baseline.includes(d.id) || Date.parse(d.until) <= Date.now()
    || !(await telegramAutomationChatIds(instance, [d.id])).includes(d.id))
    throw createError({ statusCode: 409, message: 'Ineligible or changed chat, or invalid expiry. Refresh and review.' })
  await sql.begin(async tx => {
    await tx`UPDATE app.telegram_chat_grants SET revoked_at = now()
      WHERE instance = ${instance.id} AND account_user_id = ${account} AND chat_id = ${d.id}
      AND revoked_at IS NULL AND valid_until <= now()`
    await tx`INSERT INTO app.telegram_chat_grants
      (instance, account_user_id, chat_id, title, participant_count, evidence_ref, valid_until, decided_by)
      VALUES (${instance.id}, ${account}, ${d.id}, ${d.title}, ${d.members}, ${d.evidence}, ${d.until}, ${actor.user.id})`
  })
  return { granted: true }
})
