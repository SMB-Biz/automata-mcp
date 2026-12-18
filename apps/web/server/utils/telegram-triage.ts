import { createHash, randomUUID } from 'node:crypto'
import type { TransactionSql } from 'postgres'
import type { McpAuth } from './mcp-auth'
import type { AppInstance } from './app-db'
import { archiveChatAllowed } from './telegram-archive-policy'

/** Metadata only, including persistent Eve exclusions already recorded by the archive.
 * Re-evaluated at authentication, so all Telegram tools (including search) inherit it. */
export async function telegramAutomationChatIds(instance: AppInstance, consented: string[]) {
  if (!consented.length) return []
  const directory = await telegramArchiveChatDirectory(instance, consented)
  const sql = await appDb()
  const excluded = await sql<Array<{ chat_id: string }>>`SELECT chat_id FROM app.telegram_media_archive_chats WHERE instance = ${instance.id} AND excluded`
  const remembered = new Set(excluded.map(r => r.chat_id))
  return directory.filter(chat => !remembered.has(chat.chatId) && archiveChatAllowed(chat, consented)).map(c => c.chatId).sort()
}

export function telegramScanWindow(ids: string[], offset: number, limit: number) {
  const start = Number.isInteger(offset) && offset >= 0 && offset < ids.length ? offset : 0
  const batch = ids.slice(start, start + limit)
  const complete = start + batch.length >= ids.length
  return { start, batch, complete, next: complete ? 0 : start + batch.length }
}

type UnreadState = { chatId: string, unreadCount?: number, markedUnread?: boolean, asOf?: string, error?: string, retryAfterSeconds?: number }
export async function telegramUnreadBatch(ids: string[]): Promise<UnreadState[]> {
  if (!ids.length) return []
  try {
    const result = await useTelegramBridge().readStates(ids)
    const byId = new Map(result.map(s => [s.chatId, s]))
    // Only caller-approved IDs can leave this boundary, even with a faulty bridge.
    return ids.map(chatId => {
      const s = byId.get(chatId)
      return s && !s.error && Number.isInteger(s.unreadCount) && s.unreadCount! >= 0
        ? s : { chatId, error: 'Live unread status unknown; retry later. Never treat as zero.' }
    })
  }
  catch (error) {
    const e = error as { data?: { retryAfterSeconds?: number, code?: string } }
    const wait = e.data?.retryAfterSeconds
    return ids.map(chatId => ({ chatId, error: e.data?.code ?? 'Live unread status unavailable; leave unchecked.',
      ...(Number.isFinite(wait) && { retryAfterSeconds: wait }) }))
  }
}

/** One bounded metadata slice, durable checkpoint and fair rotating work queue.
 * The queue is NOT a classifier and never changes Telegram read state. */
