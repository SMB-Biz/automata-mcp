import { z } from 'zod'
export default defineEventHandler(async event => {
  const { instance } = await requireManagedInstanceOfKind(event, getRouterParam(event, 'id'), 'telegram')
  const { chatId } = z.object({ chatId: z.string().regex(/^-?\d{1,20}$/) }).parse(getQuery(event))
  return await readManagedTelegramContext(instance, chatId)
})
