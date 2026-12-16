import { z } from 'zod'
export default defineEventHandler(async event => {
  const { token, can } = await resolveTokenForActor(event, getRouterParam(event, 'id'))
  if (can !== 'manage') throw createError({ statusCode: 403, message: 'Only the connection manager can start or pause its archive.' })
  const input = await parseBody(event, z.object({ enabled: z.boolean(), maxBytes: z.number().int().positive().max(10000000000).default(10000000000) }))
  return await startTelegramArchive(token.id, input.enabled, input.maxBytes)
})