export async function continueTelegramTriageScan(auth: McpAuth, limit: number) {
  if (auth.kind !== 'telegram') throw createError({ statusCode: 403, message: 'Telegram required.' })
  const ids = [...auth.scope.chatJids].sort()
  const account = auth.telegram.accountUserId!
  const fingerprint = createHash('sha256').update(JSON.stringify([account, ids])).digest('hex')
  const owner = randomUUID()
  const sql = await appDb()
  const scan = await sql.begin(async tx => {
    await tx`INSERT INTO app.telegram_triage_scans(token_id, account_user_id, scope_hash)
      VALUES(${auth.tokenId}, ${account}, ${fingerprint}) ON CONFLICT DO NOTHING`
    const [row] = await tx`SELECT *, lease_until > now() AS busy, GREATEST(0, EXTRACT(EPOCH FROM next_attempt_at - now()))::int AS wait_seconds FROM app.telegram_triage_scans WHERE token_id = ${auth.tokenId} FOR UPDATE`
    if (Number(row!.wait_seconds) > 0) throw createError({ statusCode: 429, message: 'Telegram cooldown active; scan checkpoint retained.', data: { retryAfterSeconds: row!.wait_seconds } })
    if (row!.busy) throw createError({ statusCode: 409, message: 'Another scan owns this token checkpoint. Retry later; nothing skipped.' })
    const reset = row!.scope_hash !== fingerprint || row!.account_user_id !== account
    const offset = reset ? 0 : row!.next_offset as number
    await tx`UPDATE app.telegram_triage_scans SET account_user_id = ${account}, scope_hash = ${fingerprint},
      next_offset = ${offset}, completed_sweeps = CASE WHEN ${reset} THEN 0 ELSE completed_sweeps END, lease_owner = ${owner}, lease_until = now() + interval '60 seconds',
      last_complete_at = CASE WHEN ${reset} THEN NULL ELSE last_complete_at END,
      sweep_started_at = CASE WHEN ${reset || offset === 0} THEN now() ELSE sweep_started_at END
      WHERE token_id = ${auth.tokenId}`
    return { ...telegramScanWindow(ids, offset, limit), scopeReset: reset }
  })
  try {
    const states = await telegramUnreadBatch(scan.batch)
    const waitSeconds = Math.max(0, ...states.map(s => Number.isFinite(s.retryAfterSeconds) ? s.retryAfterSeconds! : 0))
    const result = await sql.begin(async tx => {
      const [lease] = await tx`SELECT token_id FROM app.telegram_triage_scans WHERE token_id = ${auth.tokenId} AND lease_owner = ${owner} AND lease_until > now() FOR UPDATE`
      if (!lease) throw createError({ statusCode: 409, message: 'Scan lease expired. Repeat scan; checkpoint was not advanced.' })
      for (const state of states) {
        await tx`INSERT INTO app.telegram_triage_chats(token_id, account_user_id, chat_id, unread_count, marked_unread, status_error, last_status_at)
          VALUES(${auth.tokenId}, ${account}, ${state.chatId}, ${state.unreadCount ?? null}, ${state.markedUnread ?? false}, ${state.error ?? null}, now())
          ON CONFLICT(token_id, account_user_id, chat_id) DO UPDATE SET
          unread_count = EXCLUDED.unread_count, marked_unread = EXCLUDED.marked_unread,
          status_error = EXCLUDED.status_error, last_status_at = EXCLUDED.last_status_at`
      }
      const [progress] = await tx`UPDATE app.telegram_triage_scans SET next_offset = ${scan.next},
        last_complete_at = CASE WHEN ${scan.complete} THEN now() ELSE last_complete_at END,
        completed_sweeps = completed_sweeps + ${scan.complete ? 1 : 0}, next_attempt_at = now() + ${waitSeconds} * interval '1 second', lease_owner = NULL, lease_until = NULL
        WHERE token_id = ${auth.tokenId} AND lease_owner = ${owner}
        RETURNING next_offset, last_complete_at, completed_sweeps, sweep_started_at`
      const queue = await offerTelegramTriageWork(tx, auth, 10)
      const [counts] = ids.length ? await tx`SELECT count(*)::int AS observed,
        count(*) FILTER (WHERE status_error IS NOT NULL)::int AS unknown,
        count(*) FILTER (WHERE unread_count > 0 OR marked_unread OR status_error IS NOT NULL)::int AS pending
        FROM app.telegram_triage_chats WHERE token_id = ${auth.tokenId} AND account_user_id = ${account} AND chat_id IN ${tx(ids)}` : [{ observed: 0, unknown: 0, pending: 0 }]
      return { progress, queue, counts }
    })
    return {
      chats: states.filter(s => !s.error && (s.unreadCount! > 0 || s.markedUnread)), errors: states.filter(s => s.error),
      coverage: { eligibleChats: ids.length, scannedThisCall: scan.batch.length, nextOffset: scan.next,
        metadataSweepAttemptedComplete: scan.complete, allStatusesVerified: result.counts!.unknown === 0 && result.counts!.observed === ids.length, scopeReset: scan.scopeReset,
        lastMetadataSweepAt: result.progress!.last_complete_at, completedSweeps: result.progress!.completed_sweeps,
        statusUnknown: result.counts!.unknown, queuedChats: result.counts!.pending },
      workQueue: result.queue,
      continueScan: true, hasMore: !scan.complete,
      note: 'Metadata coverage is not message processing. Continue bounded scans; process the fair workQueue using actual context and unread receipts. Important/unresolved/unknown messages stay unread; a fetch timestamp is NOT a reviewed or safe-to-clear receipt. No sends or read changes here. Scope changes reset the sweep. Failed statuses remain queued and do not block scanning other chats.',
    }
  }
  finally {
    await sql`UPDATE app.telegram_triage_scans SET lease_owner = NULL, lease_until = NULL WHERE token_id = ${auth.tokenId} AND lease_owner = ${owner}`
  }
}

