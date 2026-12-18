import { HttpError } from './http-error.ts'

type Pending = { work: Promise<unknown>, stop: AbortController, expired: boolean }
const clients = new WeakMap<object, { pending: Map<string, Pending>, recovering: boolean, blockedUntil: number }>()

/** Only read-only work. Timed-out promises retain their slot until settled;
 * racing a timer must never create an unbounded abandoned request queue. */
export async function boundedTelegramRead<T>(client: object, key: string, work: (signal: AbortSignal) => Promise<T>,
  recover: () => Promise<void>, timeoutMs = 12_000, watchdogMs = 90_000): Promise<T> {
  let state = clients.get(client)
  if (!state) { state = { pending: new Map(), recovering: false, blockedUntil: 0 }; clients.set(client, state) }
  if (state.blockedUntil > Date.now()) throw new HttpError(429, 'Telegram read cooldown is active.', 'telegram_flood_wait', { retryAfterSeconds: Math.ceil((state.blockedUntil - Date.now()) / 1000) })
  let pending = state.pending.get(key)
  if (!pending) {
    if (state.pending.size >= 4) throw new HttpError(429, 'Telegram read capacity is busy; retry later. Read status is unknown.', 'telegram_read_busy', { retryAfterSeconds: 15 })
    const captured = state
    let watchdog: ReturnType<typeof setTimeout> | undefined
    const stop = new AbortController()
    const running = Promise.resolve().then(() => work(stop.signal)).catch(error => {
      const e = error as { errorMessage?: string, seconds?: number }
      if (/^FLOOD_(PREMIUM_)?WAIT/.test(e?.errorMessage ?? '')) {
        const seconds = Number.isFinite(e.seconds) ? Math.max(1, e.seconds!) : Number(/(\d+)$/.exec(e.errorMessage!)?.[1] ?? 60)
        captured.blockedUntil = Date.now() + seconds * 1000
      }
      throw error
    }).finally(() => { captured.pending.delete(key); clearTimeout(watchdog) })
    running.catch(() => {})
    pending = { work: running, stop, expired: false }
    state.pending.set(key, pending)
    watchdog = setTimeout(() => {
      if (captured.recovering || !captured.pending.has(key)) return
      captured.recovering = true
      // Existing reconnect preserves the encrypted session, database and lock.
      recover().catch(() => {}).finally(() => { captured.recovering = false })
    }, watchdogMs)
    watchdog.unref?.()
  }
  if (pending.expired) throw new HttpError(429, 'Previous Telegram read is still settling; retry later.', 'telegram_read_busy', { retryAfterSeconds: 15 })
  const capturedPending = pending
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([pending.work as Promise<T>, new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        capturedPending.expired = true
        capturedPending.stop.abort()
        reject(new HttpError(504, 'Telegram did not answer this read in time. Status remains unknown; do not mark or assume zero unread.', 'telegram_read_timeout', { retryAfterSeconds: 15 }))
      }, timeoutMs)
    })])
  }
  finally { clearTimeout(timer) }
}

/** Expose Telegram's wait rather than silently sleeping past the HTTP deadline. */
export function telegramReadError(error: unknown): never {
  if (error instanceof HttpError) throw error
  const e = error as { errorMessage?: string, seconds?: number }
  if (/^FLOOD_(PREMIUM_)?WAIT/.test(e?.errorMessage ?? '')) {
    const retryAfterSeconds = Number.isFinite(e.seconds) ? Math.max(1, Math.ceil(e.seconds!)) : Number(/(\d+)$/.exec(e.errorMessage!)?.[1] ?? 60)
    throw new HttpError(429, 'Telegram requires a cooldown. Leave status unknown and retry after the specified wait.', 'telegram_flood_wait', { retryAfterSeconds })
  }
  throw error
}
