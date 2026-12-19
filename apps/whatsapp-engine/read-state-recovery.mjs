/** Repair only regular_low session bookkeeping from our own paired device.
 * No chat mutation is replayed, no message is sent to another person, and no
 * bad MAC/decryption is ignored. Phone response is authenticated by the existing
 * Signal protocol path, correlated to one request and checked before any write.
 */
import { createHmac, hkdfSync, timingSafeEqual, randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_RECORDS = 50000;
const sessions = new WeakMap();
const fail = () => { throw Error('read_state_recovery_invalid'); };
function fields(input) {
  const bytes = Buffer.from(input), result = new Map();
  if (bytes.length > MAX_BYTES) fail();
  let offset = 0;
  const integer = () => {
    let n = 0n, shift = 0n;
    for (let i = 0; i < 10; i++) {
      if (offset >= bytes.length) fail();
      const b = bytes[offset++]; n |= BigInt(b & 127) << shift;
      if (!(b & 128)) return n;
      shift += 7n;
    }
    fail();
  };
  while (offset < bytes.length) {
    const rawTag = integer();
    if (rawTag > 0xffffffffn) fail();
    const tag = Number(rawTag), number = tag >>> 3, wire = tag & 7;
    if (!number) fail();
    let value;
    if (wire === 0) value = integer();
    else if (wire === 2) {
      const length = Number(integer());
      if (!Number.isSafeInteger(length) || length < 0 || offset + length > bytes.length) fail();
      value = bytes.subarray(offset, offset + length); offset += length;
    } else if (wire === 1 || wire === 5) {
      offset += wire === 1 ? 8 : 4;
      if (offset > bytes.length) fail();
      continue;
    } else fail();
    const values = result.get(number) ?? []; values.push(value); result.set(number, values);
    if (number === 3 && values.length > MAX_RECORDS) fail();
  }
  return result;
}
function one(map, number, bytes = true) {
  const values = map.get(number);
  if (!values || values.length !== 1 || (bytes ? !Buffer.isBuffer(values[0]) : typeof values[0] !== 'bigint')) fail();
  return values[0];
}
export function parseRecovery(payload, compressed) {
  if (!(payload instanceof Uint8Array) || payload.length > MAX_BYTES || typeof compressed !== 'boolean') fail();
  const raw = compressed ? gunzipSync(payload, { maxOutputLength: MAX_BYTES }) : payload;
  const outer = fields(raw);
  const name = one(outer, 2).toString('utf8');
  if (name !== 'regular_low') fail();
  const version = one(fields(one(outer, 1)), 1, false);
  if (version < 1n || version > BigInt(Number.MAX_SAFE_INTEGER)) fail();
  const hash = one(outer, 4);
  if (hash.length !== 128) fail();
  const records = (outer.get(3) ?? []).map(bytes => {
    if (!Buffer.isBuffer(bytes)) fail();
    const record = fields(bytes), action = fields(one(record, 1));
    const index = one(action, 1), value = one(action, 2), keyId = one(record, 2), mac = one(record, 3);
    if (!index.length || index.length > 10000 || !value.length || !keyId.length || keyId.length > 128 || mac.length !== 32) fail();
    let parts;
    try { parts = JSON.parse(index.toString('utf8')); } catch { fail(); }
    if (!Array.isArray(parts) || !parts.length || !parts.every(p => typeof p === 'string')) fail();
    return { index, keyId, mac };
  });
  return { version: Number(version), hash, records };
}
export async function buildRecoveryState(recovery, getKeys, fold) {
  const ids = [...new Set(recovery.records.map(r => r.keyId.toString('base64')))];
  const keys = await getKeys(ids), indexValueMap = Object.create(null);
  for (const record of recovery.records) {
    const key = keys[record.keyId.toString('base64')]?.keyData;
    if (!(key instanceof Uint8Array) || key.length !== 32) fail();
    const expanded = Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), Buffer.from('WhatsApp Mutation Keys'), 160));
    const index = createHmac('sha256', expanded.subarray(0, 32)).update(record.index).digest('base64');
    indexValueMap[index] = { valueMac: Buffer.from(record.mac) };
  }
  const computed = Buffer.from(fold(Object.values(indexValueMap).map(v => v.valueMac)));
  if (computed.length !== 128 || !timingSafeEqual(computed, recovery.hash)) fail();
  return { version: recovery.version, hash: Buffer.from(recovery.hash), indexValueMap };
}
export function registerReadStateRecovery(creds, dependencies) {
  sessions.set(creds, { dependencies, request: null, lastAsked: 0 });
}
export async function requestReadStateRecovery(creds, send) {
  const state = sessions.get(creds);
  if (!state || Date.now() - state.lastAsked < 120000) return false;
  state.lastAsked = Date.now();
  const request = { id: state.dependencies.generateId?.() ?? ('3EB0' + randomBytes(18).toString('hex').toUpperCase()), until: Date.now() + 120000, answering: false };
  state.request = request;
  try {
    await send({ peerDataOperationRequestType: 8,
      syncdCollectionFatalRecoveryRequest: { collectionName: 'regular_low', timestamp: Math.floor(Date.now() / 1000) } }, request.id);
    console.info(JSON.stringify({ event: 'helpful_read_state_recovery_requested', collection: 'regular_low' }));
    return true;
  } catch { state.request = null; return false; }
}
/** Canonical own identities: explicit PN/LID namespaces, device/agent suffixes.
 * c.us is WhatsApp's PN alias. Numeric coincidence across namespaces is not identity. */
