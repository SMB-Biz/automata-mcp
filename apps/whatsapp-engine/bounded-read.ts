import { createHash } from 'node:crypto';
type Row = { key: { id: string; remoteJid: string; fromMe?: boolean; participant?: string }; messageTimestamp: number; message: unknown };
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => [k, canonical(v)]));
  return value;
}
export function digest(rows: Row[]) {
  return createHash('sha256').update(JSON.stringify(rows.map((r) => [r.key?.id, r.messageTimestamp, canonical(r.message)]))).digest('hex');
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
  const step = async <T>(stage: string, work: () => Promise<T>): Promise<T> => {
    try { return await work(); } catch (error: any) {
      const message = String(error?.message ?? '');
      const reasons: Array<[RegExp, string]> = [
        [/app state key not present/i, 'missing_app_state_key'], [/app-state collection is not synchronized/i, 'collection_not_synchronized'], [/decryption failed/i, 'decryption_failed'],
        [/connection closed/i, 'connection_closed'], [/incomplete key/i, 'incomplete_message_key'],
        [/expected not from me message to have participant/i, 'missing_group_participant'], [/missing timestamp/i, 'missing_timestamp'],
        [/myAppStateKey.*not present/i, 'missing_patch_key'], [/mac|hash|hmac/i, 'patch_integrity_failed'], [/timed? out|timeout/i, 'timeout'],
        [/app-state collection request failed/i, 'request_failed'],
      ];
      console.warn(JSON.stringify({ event: 'helpful_bounded_read_failed', stage, reason: reasons.find(([pattern]) => pattern.test(message))?.[1] ?? 'other',
        errorClass: error?.name, code: error?.code, databaseCode: error?.meta?.code, libraryStatus: error?.output?.statusCode,
        stackFrame: String(error?.stack ?? '').split('\n')[1]?.slice(0, 160) }));
      throw new Error(`bounded_read_${stage}_failed`);
    }
  };
  const rows = await step('prefix_lookup', () => deps.prefix(jid, keys.length));
  if (rows.length !== keys.length || rows.some((r, i) => r.key.id !== keys[i].id || r.key.fromMe)
    || digest(rows) !== expectedDigest || rows.some((r) => !Number.isInteger(r.messageTimestamp) || r.messageTimestamp <= 0)
    || (jid.endsWith('@g.us') && rows.some((r) => !r.key.participant))) {
      console.warn(JSON.stringify({ event: 'helpful_bounded_read_failed', stage: 'prefix_validation', requested: keys.length, found: rows.length,
        sameIds: rows.length === keys.length && rows.every((r, i) => r.key?.id === keys[i]?.id), sameDigest: digest(rows) === expectedDigest,
        timestampTypes: [...new Set(rows.map(r => typeof r.messageTimestamp))] }));
      throw new Error('bounded_read_prefix_changed');
    }
  const last = rows[rows.length - 1];
  await step('app_state', () => deps.modify({ key: { ...last.key, fromMe: false }, messageTimestamp: last.messageTimestamp }, jid));
  await step('receipts', () => deps.read(rows.map((r) => ({ ...r.key, fromMe: false }))));
  await step('acknowledgement', () => deps.acknowledge(jid, rows.map((r) => r.key.id)));
  return { read: 'success', boundedRead: true, ids: rows.map((r) => r.key.id) };
}
