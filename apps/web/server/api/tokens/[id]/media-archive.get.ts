export default defineEventHandler(async event => {
  const { token, can } = await resolveTokenForActor(event, getRouterParam(event, 'id'))
  if (can !== 'manage') throw createError({ statusCode: 403, message: 'Only the connection manager can inspect archive administration.' })
  return await telegramArchiveStatus(token.instance)
})
