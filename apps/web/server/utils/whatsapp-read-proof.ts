import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
export type ReadProofRow = { key: { id?: string | null } | null, message: unknown, messageTimestamp: number | null }
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => [k, canonical(v)]))
  return value
}
export function whatsappReadDigest(rows: ReadProofRow[]) {
  return createHash('sha256').update(JSON.stringify(rows.map(r => [r.key?.id, r.messageTimestamp, canonical(r.message)]))).digest('hex')
}
export function issueWhatsappReadProof(secret: string, token: string, instance: string, jid: string, rows: ReadProofRow[], now = Date.now()) {
  const body = Buffer.from(JSON.stringify([token, instance, jid, rows.map(r => r.key?.id), whatsappReadDigest(rows), now + 900000])).toString('base64url')
  return body + '.' + createHmac('sha256', secret).update(body).digest('base64url')
}
export function verifyWhatsappReadProof(secret: string, token: string, instance: string, jid: string, rows: ReadProofRow[], proof: string, now = Date.now()) {
  try {
    const [body, signature, extra] = proof.split('.')
    if (!body || !signature || extra || !rows.length) return false
    const expected = createHmac('sha256', secret).update(body).digest(), actual = Buffer.from(signature, 'base64url')
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return false
    const [t, i, j, ids, digest, expiry] = JSON.parse(Buffer.from(body, 'base64url').toString())
    return t === token && i === instance && j === jid && expiry > now
      && JSON.stringify(ids) === JSON.stringify(rows.map(r => r.key?.id)) && digest === whatsappReadDigest(rows)
  } catch { return false }
}
