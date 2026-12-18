/** Count cryptographic outcomes only; never expose keys, patches or plaintext. */
import { createHmac, hkdfSync, createDecipheriv, timingSafeEqual } from 'node:crypto';
export function appStateKeyBytes(value) {
  let bytes;
  if (value instanceof Uint8Array) bytes = Buffer.from(value);
  else if (Array.isArray(value) && value.length === 32 && value.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) bytes = Buffer.from(value);
  else if (value?.type === 'Buffer' && Array.isArray(value.data)) return appStateKeyBytes(value.data);
  else if (typeof value === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(value)) {
    bytes = Buffer.from(value, 'base64');
    if (bytes.toString('base64') !== value) return undefined;
  }
  return bytes?.length === 32 ? bytes : undefined;
}
export function snapshotNativeAudit(snapshot, keys) {
  const records = snapshot?.records ?? [];
  const result = { total: records.length, inspected: 0, missingKey: 0, badShape: 0, macValid: 0, macInvalid: 0, nativeDecrypted: 0, nativeRejected: 0, keyFormats: {} };
  for (const record of records.slice(0, 256)) {
    result.inspected++;
    const id = record?.keyId?.id, blob = record?.value?.blob;
    const raw = id?.length ? keys.get(Buffer.from(id).toString('base64')) : undefined;
    const format = raw === undefined ? 'absent' : (Buffer.isBuffer(raw) ? 'buffer' : Array.isArray(raw) ? 'array' : typeof raw) + ':' + (Number.isInteger(raw?.length) ? Math.min(raw.length, 1000) : 'no-length');
    result.keyFormats[format] = (result.keyFormats[format] ?? 0) + 1;
    const key = appStateKeyBytes(raw);
    if (!(key instanceof Uint8Array) || key.length !== 32) { result.missingKey++; continue; }
    if (!(blob instanceof Uint8Array) || blob.length < 64 || (blob.length - 48) % 16) { result.badShape++; continue; }
    const value = Buffer.from(blob), encrypted = value.subarray(0, -32), mac = value.subarray(-32);
    const expanded = Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), Buffer.from('WhatsApp Mutation Keys'), 160));
    const length = Buffer.alloc(8); length.writeBigUInt64BE(BigInt(id.length + 1));
    const expected = createHmac('sha512', expanded.subarray(64,96)).update(Buffer.from([1])).update(id).update(encrypted).update(length).digest().subarray(0,32);
    if (!timingSafeEqual(expected, mac)) { expanded.fill(0); result.macInvalid++; continue; }
    result.macValid++;
    let first, last;
    try {
      const cipher = createDecipheriv('aes-256-cbc', expanded.subarray(32,64), encrypted.subarray(0,16));
      first = cipher.update(encrypted.subarray(16)); last = cipher.final();
      // No interpretation, retention or logging of decrypted action bytes.
      result.nativeDecrypted++;
    } catch { result.nativeRejected++; }
    finally { first?.fill(0); last?.fill(0); expanded.fill(0); }
  }
  return result;
}
