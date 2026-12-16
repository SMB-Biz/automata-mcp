export default defineNitroPlugin((nitro) => {
  let busy = false
  const timer = setInterval(async () => {
    if (busy || !telegramArchiveConfigured()) return
    busy = true
    try {
      // Fast directory-only progress across empty chats; stop after any file batch.
      for (let i = 0; i < 25; i++) if (!await runTelegramArchiveBatch()) break
    }
    catch { console.error('[telegram-archive] Background checkpoint unavailable; retrying later.') }
    finally { busy = false }
  }, 15000)
  timer.unref()
  nitro.hooks.hook('close', () => clearInterval(timer))
})
