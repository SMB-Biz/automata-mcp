import { createHash, randomUUID } from 'node:crypto'
import type { TransactionSql } from 'postgres'
import type { McpAuth } from './mcp-auth'
import type { AppInstance } from './app-db'
import { archiveChatAllowed } from './telegram-archive-policy'
import { verifyTelegramReadReceipt, verifyTelegramReviewReceipt } from './telegram-read-receipt'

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

type UnreadState = { chatId: string, unreadCount?: number, markedUnread?: boolean, asOf?: string, error?: string, errorCode?: string, retryAfterSeconds?: number, topMessageId?: number }
export async function telegramUnreadBatch(ids: string[]): Promise<UnreadState[]> {
  if (!ids.length) return []
  try {
    const result = await useTelegramBridge().readStates(ids)
    const byId = new Map(result.map(s => [s.chatId, s]))
    // Only caller-approved IDs can leave this boundary, even with a faulty bridge.
    return ids.map(chatId => {
      const s = byId.get(chatId)
      return s && !s.error && Number.isInteger(s.unreadCount) && s.unreadCount! >= 0 && Number.isFinite(Date.parse(s.asOf ?? ''))
        ? s : { chatId, error: 'Live unread status unknown; never assume zero.', errorCode: s?.errorCode ?? 'telegram_status_unknown', retryAfterSeconds: s?.retryAfterSeconds }
    })
  }
  catch (error) {
    const e = error as { data?: { retryAfterSeconds?: number, code?: string } }
    const wait = e.data?.retryAfterSeconds
    return ids.map(chatId => ({ chatId, error: 'Live unread status unavailable; leave unchecked.', errorCode: e.data?.code ?? 'telegram_status_unknown',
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
    const attemptedAt = new Date().toISOString()
    const states = await telegramUnreadBatch(scan.batch)
    const waitSeconds = Math.max(5, ...states.map(s => Number.isFinite(s.retryAfterSeconds) ? s.retryAfterSeconds! : 0))
    const result = await sql.begin(async tx => {
      const [lease] = await tx`SELECT token_id FROM app.telegram_triage_scans WHERE token_id = ${auth.tokenId} AND lease_owner = ${owner} AND lease_until > now() FOR UPDATE`
      if (!lease) throw createError({ statusCode: 409, message: 'Scan lease expired. Repeat scan; checkpoint was not advanced.' })
      await storeTelegramTriageStates(tx, auth, states, attemptedAt)
      // A completely rate-limited/timed-out batch was not a completed slice.
      const retrySameSlice = states.length > 0 && states.every(s => s.error && s.errorCode !== 'dialog_unavailable')
      const nextOffset = retrySameSlice ? scan.start : scan.next
      const complete = scan.complete && !retrySameSlice
      const [progress] = await tx`UPDATE app.telegram_triage_scans SET next_offset = ${nextOffset},
        last_complete_at = CASE WHEN ${complete} THEN now() ELSE last_complete_at END,
        completed_sweeps = completed_sweeps + ${complete ? 1 : 0}, next_attempt_at = now() + ${waitSeconds} * interval '1 second', lease_owner = NULL, lease_until = NULL
        WHERE token_id = ${auth.tokenId} AND lease_owner = ${owner}
        RETURNING next_offset, last_complete_at, completed_sweeps, sweep_started_at`
      const queue = await offerTelegramTriageWork(tx, auth, 10)
      const [counts] = ids.length ? await tx`SELECT count(*)::int AS observed,
        count(*) FILTER (WHERE status_error IS NOT NULL)::int AS unknown,
        count(*) FILTER (WHERE unread_count > 0 OR marked_unread OR status_error IS NOT NULL)::int AS pending
        FROM app.telegram_triage_chats WHERE token_id = ${auth.tokenId} AND account_user_id = ${account} AND chat_id IN ${tx(ids)}` : [{ observed: 0, unknown: 0, pending: 0 }]
      return { progress, queue, counts, nextOffset, complete }
    })
    return {
      chats: states.filter(s => !s.error && (s.unreadCount! > 0 || s.markedUnread)), errors: states.filter(s => s.error),
      coverage: { eligibleChats: ids.length, scannedThisCall: scan.batch.length, nextOffset: result.nextOffset,
        metadataSweepAttemptedComplete: result.complete, allStatusesVerified: result.counts!.unknown === 0 && result.counts!.observed === ids.length, scopeReset: scan.scopeReset,
        lastMetadataSweepAt: result.progress!.last_complete_at, completedSweeps: result.progress!.completed_sweeps,
        statusUnknown: result.counts!.unknown, queuedChats: result.counts!.pending },
      workQueue: result.queue,
      continueScan: true, hasMore: !result.complete,
      note: 'Metadata coverage is not message processing. Continue bounded scans; process the fair workQueue using actual context and unread receipts. Important/unresolved/unknown messages stay unread; a fetch timestamp is NOT a reviewed or safe-to-clear receipt. No sends or read changes here. Scope changes reset the sweep. Failed statuses remain queued and do not block scanning other chats.',
    }
  }
  finally {
    await sql`UPDATE app.telegram_triage_scans SET lease_owner = NULL, lease_until = NULL WHERE token_id = ${auth.tokenId} AND lease_owner = ${owner}`
  }
}

/** Store only fresh real Telegram snapshots, not guessed local read counts. */
export async function recordTelegramTriageState(auth: McpAuth, state: {
  chatId: string, unreadCount: number, markedUnread: boolean, asOf: string, topMessageId?: number,
  chatUnreadCount?: number,
}, topicId?: number) {
  if (auth.kind !== 'telegram' || !auth.scope.chatJids.includes(state.chatId)) return
  const count = topicId === undefined ? state.unreadCount : state.chatUnreadCount
  if (!Number.isInteger(count) || count! < 0 || !Number.isFinite(Date.parse(state.asOf))) return
  const sql = await appDb()
  await sql.begin(tx => storeTelegramTriageStates(tx, auth, [{ chatId: state.chatId, unreadCount: count,
    markedUnread: state.markedUnread, asOf: state.asOf, ...(topicId === undefined && { topMessageId: state.topMessageId }) }], state.asOf))
}

export async function recordTelegramTriageFetch(auth: McpAuth, chatId: string, state?: {
  asOf: string, unreadCount: number, markedUnread: boolean, topMessageId?: number, chatUnreadCount?: number,
}, topicId?: number) {
  if (auth.kind !== 'telegram') return
  if (state) await recordTelegramTriageState(auth, { ...state, chatId }, topicId)
  const sql = await appDb()
  await sql`UPDATE app.telegram_triage_chats SET last_fetched_at = GREATEST(last_fetched_at, ${state?.asOf ?? new Date().toISOString()}::timestamptz)
    WHERE token_id = ${auth.tokenId} AND account_user_id = ${auth.telegram.accountUserId!} AND chat_id = ${chatId}`
}

export async function recordTelegramTriageMark(auth: McpAuth, chatId: string, boundary: number, unreadCount?: number, asOf?: string, markedUnread = false) {
  if (auth.kind !== 'telegram') return
  if (asOf && unreadCount !== undefined) await recordTelegramTriageState(auth, { chatId, unreadCount, markedUnread, asOf })
  const sql = await appDb()
  await sql`UPDATE app.telegram_triage_chats SET last_verified_read_id = GREATEST(COALESCE(last_verified_read_id, 0), ${boundary})
    WHERE token_id = ${auth.tokenId} AND account_user_id = ${auth.telegram.accountUserId!} AND chat_id = ${chatId}`
}

/** Failures preserve the previous count and successful timestamp. Retry metadata
 * is separate; old/late results cannot replace a newer successful snapshot. */
export async function storeTelegramTriageStates(tx: TransactionSql<{}>, auth: McpAuth, states: UnreadState[], attemptedAt: string) {
  if (auth.kind !== 'telegram') return
  for (const state of states) {
    if (!auth.scope.chatJids.includes(state.chatId)) continue
    const valid = !state.error && Number.isInteger(state.unreadCount) && state.unreadCount! >= 0 && !!state.asOf && Number.isFinite(Date.parse(state.asOf))
    if (valid) {
      await tx`INSERT INTO app.telegram_triage_chats(token_id, account_user_id, chat_id, unread_count, marked_unread, status_error,
        last_status_at, last_attempt_at, next_retry_at, failure_count, observed_top_id)
        VALUES(${auth.tokenId}, ${auth.telegram.accountUserId!}, ${state.chatId}, ${state.unreadCount!}, ${state.markedUnread ?? false}, NULL,
          ${state.asOf!}::timestamptz, ${attemptedAt}::timestamptz, 'epoch', 0, ${state.topMessageId ?? null})
        ON CONFLICT(token_id, account_user_id, chat_id) DO UPDATE SET
          unread_count = EXCLUDED.unread_count, marked_unread = EXCLUDED.marked_unread, status_error = NULL,
          last_status_at = EXCLUDED.last_status_at, last_attempt_at = GREATEST(app.telegram_triage_chats.last_attempt_at, EXCLUDED.last_attempt_at),
          next_retry_at = 'epoch', failure_count = 0, observed_top_id = COALESCE(EXCLUDED.observed_top_id, app.telegram_triage_chats.observed_top_id)
        WHERE EXCLUDED.last_status_at >= GREATEST(app.telegram_triage_chats.last_status_at, COALESCE(app.telegram_triage_chats.last_attempt_at, 'epoch'))`
    }
    else {
      const code = state.errorCode ?? 'telegram_status_unknown'
      const wait = code === 'dialog_unavailable' ? 86400 : Math.max(15, Math.min(86400, state.retryAfterSeconds ?? 15))
      await tx`INSERT INTO app.telegram_triage_chats(token_id, account_user_id, chat_id, unread_count, status_error, last_status_at,
        last_attempt_at, next_retry_at, failure_count)
        VALUES(${auth.tokenId}, ${auth.telegram.accountUserId!}, ${state.chatId}, NULL, ${code}, 'epoch',
          ${attemptedAt}::timestamptz, now() + ${wait} * interval '1 second', 1)
        ON CONFLICT(token_id, account_user_id, chat_id) DO UPDATE SET
          status_error = EXCLUDED.status_error, last_attempt_at = EXCLUDED.last_attempt_at,
          next_retry_at = now() + GREATEST(${wait}, LEAST(3600, 15 * power(2, LEAST(app.telegram_triage_chats.failure_count, 8)))) * interval '1 second',
          failure_count = app.telegram_triage_chats.failure_count + 1
        WHERE EXCLUDED.last_attempt_at >= app.telegram_triage_chats.last_status_at
          AND EXCLUDED.last_attempt_at >= COALESCE(app.telegram_triage_chats.last_attempt_at, 'epoch')`
    }
  }
}

/** Explicit bounded repair lane for due unknown statuses. Never marks or sends. */
export async function retryTelegramTriageStatuses(auth: McpAuth, limit: number) {
  if (auth.kind !== 'telegram') throw createError({ statusCode: 403, message: 'Telegram required.' })
  const sql = await appDb(), ids = auth.scope.chatJids
  if (!ids.length) return { retryUnknown: true, attempted: 0, repaired: 0, errors: [] }
  const owner = randomUUID()
  const selected = await sql.begin(async tx => {
    const [lease] = await tx`UPDATE app.telegram_triage_scans SET lease_owner = ${owner}, lease_until = now() + interval '60 seconds'
      WHERE token_id = ${auth.tokenId} AND account_user_id = ${auth.telegram.accountUserId!}
        AND (lease_until IS NULL OR lease_until < now()) AND next_attempt_at <= now() RETURNING token_id`
    if (!lease) return { chatIds: [] as string[] }
    const rows = await tx<Array<{ chat_id: string }>>`SELECT chat_id FROM app.telegram_triage_chats WHERE token_id = ${auth.tokenId}
      AND account_user_id = ${auth.telegram.accountUserId!} AND chat_id IN ${tx(ids)}
      AND status_error IS NOT NULL AND status_error != 'Synced activity requires live unread verification.' AND next_retry_at <= now()
      ORDER BY last_attempt_at NULLS FIRST, chat_id LIMIT ${limit}`
    return { chatIds: rows.map(row => row.chat_id) }
  })
  try {
    const requested = selected.chatIds
    const attemptedAt = new Date().toISOString()
    const states = await telegramUnreadBatch(requested)
    const wait = requested.length ? Math.max(5, ...states.map(s => s.retryAfterSeconds ?? 0)) : 0
    await sql.begin(async tx => {
      await storeTelegramTriageStates(tx, auth, states, attemptedAt)
      await tx`UPDATE app.telegram_triage_scans SET next_attempt_at = GREATEST(next_attempt_at, now() + ${wait} * interval '1 second')
        WHERE token_id = ${auth.tokenId} AND lease_owner = ${owner}`
    })
    return { retryUnknown: true, attempted: requested.length, repaired: states.filter(s => !s.error).length,
      errors: states.filter(s => s.error), triage: await telegramTriageStatus(auth),
      note: 'Read-only status reconciliation. Unavailable is not zero/read; backoff is enforced. No content was reviewed, marked or sent.' }
  }
  finally {
    await sql`UPDATE app.telegram_triage_scans SET lease_owner = NULL, lease_until = NULL WHERE token_id = ${auth.tokenId} AND lease_owner = ${owner}`
  }
}

export async function telegramTriageStatus(auth: McpAuth) {
  if (auth.kind !== 'telegram') return undefined
  const sql = await appDb()
  const [scan] = await sql`SELECT next_offset AS "nextOffset", completed_sweeps AS "completedSweeps",
    sweep_started_at AS "sweepStartedAt", last_complete_at AS "lastAttemptedSweepAt", next_attempt_at AS "nextBackgroundAttemptAt", last_queue_check_at AS "lastQueueCheckAt",
    EXTRACT(EPOCH FROM now() - last_queue_check_at)::int AS "queueCheckAgeSeconds"
    FROM app.telegram_triage_scans WHERE token_id = ${auth.tokenId} AND account_user_id = ${auth.telegram.accountUserId!}`
  if (!scan) return { started: false, eligibleChats: auth.scope.chatJids.length }
  const ids = auth.scope.chatJids
  const [counts] = ids.length ? await sql`SELECT count(*)::int AS "observedChats",
    count(*) FILTER (WHERE status_error IS NOT NULL)::int AS "unknownStatusChats",
    count(*) FILTER (WHERE unread_count > 0 OR marked_unread)::int AS "knownUnreadChats",
    count(*) FILTER (WHERE status_error = 'Synced activity requires live unread verification.')::int AS "activityCandidates",
    count(*) FILTER (WHERE unread_count > 0 OR marked_unread OR status_error IS NOT NULL)::int AS "queuedChats",
    count(*) FILTER (WHERE status_error IS NULL AND last_status_at > now() - interval '5 minutes' AND (unread_count > 0 OR marked_unread))::int AS "freshKnownUnreadChats",
    count(*) FILTER (WHERE status_error = 'dialog_unavailable')::int AS "unavailableStatusChats",
    count(*) FILTER (WHERE status_error IS NOT NULL AND next_retry_at > now())::int AS "deferredRetryChats",
    max(last_status_at) AS "lastStatusAt", max(last_attempt_at) AS "lastStatusAttemptAt", max(last_fetched_at) AS "lastFetchedAt"
    FROM app.telegram_triage_chats WHERE token_id = ${auth.tokenId} AND account_user_id = ${auth.telegram.accountUserId!} AND chat_id IN ${sql(ids)}` : [{}]
  const errorBreakdown = ids.length ? await sql`SELECT status_error AS code, count(*)::int AS chats,
    min(next_retry_at) AS "nextRetryAt" FROM app.telegram_triage_chats WHERE token_id = ${auth.tokenId}
    AND account_user_id = ${auth.telegram.accountUserId!} AND chat_id IN ${sql(ids)} AND status_error IS NOT NULL GROUP BY status_error` : []
  return { errorBreakdown, started: true, eligibleChats: ids.length, ...scan, ...counts,
    note: 'Known unread counts retain last successful snapshots on errors; freshKnownUnreadChats requires a successful snapshot within five minutes. Unknown/unavailable and deferred retries are explicit, never zero. Status metadata and fetches do not prove content review.' }
}


/** A separate content lane: no Telegram RPC and no scan lease/cooldown dependency.
 * Synced activity is discovery only; every candidate still requires a live unread
 * fetch and actual review before an exact receipt can be used. */
export async function pendingTelegramTriageWork(auth: McpAuth, limit: number, deferReviewed: TelegramReviewedHold[] = []) {
  if (auth.kind !== 'telegram') throw createError({ statusCode: 403, message: 'Telegram required.' })
  const ids = auth.scope.chatJids
  const sql = await appDb()
  const activity = await telegramTriageActivity(auth.instance, ids)
  if (ids.length) {
    const prior = await sql`SELECT chat_id, status_error, last_status_at, last_attempt_at, last_fetched_at FROM app.telegram_triage_chats
      WHERE token_id = ${auth.tokenId} AND account_user_id = ${auth.telegram.accountUserId!} AND chat_id IN ${sql(ids)}`
    const byId = new Map(prior.map(row => [row.chat_id as string, row]))
    for (const item of activity) {
      // Recheck exact consent even if the metadata source is faulty.
      if (!ids.includes(item.chatId)) continue
      const row = byId.get(item.chatId)
      const checkedAt = Math.max(new Date(row?.last_status_at ?? 0).getTime(), new Date(row?.last_attempt_at ?? 0).getTime(), item.forum ? 0 : new Date(row?.last_fetched_at ?? 0).getTime())
      const activityAt = Math.max(new Date(item.lastMessageAt ?? 0).getTime(), item.unreadCount > 0 ? new Date(item.unreadAsOf ?? 0).getTime() : 0)
      if (activityAt <= checkedAt) continue
      await sql`INSERT INTO app.telegram_triage_chats(token_id, account_user_id, chat_id, unread_count, status_error, last_status_at)
        VALUES(${auth.tokenId}, ${auth.telegram.accountUserId!}, ${item.chatId}, NULL, 'Synced activity requires live unread verification.', 'epoch')
        ON CONFLICT(token_id, account_user_id, chat_id) DO UPDATE SET
        status_error = CASE WHEN app.telegram_triage_chats.unread_count > 0 OR app.telegram_triage_chats.marked_unread
          THEN app.telegram_triage_chats.status_error ELSE EXCLUDED.status_error END`
    }
  }
  const heldReviewed = await validatedTelegramReviewedHolds(auth, deferReviewed)
  const workQueue = await sql.begin(tx => offerTelegramTriageWork(tx, auth, Math.min(limit, 30), heldReviewed.map(h => h.chatId)))
  await sql`UPDATE app.telegram_triage_scans SET last_queue_check_at = now() WHERE token_id = ${auth.tokenId} AND account_user_id = ${auth.telegram.accountUserId!}`
  console.info(JSON.stringify({ event: 'telegram_triage_queue_check', tokenId: auth.tokenId, at: new Date().toISOString(), returned: workQueue.length, held: heldReviewed.length }))
  const triage = await telegramTriageStatus(auth)
  return { pendingOnly: true, workQueue, heldReviewed,
    queueCoverage: { offered: workQueue.length, knownPending: triage && 'queuedChats' in triage && typeof triage.queuedChats === 'number' ? triage.queuedChats : null,
      activityDiscoveryOffered: workQueue.filter(row => !!row && typeof row === 'object' && 'workKind' in row && row.workKind === 'activity-discovery').length,
      completeContentReview: false,
      note: 'This is one rotating offer, not all pending work or proof of review. Process unattempted candidates, then request another pendingOnly batch within the run budget. Activity discovery is not a failed-provider retry; preserve every unfinished cursor.' },
    holdNote: 'Held messages remain unread and included in totals. This is caller-supplied review prioritization, not independent proof of semantic review. Any new message/edit, unknown state, expiry or due follow-up reoffers them. Forum holds are not accepted.',  triage,
    note: 'Fast content queue from scoped saved statuses and synced activity; NO live Telegram scan was performed. Counts can be stale and activity is only a candidate. Fetch actual unread messages, review every safe-prefix message, then use exact receipts and verify the mark. Keep important, unchecked, unknown and Eve excluded content untouched. Process content before at most one background metadata batch; do not wait for a full sweep.' }
}

/** Reserve separate capacity for new activity and known unread, while retrying unknowns.
 * Thousands of old unknown statuses must not crowd the content lane out. */
export async function offerTelegramTriageWork(tx: TransactionSql<{}>, auth: McpAuth, take: number, deferredIds: string[] = []) {
  if (auth.kind !== 'telegram' || !auth.scope.chatJids.length) return []
  await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${auth.tokenId}:${auth.telegram.accountUserId}`}, 0))`
  const discoveryQuota = Math.max(1, Math.floor(take / 2))
  const knownQuota = Math.max(1, take - 2 - discoveryQuota)
  const queue = await tx<Array<{ chatId: string, workKind: 'activity-discovery' | 'known-unread' | 'status-retry' } & Record<string, unknown>>>`WITH ranked AS (
    SELECT chat_id AS "chatId", unread_count AS "unreadCount", marked_unread AS "markedUnread",
      status_error AS "statusError", last_status_at AS "lastStatusAt", last_fetched_at AS "lastFetchedAt",
      last_verified_read_id AS "lastVerifiedReadId", observed_top_id AS "lastObservedTopId", next_retry_at AS "nextRetryAt", last_offered_at,
      (unread_count > 0 OR marked_unread OR status_error = 'Synced activity requires live unread verification.') IS TRUE AS actionable,
      CASE WHEN status_error = 'Synced activity requires live unread verification.' THEN 'activity-discovery'
        WHEN unread_count > 0 OR marked_unread THEN 'known-unread' ELSE 'status-retry' END AS "workKind",
      row_number() OVER (PARTITION BY (CASE WHEN status_error = 'Synced activity requires live unread verification.' THEN 'activity-discovery'
        WHEN unread_count > 0 OR marked_unread THEN 'known-unread' ELSE 'status-retry' END)
        ORDER BY last_offered_at NULLS FIRST, chat_id) AS rank
    FROM app.telegram_triage_chats WHERE token_id = ${auth.tokenId} AND account_user_id = ${auth.telegram.accountUserId!}
      AND chat_id IN ${tx(auth.scope.chatJids)} AND (unread_count > 0 OR marked_unread OR status_error IS NOT NULL)
      AND (status_error IS NULL OR status_error = 'Synced activity requires live unread verification.' OR next_retry_at <= now())
      ${deferredIds.length ? tx`AND chat_id NOT IN ${tx(deferredIds)}` : tx``}
    ) SELECT * FROM ranked WHERE actionable OR rank <= 2 ORDER BY CASE
      WHEN "workKind" = 'activity-discovery' AND rank <= ${discoveryQuota} THEN 0
      WHEN "workKind" = 'known-unread' AND rank <= ${knownQuota} THEN 0
      WHEN NOT actionable AND rank <= 2 THEN 1 ELSE 2 END, last_offered_at NULLS FIRST, "chatId" LIMIT ${take}`
  for (const row of queue) await tx`UPDATE app.telegram_triage_chats SET last_offered_at = now()
    WHERE token_id = ${auth.tokenId} AND account_user_id = ${auth.telegram.accountUserId!} AND chat_id = ${row.chatId}`
  return queue
}


export type TelegramReviewedHold = { chatId: string, throughId: number, readReceipt: string, dueAt?: string }

/** Request-only prioritization, never clearing unread or deleting pending work.
 * The receipt authenticates the exact fetched boundary and pre-fetch timestamp.
 * Current DB metadata must prove no newer message or change since that fetch.
 * Forum topic completeness is not inferred; those stay in the active lane. */
export async function validatedTelegramReviewedHolds(auth: McpAuth, requested: TelegramReviewedHold[], now = Date.now()) {
  if (auth.kind !== 'telegram' || !requested.length) return []
  const claims = requested.filter(h => auth.scope.chatJids.includes(h.chatId) && (!h.dueAt || Date.parse(h.dueAt) > now)
    && (verifyTelegramReadReceipt(`${auth.telegram.apiKey}:${auth.telegram.accountUserId}`, auth.tokenId, h.chatId, h.throughId, h.readReceipt, now)
      || verifyTelegramReviewReceipt(`${auth.telegram.apiKey}:${auth.telegram.accountUserId}`, auth.tokenId, h.chatId, h.throughId, h.readReceipt, now)))
  if (!claims.length) return []
  const rows = await telegramTriageHoldMetadata(auth.instance, claims.map(h => h.chatId))
  const byId = new Map(rows.map(row => [row.chatId, row]))
  const sql = await appDb()
  const known = await sql`SELECT chat_id FROM app.telegram_triage_chats WHERE token_id = ${auth.tokenId}
    AND account_user_id = ${auth.telegram.accountUserId!} AND chat_id IN ${sql(claims.map(h => h.chatId))} AND status_error IS NULL`
  const verified = new Set(known.map(row => row.chat_id))
  return claims.flatMap(h => {
    const row = byId.get(h.chatId)
    const fields = JSON.parse(Buffer.from(h.readReceipt.split('.')[0]!, 'base64url').toString())
    const asOf = typeof fields[5] === 'string' ? Date.parse(fields[5]) : NaN
    if (!row || row.forum !== false || row.topMessageId === null || !Number.isSafeInteger(Number(row.topMessageId)) || !verified.has(h.chatId) || !Number.isFinite(asOf) || !row.changedAt
      || new Date(row.changedAt).getTime() > asOf || Number(row.topMessageId) > h.throughId) return []
    return [{ chatId: h.chatId, throughId: h.throughId, expiresAt: new Date(Math.min(fields[3], h.dueAt ? Date.parse(h.dueAt) : fields[3])).toISOString() }]
  })
}
