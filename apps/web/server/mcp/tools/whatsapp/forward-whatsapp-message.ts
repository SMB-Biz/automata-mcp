import { z } from 'zod'
import { CHAT_JID_MESSAGE, CHAT_JID_PATTERN, MAX_CHAT_JID_LENGTH } from '~~/server/utils/chat-jid'

/**
 * Forward one stored WhatsApp message to another chat, its media included.
 *
 * The relay problem this exists for: a model that can read a chat but only
 * send text can forward the *words* of an image and never the image. Wiring
 * the bytes through the model is not the answer either — an MCP response
 * carrying base64 photo bytes fights the 2 MiB request cap of the route (see
 * `MCP_BODY_LIMIT` in body-limit.ts) at both ends and lands in the context
 * window besides. So this tool fetches and re-sends server-side, and the
 * model only ever passes ids.
 *
 * **Why re-send rather than a native forward.** Evolution (and Baileys under
 * it) has no server-side "forward" that preserves provenance: WhatsApp for
 * Business APIs never expose one. Re-sending via `/message/sendMedia` is the
 * supported path everywhere; it arrives as a new message from this account,
 * which is exactly what a relay wants — the human operator does the same
 * thing by hand today.
 *
 * **The media path is the connector's own download path, not a second media
 * implementation.** `findWhatsappMedia` and `downloadWhatsappMedia`
 * (whatsapp-media.ts) are the same functions `download-whatsapp-media` and
 * the signed-URL route use. The source chat is scope-checked like a read
 * (`expandChat`), the message is resolved inside the token's chats only,
 * and the node is refused when it is view-once or points anywhere but
 * WhatsApp's own media servers; the bytes come back through Evolution's
 * `getBase64FromMediaMessage`, which decrypts from WhatsApp's CDN — expired
 * media included, re-uploaded by the phone while it is online — and are
 * checked against the row's `fileSha256` before they are sent. A forward is
 * the connector moving a file it has already vetted, in the one shape every
 * download already trusts.
 *
 * **Why not `optIn`, unlike the download.** `download-whatsapp-media` is
 * opt-in because its bytes reach the caller. Here they never do: the bytes
 * travel server-side from a chat the token may read to a chat the token may
 * send to, and every token that can do both halves could relay the same
 * message by hand with the tools it already has.
 *
 * **The disclaimer is appended, like every send.** By decision (omnibus,
 * Dec 2026): a forward is this account speaking in the target chat, so the
 * owner's disclaimer goes under the relayed text, or under the caption of
 * relayed media (alone when it had none). `sends: true` so the token form
 * offers the disclaimer field for it.
 *
 * **Target: the send guard chain of `send-text-message`** (`assertSendRecipient`:
 * LID guard, then scope, which resolves through Evolution and fails closed),
 * checked before the source is read, so a refused target costs no download.
 */
