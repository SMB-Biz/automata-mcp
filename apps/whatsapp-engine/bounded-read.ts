import { createHash } from 'node:crypto';
type Row = { key: { id: string; remoteJid: string; fromMe?: boolean; participant?: string }; messageTimestamp: number; message: unknown };
export function digest(rows: Row[]) {
  return createHash('sha256').update(JSON.stringify(rows.map((r) => [r.key?.id, r.messageTimestamp, r.message]))).digest('hex');
}
/** The dependencies execute real WhatsApp receipts/app-state before mirroring acknowledged ids.
 * No account-wide read, arbitrary last-message lookup, or database-only success. */
export async function boundedRead(keys: Row['key'][], expectedDigest: string, deps: {
  prefix: (jid: string, limit: number) => Promise<Row[]>;
  read: (keys: Row['key'][]) => Promise<unknown>;
  modify: (last: { key: Row['key']; messageTimestamp: number }, jid: string) => Promise<unknown>;
  acknowledge: (jid: string, ids: string[]) => Promise<unknown>;
}) {
  if (!Array.isArray(keys) || keys.length < 1 || keys.length > 50) throw new Error('Expected 1-50 reviewed keys');
  const jid = keys[0]?.remoteJid;
  if (!jid || !/^\d+(?:-\d+)?@(g\.us|s\.whatsapp\.net|lid)$/.test(jid)
    || keys.some((k) => k.remoteJid !== jid || k.fromMe !== false || !k.id)
    || new Set(keys.map((k) => k.id)).size !== keys.length) throw new Error('Invalid reviewed keys');
  const rows = await deps.prefix(jid, keys.length);
  if (rows.length !== keys.length || rows.some((r, i) => r.key.id !== keys[i].id || r.key.fromMe)
    || digest(rows) !== expectedDigest || rows.some((r) => !Number.isInteger(r.messageTimestamp) || r.messageTimestamp <= 0)
    || (jid.endsWith('@g.us') && rows.some((r) => !r.key.participant))) throw new Error('Unread prefix changed; review again');
  await deps.read(rows.map((r) => r.key));
  const last = rows[rows.length - 1];
  await deps.modify({ key: last.key, messageTimestamp: last.messageTimestamp }, jid);
  await deps.acknowledge(jid, rows.map((r) => r.key.id));
  return { read: 'success', boundedRead: true, ids: rows.map((r) => r.key.id) };
}