export async function recordTelegramTriageFetch(auth: McpAuth, chatId: string, state?: { asOf: string, unreadCount: number, markedUnread: boolean }, topicId?: number) {
  if (auth.kind !== 'telegram') return
  const sql = await appDb()
  await sql`UPDATE app.telegram_triage_chats SET last_fetched_at = ${state?.asOf ?? new Date().toISOString()}::timestamptz,
    unread_count = CASE WHEN ${!!state && topicId === undefined} THEN ${state?.unreadCount ?? null} ELSE unread_count END,
    marked_unread = CASE WHEN ${!!state && topicId === undefined} THEN ${state?.markedUnread ?? false} ELSE marked_unread END,
    status_error = CASE WHEN ${!!state && topicId === undefined} THEN NULL ELSE status_error END
    WHERE token_id = ${auth.tokenId} AND account_user_id = ${auth.telegram.accountUserId!} AND chat_id = ${chatId}`
}

export async function recordTelegramTriageMark(auth: McpAuth, chatId: string, boundary: number, unreadCount?: number) {
  if (auth.kind !== 'telegram') return
  const sql = await appDb()
  await sql`UPDATE app.telegram_triage_chats SET last_verified_read_id = GREATEST(COALESCE(last_verified_read_id, 0), ${boundary}),
    unread_count = ${unreadCount ?? null}, status_error = NULL
    WHERE token_id = ${auth.tokenId} AND account_user_id = ${auth.telegram.accountUserId!} AND chat_id = ${chatId}`
}

export async function telegramTriageStatus(auth: McpAuth) {
  if (auth.kind !== 'telegram') return undefined
  const sql = await appDb()
  const [scan] = await sql`SELECT next_offset AS "nextOffset", completed_sweeps AS "completedSweeps",
    sweep_started_at AS "sweepStartedAt", last_complete_at AS "lastAttemptedSweepAt"
    FROM app.telegram_triage_scans WHERE token_id = ${auth.tokenId} AND account_user_id = ${auth.telegram.accountUserId!}`
  if (!scan) return { started: false, eligibleChats: auth.scope.chatJids.length }
  const ids = auth.scope.chatJids
  const [counts] = ids.length ? await sql`SELECT count(*)::int AS "observedChats",
    count(*) FILTER (WHERE status_error IS NOT NULL)::int AS "unknownStatusChats",
    count(*) FILTER (WHERE unread_count > 0 OR marked_unread)::int AS "knownUnreadChats",
    count(*) FILTER (WHERE status_error = 'Synced activity requires live unread verification.')::int AS "activityCandidates",
    count(*) FILTER (WHERE unread_count > 0 OR marked_unread OR status_error IS NOT NULL)::int AS "queuedChats",
    max(last_status_at) AS "lastStatusAt", max(last_fetched_at) AS "lastFetchedAt"
    FROM app.telegram_triage_chats WHERE token_id = ${auth.tokenId} AND account_user_id = ${auth.telegram.accountUserId!} AND chat_id IN ${sql(ids)}` : [{}]
  return { started: true, eligibleChats: ids.length, ...scan, ...counts,
    note: 'Metadata attempts only. Fetches do not prove review. Unknown statuses and unresolved content must remain unread.' }
}


/** A separate content lane: no Telegram RPC and no scan lease/cooldown dependency.
 * Synced activity is discovery only; every candidate still requires a live unread
 * fetch and actual review before an exact receipt can be used. */
