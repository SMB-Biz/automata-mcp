import type { MessageKey } from './evolution-db'

/**
 * One Evolution send from a WhatsApp write tool, with the checks every send
 * runs (`assertSendRecipient`: LID guard, then scope), then the send
 * (`postEvolutionSend`).
 */
export async function sendWhatsApp(route: string, number: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { instance, scope } = useMcpAuth()
  await assertSendRecipient(instance, scope, number)
  return postEvolutionSend(route, number, body)
}

/**
 * The send itself, for a caller that already ran `assertSendRecipient`
 * (a file send checks the recipient before any download). Answers with
 * Evolution's raw body; tools hand callers `sendResult(...)` instead.
 * Evolution's refusal is relayed with its reason (the raw FetchError drops
 * it), and a 200 is only "queued", so the receipt is read back later (#239).
 */
export async function postEvolutionSend(
  route: string,
  number: string,
  body: Record<string, unknown>,
  // Media uploads included; the default 30 s is sized for text.
  timeout = 90_000,
): Promise<Record<string, unknown>> {
  const { instance } = useMcpAuth()
  let result: Record<string, unknown>
  try {
    result = await useEvolutionClient()<Record<string, unknown>>(`${route}/${encodeURIComponent(instance.name)}`, {
      method: 'POST',
      body,
      timeout,
    })
  }
  catch (error) {
    relayEvolutionSendError(error, number, instance.id)
  }
  watchSendAck(instance, result)
  return result
}

/**
 * The stored key of a message the token may act on: found only inside the
 * requested chat (and the same person's other id, when the token reaches it),
 * as `download-whatsapp-media` does, so an id from another chat matches nothing.
 */
export async function storedMessageKey(jid: string, messageId: string): Promise<MessageKey & { id: string, remoteJid: string }> {
  const { instance, scope } = useMcpAuth()
  const chat = expandChat(scope, await lidLinks(instance), jid)
  const row = await findMessageInChats(instance, chat.jids, messageId)
  if (!row?.key?.id || !row.key.remoteJid) {
    throw createError({
      statusCode: 404,
      message: `No message with id ${messageId} in this chat. Pass a message id exactly as read-messages returned it, with the same jid. Nothing was sent.`,
    })
  }
  return { ...row.key, id: row.key.id, remoteJid: row.key.remoteJid }
}

/** How many missing ids a refusal names before it says "and N more". */
const MISSING_IDS_NAMED = 10

/**
 * `storedMessageKey` for a list, in one database read (`findMessageKeysInChats`).
 * Duplicate ids count once. All or nothing: if any id is not in the requested
 * chat, the call is refused naming the ids, so the caller can retry without
 * them and nothing is acted on until every id resolved.
 */
export async function storedMessageKeys(jid: string, messageIds: readonly string[], tag: string): Promise<Array<MessageKey & { id: string, remoteJid: string }>> {
  const { instance, scope } = useMcpAuth()
  const chat = expandChat(scope, await lidLinks(instance), jid)
  const ids = [...new Set(messageIds)]
  const found = await findMessageKeysInChats(instance, chat.jids, ids, tag)

  const missing = ids.filter(id => !found.get(id)?.remoteJid)
  if (missing.length) {
    const named = missing.slice(0, MISSING_IDS_NAMED).join(', ')
    const more = missing.length > MISSING_IDS_NAMED ? ` and ${missing.length - MISSING_IDS_NAMED} more` : ''
    throw createError({
      statusCode: 404,
      message: `No message with id ${named}${more} in this chat. Pass message ids exactly as read-messages returned them, with the same jid. Nothing was changed.`,
    })
  }
  return ids.map((id) => {
    const key = found.get(id)!
    return { ...key, id, remoteJid: key.remoteJid! }
  })
}
