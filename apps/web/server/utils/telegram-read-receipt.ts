import { createHmac, timingSafeEqual } from 'node:crypto'

type ReceiptOptions = { forumDialog?: boolean, markEligible?: boolean, requireMarkEligible?: boolean }
export function issueTelegramReadReceipt(key: string, tokenId: string, chatId: string, maxId: number, now = Date.now(), topicId?: number, observedAt?: string, options: ReceiptOptions = {}): string {
  const body = Buffer.from(JSON.stringify([tokenId, chatId, maxId, now + 15 * 60_000, topicId ?? null, observedAt ?? null, options.forumDialog ?? false, options.markEligible ?? true])).toString('base64url')
  return `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`
}

export function verifyTelegramReadReceipt(key: string, tokenId: string, chatId: string, maxId: number, receipt: string, now = Date.now(), topicId?: number, options: ReceiptOptions = {}): boolean {
  try {
    const [body, signature, extra] = receipt.split('.')
    if (!body || !signature || extra) return false
    const expected = createHmac('sha256', key).update(body).digest()
    const supplied = Buffer.from(signature, 'base64url')
    if (supplied.length !== expected.length || !timingSafeEqual(expected, supplied)) return false
    const [token, chat, boundary, expiry, topic, , forumDialog, markEligible] = JSON.parse(Buffer.from(body, 'base64url').toString())
    return token === tokenId && chat === chatId && Number.isInteger(maxId) && maxId > 0
      && (topic ?? null) === (topicId ?? null) && (forumDialog ?? false) === (options.forumDialog ?? false)
      && (!options.requireMarkEligible || markEligible === true)
      && maxId === boundary && typeof expiry === 'number' && expiry > now
  }
  catch { return false }
}

/** Queue prioritization only: separate authentication domain, never a read grant. */
export function issueTelegramReviewReceipt(key: string, tokenId: string, chatId: string, maxId: number, observedAt: string, now = Date.now()): string {
  const body = Buffer.from(JSON.stringify([tokenId, chatId, maxId, now + 60 * 60_000, null, observedAt, false, false])).toString('base64url')
  return `${body}.${createHmac('sha256', `review-priority:${key}`).update(body).digest('base64url')}`
}
export function verifyTelegramReviewReceipt(key: string, tokenId: string, chatId: string, maxId: number, receipt: string, now = Date.now()): boolean {
  if (!verifyTelegramReadReceipt(`review-priority:${key}`, tokenId, chatId, maxId, receipt, now)) return false
  const fields = JSON.parse(Buffer.from(receipt.split('.')[0]!, 'base64url').toString())
  return fields[4] === null && fields[6] === false && fields[7] === false
}