export async function pendingTelegramTriageWork(auth: McpAuth, limit: number) {
  if (auth.kind !== 'telegram') throw createError({ statusCode: 403, message: 'Telegram required.' })
  const ids = auth.scope.chatJids
  const sql = await appDb()
  const activity = await telegramTriageActivity(auth.instance, ids)
  if (ids.length) {
    const prior = await sql`SELECT chat_id, status_error, last_status_at, last_fetched_at FROM app.telegram_triage_chats
      WHERE token_id = ${auth.tokenId} AND account_user_id = ${auth.telegram.accountUserId!} AND chat_id IN ${sql(ids)}`
    const byId = new Map(prior.map(row => [row.chat_id as string, row]))
    for (const item of activity) {
      // Recheck exact consent even if the metadata source is faulty.
      if (!ids.includes(item.chatId)) continue
      const row = byId.get(item.chatId)
      const checkedAt = Math.max(new Date(row?.status_error ? 0 : row?.last_status_at ?? 0).getTime(), new Date(row?.last_fetched_at ?? 0).getTime())
      const activityAt = Math.max(new Date(item.lastMessageAt ?? 0).getTime(), item.unreadCount > 0 ? new Date(item.unreadAsOf ?? 0).getTime() : 0)
      if (activityAt <= checkedAt) continue
      await sql`INSERT INTO app.telegram_triage_chats(token_id, account_user_id, chat_id, unread_count, status_error, last_status_at)
        VALUES(${auth.tokenId}, ${auth.telegram.accountUserId!}, ${item.chatId}, NULL, 'Synced activity requires live unread verification.', 'epoch')
        ON CONFLICT(token_id, account_user_id, chat_id) DO UPDATE SET
        status_error = CASE WHEN app.telegram_triage_chats.unread_count > 0 OR app.telegram_triage_chats.marked_unread
          THEN app.telegram_triage_chats.status_error ELSE EXCLUDED.status_error END`
    }
  }
  const workQueue = await sql.begin(tx => offerTelegramTriageWork(tx, auth, Math.min(limit, 30)))
  return { pendingOnly: true, workQueue, triage: await telegramTriageStatus(auth),
    note: 'Fast content queue from scoped saved statuses and synced activity; NO live Telegram scan was performed. Counts can be stale and activity is only a candidate. Fetch actual unread messages, review every safe-prefix message, then use exact receipts and verify the mark. Keep important, unchecked, unknown and Eve excluded content untouched. Process content before at most one background metadata batch; do not wait for a full sweep.' }
}

/** Reserve capacity for known unread/new activity, while still retrying unknowns.
 * Thousands of old unknown statuses must not crowd the content lane out. */
async function offerTelegramTriageWork(tx: TransactionSql<{}>, auth: McpAuth, take: number) {
  if (auth.kind !== 'telegram' || !auth.scope.chatJids.length) return []
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${auth.tokenId}:${auth.telegram.accountUserId}`}, 0))`
  const knownQuota = Math.max(1, take - 2)
  const queue = await tx`WITH ranked AS (
    SELECT chat_id AS "chatId", unread_count AS "unreadCount", marked_unread AS "markedUnread",
      status_error AS "statusError", last_status_at AS "lastStatusAt", last_fetched_at AS "lastFetchedAt",
      last_verified_read_id AS "lastVerifiedReadId", last_offered_at,
      (unread_count > 0 OR marked_unread OR status_error = 'Synced activity requires live unread verification.') IS TRUE AS actionable,
      row_number() OVER (PARTITION BY ((unread_count > 0 OR marked_unread OR status_error = 'Synced activity requires live unread verification.') IS TRUE)
        ORDER BY last_offered_at NULLS FIRST, chat_id) AS rank
    FROM app.telegram_triage_chats WHERE token_id = ${auth.tokenId} AND account_user_id = ${auth.telegram.accountUserId!}
      AND chat_id IN ${tx(auth.scope.chatJids)} AND (unread_count > 0 OR marked_unread OR status_error IS NOT NULL)
    ) SELECT * FROM ranked ORDER BY CASE WHEN actionable AND rank <= ${knownQuota} THEN 0
      WHEN NOT actionable AND rank <= 2 THEN 1 ELSE 2 END, last_offered_at NULLS FIRST, "chatId" LIMIT ${take}`
  for (const row of queue) await tx`UPDATE app.telegram_triage_chats SET last_offered_at = now()
    WHERE token_id = ${auth.tokenId} AND account_user_id = ${auth.telegram.accountUserId!} AND chat_id = ${row.chatId}`
  return queue
}
