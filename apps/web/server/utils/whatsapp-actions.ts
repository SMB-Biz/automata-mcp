import type { MessageKey } from './evolution-db'

/**
 * One Evolution send from a WhatsApp write tool, with the checks every send
 * runs, in `send-text-message`'s order: the LID guard first, then scope, then
 * the send. Evolution's refusal is relayed with its reason, and a 200 is only
 * "queued", so the receipt is read back later (#239).
 */
export async function sendWhatsApp(route: string, number: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { instance, scope } = useMcpAuth()
  await assertNotBareLid(instance, number)
  await assertNumberAllowed(instance, scope, number)
  let result: Record<string, unknown>
  try {
    result = await useEvolutionClient()<Record<string, unknown>>(`${route}/${encodeURIComponent(instance.name)}`, {
      method: 'POST',
      body,
      // Media uploads included; the default 30 s is sized for text.
      timeout: 90_000,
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
