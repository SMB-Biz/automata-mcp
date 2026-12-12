/**
 * The `after` cursor of `read-messages` and `read-telegram-messages` (#273):
 * an opaque token naming the newest message a read covered, so a poll asks
 * for what is strictly newer and never gets the last message back again.
 *
 * Inside: `{ v: 1, k, c, t, i }` as base64url JSON — kind, chat, the message's
 * time in unix seconds, and its id (WhatsApp key id; Telegram message id as a
 * string). Ordering is `(t, i)`, the same tiebreak the reads use, so messages
 * sharing a second are neither repeated nor skipped. Not a secret and not
 * signed: it only narrows a read the token may already make, and the chat it
 * names is checked against the request (a cursor from another chat is refused,
 * never applied to this one).
 *
 * No imports, so `pnpm test:cursor` loads it directly.
 */

export type CursorKind = 'whatsapp' | 'telegram'

export interface ReadCursor {
  kind: CursorKind
  chat: string
  /** Unix seconds. */
  ts: number
  id: string
}

const MAX_CURSOR_CHARS = 600

/** The cursor at the very start of a chat: everything is newer. */
export function startCursor(kind: CursorKind, chat: string): ReadCursor {
  return { kind, chat, ts: 0, id: '' }
}

export function encodeCursor(cursor: ReadCursor): string {
  const json = JSON.stringify({ v: 1, k: cursor.kind, c: cursor.chat, t: cursor.ts, i: cursor.id })
  return Buffer.from(json, 'utf8').toString('base64url')
}

/**
 * The cursor a caller passed back, or a refusal worded for the caller. `chat`
 * is the request's own chat: a cursor naming another is refused.
 */
export function decodeCursor(raw: string, kind: CursorKind, chat: string): ReadCursor | { refused: string } {
  const bad = { refused: '`after` is not a cursor from this tool. Pass the `cursor` of an earlier response unchanged.' }
  if (raw.length > MAX_CURSOR_CHARS || !/^[\w-]+$/.test(raw)) return bad
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  }
  catch {
    return bad
  }
  if (!parsed || typeof parsed !== 'object') return bad
  const { v, k, c, t, i } = parsed as Record<string, unknown>
  if (v !== 1 || k !== kind || typeof c !== 'string' || typeof i !== 'string' || i.length > 200) return bad
  if (typeof t !== 'number' || !Number.isSafeInteger(t) || t < 0) return bad
  if (c !== chat) {
    return { refused: '`after` is a cursor from a different chat. Use the `cursor` a read of this chat returned.' }
  }
  return { kind, chat, ts: t, id: i }
}