export default defineKindTool({
  name: 'forward-whatsapp-message',
  kind: 'whatsapp',
  category: 'send',
  sends: true,
  title: 'Forward WhatsApp message',
  description:
    'Forward one stored message — text, image, video, voice note, audio, document or '
    + 'sticker — from its chat to another chat, media and caption included. Pass the '
    + '`messageId` exactly as read-messages or search-messages returned it for the '
    + 'message, and full JIDs for both `sourceJid` and `targetJid`, exactly as those '
    + 'tools return them. Both chats must be in this token\'s allowed list: the source '
    + 'is checked like a read, the target like a send. The message is re-sent from the '
    + 'connected account — WhatsApp has no server-side forward, so it arrives as a new '
    + 'message from that account, content unchanged: a caption is forwarded verbatim and '
    + 'the token\'s send disclaimer is not appended to it. The account must be in the '
    + '`open` state — check with get-connection-status first. A @-mention inside the '
    + 'forwarded text travels as plain text, not as a live mention, and a sticker '
    + 'arrives as an image. View-once media is not forwardable; old media may have '
    + 'expired on WhatsApp\'s servers and can be re-fetched only while the phone is '
    + 'online. Cannot be undone once delivered.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  // A media forward downloads a file and uploads it again: nominate it for
  // the per-connection budget for costly tools (mcp-rate-limit.ts), like the
  // media sends.
  expensive: true,
  inputSchema: {
    sourceJid: z.string().max(MAX_CHAT_JID_LENGTH).regex(CHAT_JID_PATTERN, CHAT_JID_MESSAGE).describe(
      'The chat the message lives in, exactly as list-chats or read-messages return it (e.g. 79972425314508@lid or 5511999999999@s.whatsapp.net)',
    ),
    messageId: z.string().min(1).max(200).regex(/^[A-Za-z0-9_-]+$/, 'a WhatsApp message id').describe(
      'The message\'s id, exactly as read-messages or search-messages returned it',
    ),
    targetJid: z.string().min(1).describe(
      'The chat to send it to: a chat\'s full jid exactly as list-chats or read-messages return it '
      + '(e.g. 120363414123201385@g.us), or, for someone with no existing chat, a phone number in '
      + 'international format — country code included, digits only, no "+", spaces or dashes. '
      + 'A @lid is a privacy alias: never send to its digits alone',
    ),
  },
  handler: async ({ sourceJid, messageId, targetJid }) => {
    const auth = useMcpAuth()
    if (auth.kind !== 'whatsapp') throw createError({ statusCode: 401, statusMessage: 'Unauthorized' })
    const { instance, scope, sendDisclaimer } = auth

    // ---- Target: the send guard chain of send-text-message (send-common.ts). ----
    await assertSendRecipient(instance, scope, targetJid)

    // ---- Source: the read scope of read-messages, unchanged. ----
    // Throws 403 when the source chat is not in this token's allowed list;
    // findMessageInChats resolves the id inside those chats only — a token
    // cannot forward what it cannot read.
    const links = await lidLinks(instance)
    const chat = expandChat(scope, links, sourceJid)
    const row = await findMessageInChats(instance, chat.jids, messageId)
    if (!row) {
      throw createError({
        statusCode: 404,
        message: `No message with id "${messageId}" in this chat. Pass a message id exactly as read-messages returned it, with the same jid.`,
      })
    }

    // ---- Text messages: the same endpoint send-text-message uses. ----
    const text = textOf(contentOf(row.message))
    if (text !== undefined) {
      const evolution = useEvolutionClient()
      let result: Record<string, unknown>
      try {
        result = await evolution<Record<string, unknown>>(`/message/sendText/${encodeURIComponent(instance.name)}`, {
          method: 'POST',
          body: { number: targetJid, text: withSendDisclaimer(text, sendDisclaimer) },
        })
      }
      catch (error) {
        // Evolution's reason lives in the response body, which the raw
        // FetchError drops — see relayEvolutionSendError.
        relayEvolutionSendError(error, targetJid, instance.id)
      }
      // A 200 means queued, not delivered: the ack, read back later, decides (#239).
      watchSendAck(instance, result)
      return { ...sendResult(result, { disclaimerAppended: sendDisclaimer }), forwarded: 'text', messageId, from: sourceJid }
    }

    // ---- Media messages: the connector's own download path, re-sent. ----
    // findWhatsappMedia re-runs the scope check and the lookup and adds the
    // guarantees this tool must not copy-paste: the view-once refusal, the
    // WhatsApp-media-servers guard, and the meta parsed from the stored
    // node. Its precise refusals (422) are the message the caller sees; a
    // row with neither text nor media is refused here, not by guesswork.
    const target = await findWhatsappMedia(auth, sourceJid, messageId)
    const file = await downloadWhatsappMedia(auth, target, MAX_SEND_FILE_BYTES)

    // The caption rides the media node, sender-written; relayed with the
    // owner's disclaimer under it.
    const original = typeof target.media.node.caption === 'string' ? target.media.node.caption : undefined
    const caption = captionWithDisclaimer(original, sendDisclaimer)
    const mediatype = mediatypeOf(target.meta.mediaType)
    const evolution = useEvolutionClient()
    let result: Record<string, unknown>
    try {
      result = await evolution<Record<string, unknown>>(`/message/sendMedia/${encodeURIComponent(instance.name)}`, {
        method: 'POST',
        body: {
          number: targetJid,
          mediatype,
          mimetype: file.mimeType,
          media: file.data.toString('base64'),
          ...(file.fileName && { fileName: file.fileName }),
          ...(caption && { caption }),
        },
        // Upload to WhatsApp included; the default 30 s is sized for text.
        timeout: 120_000,
      })
    }
    catch (error) {
      relayEvolutionSendError(error, targetJid, instance.id)
    }
    watchSendAck(instance, result)
    return {
      ...sendResult(result, { disclaimerAppended: sendDisclaimer }),
      forwarded: mediatype,
      messageId,
      from: sourceJid,
      bytesForwarded: file.data.length,
      mimetype: file.mimeType,
    }
  },
})

/* ------------------------------------------------------------------------- *
 * Payload classification (the text half; the media half is whatsapp-media.ts's)
 * ------------------------------------------------------------------------- */

/**
 * Transparent FutureProofMessage wrappers, the same family chats.ts unwraps
 * (`WRAPPER_KEYS` there): album media and caption edits reach the row nested.
 * Bounded, as there, since the payload is JSON-derived and only absurd
 * nesting needs capping. `ephemeralMessage` and the `viewOnceMessage*`
 * family are deliberately absent, for the reason chats.ts gives.
 */
const WRAPPER_KEYS = ['associatedChildMessage', 'documentWithCaptionMessage', 'editedMessage'] as const
const MAX_UNWRAP_DEPTH = 4

function contentOf(payload: unknown): Record<string, any> {
  let current: any = payload
  for (let depth = 0; depth < MAX_UNWRAP_DEPTH && current && typeof current === 'object'; depth++) {
    if (typeof current !== 'object') return current
    const wrapper = WRAPPER_KEYS.find(key => current[key] !== undefined)
    if (!wrapper) return current as Record<string, any>
    const inner = current[wrapper]
    // `associatedChildMessage`/`documentWithCaptionMessage` wrap
    // `{ message: … }`; `editedMessage` *is* the content.
    current = inner && typeof inner === 'object' && 'message' in inner ? inner.message : inner
  }
  return (current ?? {}) as Record<string, any>
}

/** The body of a forwardable text message, or undefined when this is not one. */
function textOf(content: Record<string, any>): string | undefined {
  if (typeof content.conversation === 'string' && content.conversation !== '') return content.conversation
  const extended = content.extendedTextMessage
  if (extended && typeof extended.text === 'string' && extended.text !== '') return extended.text
  return undefined
}

/* ------------------------------------------------------------------------- *
 * Media kinds
 * ------------------------------------------------------------------------- */

/**
 * Evolution's `sendMedia` route has no sticker or voice-note type, and the
 * `mediatype` values are the enum in its mediaMessageSchema: stickers send
 * as images (their payload is WebP media with image-derived keys), a voice
 * note as audio, a video note as video.
 */
function mediatypeOf(mediaType: string): 'image' | 'video' | 'audio' | 'document' {
  switch (mediaType) {
    case 'video':
    case 'video-note':
      return 'video'
    case 'audio':
    case 'voice':
      return 'audio'
    case 'document':
      return 'document'
    default:
      return 'image'
  }
}
