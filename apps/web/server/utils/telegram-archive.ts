import { createHash, randomUUID } from 'node:crypto'
import type { AppInstance, AppMcpToken } from './app-db'
import type { McpScope } from './mcp-scope'
import { consentedTelegramChats } from './telegram-consent'
import { archiveChatAllowed, archiveCanReserve } from './telegram-archive-policy'
import { telegramArchiveConfigured, checkTelegramArchiveBucket, putTelegramArchiveObject, getTelegramArchiveObject } from './telegram-archive-s3'
import { telegramAttachmentHash } from './telegram-attachment-result'

/** Archive authority is re-resolved from live rows, never a retained bearer secret. */
async function archiveAccess(tokenId: string) {
  const sql = await appDb()
  const token = await getRow<AppMcpToken>('mcp_tokens', tokenId)
  if (!token || token.revoked || isPendingRequest(token) || (token.expires_at && Date.parse(token.expires_at) <= Date.now())) throw new Error('archive_access_denied')
  const instance = await getRow<AppInstance>('instances', token.instance)
  if (!instance || instanceKind(instance) !== 'telegram') throw new Error('archive_access_denied')
  const [member] = await sql<Array<{ role: 'admin' | 'member' }>>`SELECT role FROM app.memberships WHERE user_id = ${token.assigned_to} AND org = ${instance.org}`
  if (!member || !authorizesInstance({ role: member.role, orgId: instance.org }, instance.org, await hasAssignment(token.assigned_to, instance.id))) throw new Error('archive_access_denied')
  const scope = scopeFromRecord(token)
  if (!scopeGrantsTool(scope, 'download-telegram-media', true)) throw new Error('archive_access_denied')
  const telegram = telegramCredentialsForInstance(instance)
  if (!telegram) throw new Error('archive_access_denied')
  const linked = await createTelegramBridge(telegram).state('skip')
  telegram.accountUserId = linked.me?.id ?? ''
  const c = useRuntimeConfig()
  const consented = consentedTelegramChats([c.telegramAiConsent, c.telegramAiConsentPart2, c.telegramAiConsentPart3, c.telegramAiConsentPart4].join(''), instance.id, telegram.accountUserId)
    .filter(id => scope.allChats || scope.chatJids.includes(id))
  return { instance, tokenId, telegram, scope: { ...scope, allChats: false, chatJids: consented } }
}

export async function telegramArchiveStatus(instance: string) {
  const sql = await appDb()
  const [state] = await sql`SELECT enabled, status, max_bytes::float8 AS "maxBytes", reserved_bytes::float8 AS "reservedBytes", last_error AS "lastError", updated_at AS "updatedAt" FROM app.telegram_media_archives WHERE instance = ${instance}`
  if (!state) return { configured: telegramArchiveConfigured(), started: false }
  const [counts] = await sql`SELECT count(*) FILTER (WHERE status = 'uploaded')::integer AS "archivedFiles", count(*) FILTER (WHERE status = 'unavailable')::integer AS "unavailableFiles", count(*) FILTER (WHERE status = 'uploading')::integer AS "pendingUploads" FROM app.telegram_media_archive_items WHERE instance = ${instance}`
  const [chats] = await sql`SELECT count(*) FILTER (WHERE NOT excluded)::integer AS "eligibleChats", count(*) FILTER (WHERE initial_complete AND NOT excluded)::integer AS "initialChatsComplete", count(*) FILTER (WHERE excluded)::integer AS "excludedChats" FROM app.telegram_media_archive_chats WHERE instance = ${instance}`
  return { configured: telegramArchiveConfigured(), started: true, ...state, ...counts, ...chats,
    note: 'Private originals; unavailable/oversized items are recorded, not claimed archived. Reserved bytes include manifests and pending retries. No public links. Eve excluded.' }
}

