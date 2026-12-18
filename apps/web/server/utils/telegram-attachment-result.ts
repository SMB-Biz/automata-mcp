import { createHash } from 'node:crypto'
import type { MediaFile } from './media'

/** Native MCP images/audio; exact original bytes for every other file type. */
export function telegramAttachmentBlocks(file: MediaFile, identity: string, downloadable = true, namespace = 'telegram') {
  const data = file.data.toString('base64')
  if (['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(file.mimeType)) {
    return [{ type: 'image' as const, data, mimeType: file.mimeType }]
  }
  const original = { type: 'resource' as const, resource: {
    uri: `${namespace}-attachment:///${encodeURIComponent(identity)}/${encodeURIComponent(file.fileName ?? 'attachment')}`,
    mimeType: file.mimeType, blob: data,
  } }
  if (file.mimeType.startsWith('audio/')) return [{ type: 'audio' as const, data, mimeType: file.mimeType }, ...(downloadable ? [original] : [])]
  return [original]
}

export function telegramAttachmentByteCost(file: MediaFile, downloadable = true) {
  return file.data.length * (downloadable && file.mimeType.startsWith('audio/') ? 2 : 1)
}

export function telegramAttachmentHash(file: MediaFile) {
  return createHash('sha256').update(file.data).digest('hex')
}