export function recoveryJid(jid) {
  if (typeof jid !== 'string') return '';
  const match = /^(\d+)(?:_\d+)?(?::\d+)?@(s\.whatsapp\.net|c\.us|lid)$/.exec(jid);
  return match ? match[1] + '@' + (match[2] === 'c.us' ? 's.whatsapp.net' : match[2]) : '';
}
export async function acceptReadStateRecovery(creds, message, response) {
  const state = sessions.get(creds), request = state?.request;
  if (!request || request.answering || request.until < Date.now() || !request.id || response?.stanzaId !== request.id
    || response.peerDataOperationRequestType !== 8) return false;
  // Called only after the library's authenticated Signal decrypt. Still require
  // own-account origin; a response from any ordinary chat is never trusted.
  console.info(JSON.stringify({ event: 'helpful_read_state_recovery_received', results: Array.isArray(response.peerDataOperationResult) ? response.peerDataOperationResult.length : 0 }));
  let resolved = [], identityTimer;
  try {
    resolved = await Promise.race([
      Promise.resolve(state.dependencies.ownJids?.() ?? []),
      new Promise(resolve => { identityTimer = setTimeout(() => resolve([]), state.dependencies.identityTimeoutMs ?? 5000); }),
    ]);
  } catch { /* fail closed on unknown own mapping */ }
  finally { clearTimeout(identityTimer); }
  const own = [creds.me?.id, creds.me?.lid, ...resolved].map(recoveryJid).filter(Boolean);
  const source = [message.key?.participant, message.participant, message.key?.remoteJid].find(jid => typeof jid === 'string' && jid.length);
  if (message.key?.fromMe !== true || !own.includes(recoveryJid(message.key?.remoteJid)) || !own.includes(recoveryJid(source))) {
    const namespace = typeof source === 'string' ? source.split('@')[1] : undefined;
    console.warn(JSON.stringify({ event: 'helpful_read_state_recovery_origin_refused', ownDirection: message.key?.fromMe === true,
      ownChat: own.includes(recoveryJid(message.key?.remoteJid)), ownSender: own.includes(recoveryJid(source)),
      sourceNamespace: ['s.whatsapp.net','c.us','lid','hosted','hosted.lid'].includes(namespace) ? namespace : 'other-or-missing',
      sourceMissing: !source, credentialLidPresent: !!creds.me?.lid, resolvedOwnIds: resolved.length }));
    return false;
  }
  // If the sender device is exposed, only device zero (the primary) is allowed.
  const device = /:(\d+)@/.exec(source ?? '');
  if (device && Number(device[1]) !== 0) return false;
  const results = response.peerDataOperationResult;
  if (!Array.isArray(results) || results.length !== 1) return false;
  const data = results[0]?.syncdSnapshotFatalRecoveryResponse;
  if (!data) return false;
  request.answering = true;
  let stage = 'parse';
  try {
    const recovery = parseRecovery(data.collectionSnapshot, data.isCompressed === true);
    stage = 'apply';
    const applied = await state.dependencies.apply(recovery, () => state.request === request && request.until >= Date.now());
    console.info(JSON.stringify({ event: 'helpful_read_state_recovery_result', collection: 'regular_low', applied: applied === true, records: recovery.records.length }));
    return applied === true;
  } catch {
    console.warn(JSON.stringify({ event: 'helpful_read_state_recovery_refused', collection: 'regular_low', stage }));
    return false;
  } finally { if (state.request === request) state.request = null; }
}

/** Preserve ordinary own-device mirroring; only our repair PDO is bare control. */
export function recoveryControlPayload(category, protocolMessage, original, mirrored) {
  return category === 'peer' && protocolMessage?.peerDataOperationRequestMessage?.peerDataOperationRequestType === 8
    ? original : mirrored;
}

/** Force a fresh authenticated snapshot on retry; never mutate the stored cursor first. */
export function recoveryQueryVersion(version, attempts) {
  if (!Number.isSafeInteger(version) || version < 0) throw Error('invalid_app_state_version');
  return attempts > 0 ? 0 : version;
}