export async function startTelegramArchive(tokenId: string, enabled: boolean, maxBytes: number) {
  if (!archiveCanReserve(0, 1, maxBytes)) throw createError({ statusCode: 400, message: 'Archive limit must be at most the approved 10 GB.' })
  const auth = await archiveAccess(tokenId)
  const sql = await appDb()
  if (!enabled) {
    await sql`UPDATE app.telegram_media_archives SET enabled = false, status = 'paused', updated_at = now() WHERE instance = ${auth.instance.id}`
    return await telegramArchiveStatus(auth.instance.id)
  }
  await checkTelegramArchiveBucket()
  const directory = await telegramArchiveChatDirectory(auth.instance, auth.scope.chatJids)
  const chats = directory
  await sql.begin(async tx => {
    await tx`INSERT INTO app.telegram_media_archives(instance, token_id, enabled, max_bytes)
      VALUES(${auth.instance.id}, ${tokenId}, true, ${maxBytes})
      ON CONFLICT(instance) DO UPDATE SET token_id = EXCLUDED.token_id, enabled = true, max_bytes = EXCLUDED.max_bytes, status = 'queued', last_error = NULL, failures = 0, next_run_at = now(), updated_at = now()`
    for (let i = 0; i < chats.length; i += 200) {
      const rows = chats.slice(i, i + 200).map((chat, index) => ({ instance: auth.instance.id, chat_id: chat.chatId, excluded: !archiveChatAllowed(chat, auth.scope.chatJids), next_poll_at: new Date(Date.now() + i + index) }))
      if (rows.length) await tx`INSERT INTO app.telegram_media_archive_chats ${tx(rows, 'instance', 'chat_id', 'excluded', 'next_poll_at')} ON CONFLICT(instance, chat_id) DO UPDATE SET excluded = app.telegram_media_archive_chats.excluded OR EXCLUDED.excluded`
    }
  })
  return await telegramArchiveStatus(auth.instance.id)
}

