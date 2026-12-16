import { z } from 'zod'
import { telegramChatContextSchema } from '#shared/telegram-chat-context'
export default defineEventHandler(async event => {
  const { instance, actor } = await requireManagedInstanceOfKind(event, getRouterParam(event, 'id'), 'telegram')
  const { chatId, profile, expectedRevision } = await parseBody(event, z.object({
    chatId: z.string().regex(/^-?\d{1,20}$/), profile: telegramChatContextSchema,
    expectedRevision: z.number().int().min(0).max(2147483646),
  }).strict())
  return await saveManagedTelegramContext(instance, chatId, profile, expectedRevision, actor.user.id)
})
