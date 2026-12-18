import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export const TELEGRAM_ANALYSIS_MAX_BYTES = 256 * 1024 * 1024
export interface TelegramAnalysisSource { path: string, mimeType: string, fileName?: string, size: number, sha256: string }

/** Caller holds the existing media slot. Large originals are streamed to a
 * private temporary file, never accumulated in the JS heap or permanent DB.
 * Scope/version, integrity, byte cap, deadline and cleanup apply on every path. */
export async function withTelegramAnalysisSource<T>(auth: Parameters<typeof findTelegramMedia>[0], chatId: string, messageId: number,
  work: (source: TelegramAnalysisSource, meta: MediaMeta) => Promise<T>): Promise<T> {
  await findTelegramMedia(auth, chatId, messageId)
  const dir = await mkdtemp(join(tmpdir(), 'telegram-analysis-'))
  const path = join(dir, 'source')
  const requestSignal = requestAbortSignal()
  const signal = AbortSignal.any([AbortSignal.timeout(130_000), ...(requestSignal ? [requestSignal] : [])])
  let body: ReadableStream<Uint8Array> | undefined
  try {
    const opened = await openTelegramMedia(auth, chatId, messageId, TELEGRAM_ANALYSIS_MAX_BYTES, signal, 'analysis')
    body = opened.body
    const { meta } = opened
    if (meta.size !== undefined && meta.size > TELEGRAM_ANALYSIS_MAX_BYTES) throw createError({ statusCode: 413, message: 'Original exceeds the temporary analysis cap.', data: { size: meta.size } })
    let size = 0
    const hash = createHash('sha256')
    await pipeline(Readable.fromWeb(body as import('node:stream/web').ReadableStream<Uint8Array>), new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length
        if (size > TELEGRAM_ANALYSIS_MAX_BYTES || (meta.size !== undefined && size > meta.size)) return done(createError({ statusCode: 413, message: 'Analysis stream exceeds its declared or maximum size.' }))
        hash.update(chunk); done(null, chunk)
      },
    }), createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal })
    if (meta.size !== undefined && size !== meta.size) throw createError({ statusCode: 502, message: 'Original ended before its declared size.' })
    const sha256 = hash.digest('hex')
    if ('archiveSha256' in meta && sha256 !== meta.archiveSha256) throw createError({ statusCode: 502, message: 'Archived original failed integrity verification.' })
    return await work({ path, mimeType: meta.mimeType, fileName: meta.fileName, size, sha256 }, { ...meta, size })
  }
  finally { await body?.cancel().catch(() => {}); await rm(dir, { recursive: true, force: true }) }
}

/** Called only after checking the remaining inline budget. */
export async function telegramAnalysisOriginal(source: TelegramAnalysisSource): Promise<MediaFile> {
  return { data: await readFile(source.path), mimeType: source.mimeType, fileName: source.fileName }
}