/** One worker per archive across replicas; checkpoints survive process restarts. */
export async function runTelegramArchiveBatch() {
  if (!telegramArchiveConfigured()) return
  const sql = await appDb()
  const owner = randomUUID()
  const [job] = await sql<Array<{ instance: string, token_id: string, max_bytes: string }>>`
    UPDATE app.telegram_media_archives SET lease_owner = ${owner}, lease_until = now() + interval '10 minutes', status = 'running', updated_at = now()
    WHERE instance = (SELECT instance FROM app.telegram_media_archives WHERE enabled AND next_run_at <= now() AND (lease_until IS NULL OR lease_until < now()) ORDER BY updated_at LIMIT 1)
      AND enabled AND (lease_until IS NULL OR lease_until < now()) RETURNING instance, token_id, max_bytes`
  if (!job) return
  let failed = false
  try {
    let auth = await archiveAccess(job.token_id)
    const [chat] = await sql<Array<{ chat_id: string, last_message_id: number }>>`SELECT chat_id, last_message_id FROM app.telegram_media_archive_chats WHERE instance = ${job.instance} AND NOT excluded AND next_poll_at <= now() ORDER BY next_poll_at, chat_id LIMIT 1`
    if (!chat) return
    const directory = await telegramArchiveChatDirectory(auth.instance, [chat.chat_id])
    if (!directory[0] || !archiveChatAllowed(directory[0], auth.scope.chatJids)) {
      if (directory[0] && auth.scope.chatJids.includes(chat.chat_id)) await sql`UPDATE app.telegram_media_archive_chats SET excluded = true WHERE instance = ${job.instance} AND chat_id = ${chat.chat_id}`
      await sql`UPDATE app.telegram_media_archive_chats SET next_poll_at = now() + interval '6 hours' WHERE instance = ${job.instance} AND chat_id = ${chat.chat_id}`
      return
    }
    const ids = await telegramArchiveMessageIds(auth.instance, chat.chat_id, chat.last_message_id)
    for (const { messageId } of ids) {
      auth = await archiveAccess(job.token_id)
      const [active] = await sql`SELECT enabled FROM app.telegram_media_archives WHERE instance = ${job.instance} AND lease_owner = ${owner}`
      if (!active?.enabled || !auth.scope.chatJids.includes(chat.chat_id)) return
      // Refresh the name-only exclusion check before each actual file fetch.
      const current = await telegramArchiveChatDirectory(auth.instance, [chat.chat_id])
      if (!current[0] || !archiveChatAllowed(current[0], auth.scope.chatJids)) {
        if (current[0] && auth.scope.chatJids.includes(chat.chat_id)) await sql`UPDATE app.telegram_media_archive_chats SET excluded = true WHERE instance = ${job.instance} AND chat_id = ${chat.chat_id}`
        return
      }
      await sql`UPDATE app.telegram_media_archives SET lease_until = now() + interval '10 minutes' WHERE instance = ${job.instance} AND lease_owner = ${owner}`
      const [prior] = await sql`SELECT status, bytes::float8 AS bytes, object_key, meta FROM app.telegram_media_archive_items WHERE instance = ${job.instance} AND chat_id = ${chat.chat_id} AND message_id = ${messageId}`
      if (prior?.status !== 'uploaded' && prior?.status !== 'unavailable') {
        try {
          const context = await telegramAttachmentContext(auth.instance, chat.chat_id, messageId)
          if (!context) throw createError({ statusCode: 404, message: 'Message unavailable.' })
          const opened = await openTelegramMedia(auth, chat.chat_id, messageId, 50 * 1024 * 1024, AbortSignal.timeout(130000))
          const data = await readStreamCapped(opened.body, opened.cap)
          if (opened.meta.size !== undefined && opened.meta.size !== data.length) throw new Error('archive_size_mismatch')
          const sha256 = telegramAttachmentHash({ data, mimeType: opened.meta.mimeType })
          const key = `telegram/${job.instance}/${createHash('sha256').update(chat.chat_id).digest('hex').slice(0, 24)}/${messageId}/${sha256}`
          const meta = { ...context, ...opened.meta, size: data.length, sha256, archivedAt: prior?.meta?.archivedAt ?? new Date().toISOString() }
          const manifest = Buffer.from(JSON.stringify(meta))
          const total = data.length + manifest.length
          if (prior && (prior.meta?.sha256 !== sha256 || Number(prior.bytes) !== total)) throw new Error('archive_pending_source_changed')
          if (!prior) {
            const reserved = await sql.begin(async tx => {
              const rows = await tx`UPDATE app.telegram_media_archives SET reserved_bytes = reserved_bytes + ${total} WHERE instance = ${job.instance} AND enabled AND lease_owner = ${owner} AND reserved_bytes + ${total} <= max_bytes RETURNING instance`
              if (!rows.length) return false
              await tx`INSERT INTO app.telegram_media_archive_items(instance, chat_id, message_id, status, bytes, object_key, meta) VALUES(${job.instance}, ${chat.chat_id}, ${messageId}, 'uploading', ${total}, ${key}, ${tx.json(meta)})`
              return true
            })
            if (!reserved) {
              await sql`UPDATE app.telegram_media_archives SET enabled = false, status = 'limit_reached', last_error = 'Approved archive limit reached.', updated_at = now() WHERE instance = ${job.instance} AND enabled AND lease_owner = ${owner}`
              return
            }
          }
          // Stable keys overwrite on retry; the reservation is not charged twice.
          await putTelegramArchiveObject(key, data, opened.meta.mimeType, sha256)
          await putTelegramArchiveObject(key + '.json', manifest, 'application/json', createHash('sha256').update(manifest).digest('hex'))
          await sql`UPDATE app.telegram_media_archive_items SET status = 'uploaded', error_code = NULL, updated_at = now() WHERE instance = ${job.instance} AND chat_id = ${chat.chat_id} AND message_id = ${messageId}`
        }
        catch (error) {
          const status = httpStatusOf(error)
          if ([404, 410, 413, 422].includes(status ?? 0) && !prior) {
            await sql`INSERT INTO app.telegram_media_archive_items(instance, chat_id, message_id, status, error_code) VALUES(${job.instance}, ${chat.chat_id}, ${messageId}, 'unavailable', ${'http_' + status}) ON CONFLICT DO NOTHING`
          }
          else throw error
        }
      }
      await sql`UPDATE app.telegram_media_archive_chats SET last_message_id = ${messageId} WHERE instance = ${job.instance} AND chat_id = ${chat.chat_id}`
    }
    await sql`UPDATE app.telegram_media_archive_chats SET initial_complete = initial_complete OR ${ids.length < 3}, next_poll_at = now() + ${ids.length < 3 ? '6 hours' : '0 seconds'}::interval WHERE instance = ${job.instance} AND chat_id = ${chat.chat_id}`
    if (ids.length) console.info(JSON.stringify({ event: 'telegram_archive_batch', instance: job.instance, checked: ids.length }))
    return ids.length === 0
  }
  catch (error) {
    failed = true
    const access = (error as Error).message === 'archive_access_denied'
    const sourceChanged = (error as Error).message === 'archive_pending_source_changed'
    await sql`UPDATE app.telegram_media_archives SET enabled = CASE WHEN ${access || sourceChanged} OR failures >= 7 THEN false ELSE enabled END,
      status = CASE WHEN ${access} THEN 'access_paused' WHEN ${sourceChanged} OR failures >= 7 THEN 'error_paused' ELSE 'retrying' END,
      last_error = ${access ? 'Token access, media permission, or consent unavailable.' : sourceChanged ? 'Source changed during a pending upload; manual review required.' : 'Temporary failure; checkpoint retained. Repeated failures pause automatically.'},
      failures = failures + 1, next_run_at = now() + least(3600, 15 * power(2, least(failures, 8))) * interval '1 second', updated_at = now()
      WHERE instance = ${job.instance} AND lease_owner = ${owner}`
  }
  finally {
    await sql`UPDATE app.telegram_media_archives SET lease_until = NULL, lease_owner = NULL, failures = CASE WHEN ${failed} THEN failures ELSE 0 END, updated_at = now() WHERE instance = ${job.instance} AND lease_owner = ${owner}`
  }
}

