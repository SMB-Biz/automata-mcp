import { z } from 'zod'
import type { AppInstance } from './app-db'
import type { BridgeSent, TelegramBridge } from './telegram'
import { MAX_SEND_PHOTO_BYTES } from './file-sniff'
// Explicit, not auto-imported: read at module top level, so this file must
// evaluate after send-file.ts (the TDZ crash a cross-file top-level read can
// cause in the built server).
import { MAX_SEND_FILE_BYTES, type SendFile, type SendFileSource, sendFileSourceSchema } from './send-file'

/**
 * Sending files: one per WhatsApp/Telegram message, the way both apps show
 * them. Shared by `send-whatsapp-media`, `send-telegram-media` and the two
 * deprecated image tools, so a photo goes out the same way from any of them.
 *
 * **Every file loaded and checked before the first one goes out.** A call with
 * five files whose fourth URL is dead must not leave three in the chat and an
 * error: the caller would retry the whole call and send them twice. Uploads
 * (`uploadId`) are claimed last, since a claim spends the upload — a refused
 * URL in the same call then costs no second upload.
 *
 * **Memory bounded across the call**, not only per file: `MAX_SEND_MEDIA_TOTAL_BYTES`
 * over every item, counted as each is loaded.
 *
 * **Paced** (`MEDIA_SEND_GAP_MS` between files). Bursts of media from a linked
 * device are what WhatsApp's spam heuristics watch, and Telegram answers a
 * burst with FLOOD_WAIT. Once a file has gone out, a later failure stops the
 * call and is *reported*, not thrown: a thrown error would read as "nothing
 * sent", and the caller would resend what already arrived.
 */

/** Files per call. Several messages in a row; more is a different conversation. */
export const MAX_SEND_MEDIA_ITEMS = 5

/** Bytes held for one call, all items together. */
export const MAX_SEND_MEDIA_TOTAL_BYTES = 32 * 1024 * 1024

/** Pause between two files of one call. */
const MEDIA_SEND_GAP_MS = 1500

/** Telegram's caption limit for an ordinary account. */
export const TELEGRAM_MAX_CAPTION = 1024

export const sendMediaItemSchema = z.object(sendFileSourceSchema)

export const sendMediaItemsSchema = z.array(sendMediaItemSchema).min(1).max(MAX_SEND_MEDIA_ITEMS).describe(
  `The files, sent in this order as separate messages (at most ${MAX_SEND_MEDIA_ITEMS}). Each takes exactly one of `
  + '`fileUrl`, `fileBase64` or `uploadId`, and optionally `fileName`. Accepted: JPEG and PNG (sent as photos, '
  + `at most ${MAX_SEND_PHOTO_BYTES / 1024 / 1024} MB), PDF, Word/Excel/PowerPoint (.docx/.xlsx/.pptx) and plain `
  + `text/CSV/Markdown (sent as documents, at most ${MAX_SEND_FILE_BYTES / 1024 / 1024} MB).`,
)

/**
 * Load every item, uploads last, within the call's byte budget. Any refusal
 * throws before anything is sent; the label names the item ("item 2").
 */
export async function loadSendItems(items: readonly SendFileSource[]): Promise<SendFile[]> {
  const order = items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => Number(Boolean(a.item.uploadId)) - Number(Boolean(b.item.uploadId)))
  const files: SendFile[] = Array.from({ length: items.length })
  let total = 0
  for (const { item, index } of order) {
    const label = items.length > 1 ? `item ${index + 1}` : undefined
    const file = await loadSendFile(item, { label })
    total += file.bytes.length
    if (total > MAX_SEND_MEDIA_TOTAL_BYTES) {
      throw createError({
        statusCode: 422,
        message: `Together the files are over ${MAX_SEND_MEDIA_TOTAL_BYTES / 1024 / 1024} MB, the limit for one call. `
          + 'Send them in two calls. Nothing was sent.',
      })
    }
    files[index] = file
  }
  return files
}

export type MediaSendOutcome<R> = {
  sent: R[]
  /** Set when a file after the first could not be sent; the ones before it were. */
  stopped?: { item: number, notSent: number, error: string }
}

/**
 * Send the files in order, paced. The first failure throws (nothing went
 * out); a later one stops the run and is returned in `stopped`.
 */
