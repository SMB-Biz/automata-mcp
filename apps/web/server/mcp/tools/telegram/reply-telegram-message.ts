import { z } from 'zod'
// Explicit, not auto-imported: spread at module top level (the TDZ rule).

const TELEGRAM_MAX_TEXT = 4096

/**
 * Reply send protected by a persistent request-id claim.
 *
 * A recipient named by `username` is resolved through the bridge **before** the
 * scope check, so a scoped token cannot reach by name a chat it could not reach
 * by id. That lookup fails closed: an unreachable bridge refuses the send rather
 * than skipping the check.
 */
export default defineKindTool({
  name: 'reply-telegram-message',
  kind: 'telegram',
  category: 'send',
  optIn: true,
  summary: 'Replies to a specific message.',
  sends: true,
  title: 'Reply to Telegram message',
  description: 'Reply to messageId in the approved chatId after explicit user approval. The target is verified to belong to this chat. Text is sent literally with the configured disclaimer. Reuse requestId for retries; an uncertain send must be reconciled in Telegram before any further attempt.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  inputSchema: {
    chatId: z.string().regex(/^-?\d{1,20}$/),
    messageId: z.number().int().positive().max(2147483647),
    requestId: z.string().uuid().describe('Unique id for this authorized send. Reuse it on retry; never change it after an uncertain outcome.'),
    text: z.string().min(1).max(TELEGRAM_MAX_TEXT).describe('Message text, sent exactly as written (Telegram\'s limit is 4096 characters)'),
  },
  handler: async ({ chatId, messageId, text, requestId }) => {
    const { scope, sendDisclaimer } = useMcpAuth()

    // Checked before anything is resolved or sent: refusing here names the cut
    // to make, where the bridge would only relay Telegram's MESSAGE_TOO_LONG.
    const body = withSendDisclaimer(text, sendDisclaimer)
    if (body.length > TELEGRAM_MAX_TEXT) {
      throw createError({
        statusCode: 400,
        message: `With the disclaimer this account appends to every message, the text is `
          + `${body.length} characters — over Telegram's ${TELEGRAM_MAX_TEXT}. Shorten it by at `
          + `least ${body.length - TELEGRAM_MAX_TEXT} characters. Nothing was sent.`,
      })
    }

    const bridge = useTelegramBridge()
    const target = await resolveTelegramSendTarget(bridge, scope, { chatId }, 'message')

    try {
      const result = await bridge.send(target, body, requestId, messageId)
      return sendDisclaimer ? { ...result, disclaimerAppended: sendDisclaimer } : result
    }
    catch (error) {
      relayBridgeError(error, 'send the message')
    }
  },
})
