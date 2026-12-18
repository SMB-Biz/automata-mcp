import { createHmac, timingSafeEqual } from 'node:crypto'

export function issueTelegramReadReceipt(key: string, tokenId: string, chatId: string, maxId: number, now = Date.now(), topicId?: number, observedAt?: string): string {
  const body = Buffer.from(JSON.stringify([tokenId, chatId, maxId, now + 15 * 60_000, topicId ?? null, observedAt ?? null])).toString('base64url')
  return `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`
}

export function verifyTelegramReadReceipt(key: string, tokenId: string, chatId: string, maxId: number, receipt: string, now = Date.now(), topicId?: number): boolean {
  try {
    const [body, signature, extra] = receipt.split('.')
    if (!body || !signature || extra) return false
    const expected = createHmac('sha256', key).update(body).digest()
    const supplied = Buffer.from(signature, 'base64url')
    if (supplied.length !== expected.length || !timingSafeEqual(expected, supplied)) return false
    const [token, chat, boundary, expiry, topic] = JSON.parse(Buffer.from(body, 'base64url').toString())
    return token === tokenId && chat === chatId && Number.isInteger(maxId) && maxId > 0
      && (topic ?? null) === (topicId ?? null) && maxId === boundary && typeof expiry === 'number' && expiry > now
  }
  catch { return false }
}