export async function sendFilesInOrder<R>(
  files: readonly SendFile[],
  sendOne: (file: SendFile, index: number) => Promise<R>,
): Promise<MediaSendOutcome<R>> {
  const sent: R[] = []
  for (const [index, file] of files.entries()) {
    if (index > 0) await new Promise(resolve => setTimeout(resolve, MEDIA_SEND_GAP_MS))
    try {
      sent.push(await sendOne(file, index))
    }
    catch (error) {
      if (index === 0) throw error
      const message = (error as { data?: { message?: string }, message?: string }).data?.message
        ?? (error as { message?: string }).message
        ?? 'unknown error'
      return {
        sent,
        stopped: {
          item: index + 1,
          notSent: files.length - index,
          error: `${message}`.replace(/\s*Nothing was sent\.\s*$/, ''),
        },
      }
    }
  }
  return { sent }
}

/** The note a partial run carries, in words the caller can act on. */
export function stoppedNote(outcome: MediaSendOutcome<unknown>): string | undefined {
  const stop = outcome.stopped
  if (!stop) return undefined
  return `Only the first ${outcome.sent.length} file(s) were sent. Item ${stop.item} failed (${stop.error}), so it and `
    + `the ${stop.notSent - 1} after it were not sent. Do not resend the ones that went out.`
}

/**
 * One file through Evolution's `sendMedia`: a photo as `image`, anything else
 * as `document` under its cleaned name. Bytes as base64, never a URL Evolution
 * would download from inside our network (send-file.ts). Answers Evolution's
 * body; the caller watches the ack.
 */
export async function sendWhatsappFile(
  instance: AppInstance,
  number: string,
  file: SendFile,
  caption: string | undefined,
  mentioned: readonly string[] = [],
): Promise<Record<string, unknown>> {
  const evolution = useEvolutionClient()
  try {
    const result = await evolution<Record<string, unknown>>(`/message/sendMedia/${encodeURIComponent(instance.name)}`, {
      method: 'POST',
      body: {
        number,
        mediatype: file.kind === 'photo' ? 'image' : 'document',
        mimetype: file.mimeType,
        media: file.bytes.toString('base64'),
        fileName: file.fileName,
        ...(caption && { caption }),
        ...(mentioned.length && { mentioned }),
      },
      // Upload to WhatsApp included; the default 30 s is sized for text.
      timeout: 120_000,
    })
    // Same receipt read-back as text sends (#239): a 200 means queued.
    watchSendAck(instance, result)
    return result
  }
  catch (error) {
    relayEvolutionSendError(error, number, instance.id)
  }
}

/** The caption with the disclaimer, refused when that passes Telegram's limit. */
export function telegramCaption(caption: string | undefined, disclaimer: string | undefined): string {
  const text = captionWithDisclaimer(caption, disclaimer) ?? ''
  if ([...text].length > TELEGRAM_MAX_CAPTION) {
    const length = [...text].length
    throw createError({
      statusCode: 400,
      message: `With the disclaimer this account appends to every message, the caption is ${length} characters — `
        + `over Telegram's ${TELEGRAM_MAX_CAPTION}. Shorten it by at least ${length - TELEGRAM_MAX_CAPTION} `
        + 'characters. Nothing was sent.',
    })
  }
  return text
}

/**
 * One file through the bridge: a photo by `send-photo`, anything else by
 * `send-document`. An older bridge lacks the route (router 404 without a
 * `code`): 503 naming the update, never "Not found".
 */
export async function sendTelegramFile(
  bridge: TelegramBridge,
  chatId: string,
  file: SendFile,
  caption: string,
): Promise<BridgeSent> {
  try {
    return file.kind === 'photo'
      ? await bridge.sendPhoto(chatId, file, caption)
      : await bridge.sendDocument(chatId, file, caption)
  }
  catch (error) {
    if (isBridgeRouteMissing(error)) {
      const what = file.kind === 'photo' ? 'images' : 'documents'
      console.error(`[telegram] the Telegram bridge has no route to send ${what}; it needs updating`)
      throw createError({
        statusCode: 503,
        message: `This connection's Telegram bridge is too old to send ${what}; it needs updating. Nothing was sent.`,
      })
    }
    relayBridgeError(error, 'send the file')
  }
}
