/** Platform readiness; no credentials, chat metadata or error details. */
export default defineEventHandler(async () => {
  try {
    const sql = await appDb()
    await sql`SELECT 1`
    return { status: 'ok' }
  }
  catch {
    throw createError({ statusCode: 503, message: 'Service not ready.' })
  }
})