/** Cache lookup still requires current token consent/scope and the live synced message version. */
export async function openTelegramArchivedMedia(auth: { instance: AppInstance, scope: McpScope }, chatId: string, messageId: number, cap: number) {
  if (!telegramArchiveConfigured()) return undefined
  assertChatAllowed(auth.scope, chatId)
  const sql = await appDb()
  const [item] = await sql`SELECT object_key, meta FROM app.telegram_media_archive_items WHERE instance = ${auth.instance.id} AND chat_id = ${chatId} AND message_id = ${messageId} AND status = 'uploaded'`
  if (!item) return undefined
  const current = await telegramAttachmentContext(auth.instance, chatId, messageId)
  if (!current || (current.editedAt ?? '') !== (item.meta.editedAt ?? '')) return undefined
  if (Number(item.meta.size) > cap) throw createError({ statusCode: 413, message: 'Archived original exceeds the requested byte budget.', data: { size: item.meta.size } })
  const response = await getTelegramArchiveObject(item.object_key)
  if (!response.Body || response.ContentLength !== Number(item.meta.size) || response.Metadata?.sha256 !== item.meta.sha256) throw createError({ statusCode: 502, message: 'Private archive integrity metadata did not match.' })
  return { meta: { mediaType: item.meta.mediaType as string, mimeType: item.meta.mimeType as string, fileName: item.meta.fileName as string | undefined, size: Number(item.meta.size), archiveSha256: item.meta.sha256 as string, source: 'private_archive' }, body: response.Body.transformToWebStream(), cap }
}
