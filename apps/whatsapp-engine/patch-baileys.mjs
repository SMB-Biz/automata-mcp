import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
const require = createRequire(join(process.argv[2] ?? '/evolution', 'package.json'));
const lib = dirname(require.resolve('baileys'));
function replaceOnce(source, old, next) {
  if (source.split(old).length !== 2) throw Error('Unexpected pinned Baileys recovery anchor');
  return source.replace(old, next);
}
let path = join(lib, 'Socket/chats.js'), source = readFileSync(path, 'utf8');
source = "import { registerReadStateRecovery, requestReadStateRecovery, buildRecoveryState, recoveryQueryVersion } from '../Utils/helpful-read-state-recovery.mjs';\nimport { LTHashAntiTampering } from 'baileys-core';\n" + source;
source = replaceOnce(source, '    const isAppStateConnectionActive = (connection) =>', `    registerReadStateRecovery(authState.creds, {
        ownJids: async () => {
            const pn = jidNormalizedUser(authState.creds.me?.id);
            if (!pn.endsWith('@s.whatsapp.net')) return [];
            const lid = await signalRepository.lidMapping.getLIDForPN(pn, { useUSync: false });
            return lid ? [lid] : [];
        },
        apply: async (recovery, stillRequested) => {
            const connection = appStateConnection;
            return appStatePatchMutex.mutex('regular_low', async () => {
                if (!isAppStateConnectionActive(connection) || !stillRequested()) return false;
                const current = await readAppState('regular_low');
                if (current.version >= recovery.version) {
                    console.info(JSON.stringify({ event: 'helpful_read_state_recovery_not_newer', held: current.version, offered: recovery.version }));
                    return false;
                }
                const next = await buildRecoveryState(recovery,
                    ids => authState.keys.get('app-state-sync-key', ids),
                    macs => {
                        const lt = new LTHashAntiTampering();
                        try { return lt.subtractThenAdd(Buffer.alloc(128), [], macs); }
                        finally { lt.free(); }
                    });
                if (!isAppStateConnectionActive(connection) || !stillRequested()) return false;
                await saveAppState('regular_low', next);
                blockedCollections.delete('regular_low');
                return true;
            });
        }
    });
    const isAppStateConnectionActive = (connection) =>`);
source = replaceOnce(source, '        resyncAppState,\n', `        resyncAppState,
        helpfulRepairReadState: send => requestReadStateRecovery(authState.creds, send),
`);
writeFileSync(path, source);
path = join(lib, 'Utils/process-message.js'); source = readFileSync(path, 'utf8');
source = "import { acceptReadStateRecovery } from './helpful-read-state-recovery.mjs';\n" + source;
source = replaceOnce(source, '                    if (response) {\n', `                    if (response) {
                        if (response.peerDataOperationRequestType === 8) {
                            await acceptReadStateRecovery(creds, message, response);
                            break;
                        }
`);
writeFileSync(path, source);
copyFileSync(join(dirname(fileURLToPath(import.meta.url)), 'read-state-recovery.mjs'), join(lib, 'Utils/helpful-read-state-recovery.mjs'));

path = join(lib, 'Socket/messages-send.js'); source = readFileSync(path, 'utf8');
source = replaceOnce(source, 'const sendPeerDataOperationMessage = async (pdoMessage) => {', 'const sendPeerDataOperationMessage = async (pdoMessage, helpfulMessageId) => {');
source = replaceOnce(source, 'const meJid = jidNormalizedUser(authState.creds.me.id);', `const meJid = jidNormalizedUser(pdoMessage.peerDataOperationRequestType === 8 && authState.creds.me.lid ? authState.creds.me.lid : authState.creds.me.id);`);
source = replaceOnce(source, 'const msgId = await relayMessage(meJid, protocolMessage, {', `const msgId = await relayMessage(meJid, protocolMessage, {
            ...(helpfulMessageId && { messageId: helpfulMessageId }),`);
writeFileSync(path, source);

// A peer-control request to the primary is not a mirrored chat message (DSM).
source = "import { recoveryControlPayload } from '../Utils/helpful-read-state-recovery.mjs';\n" + source;
source = replaceOnce(source, 'createParticipantNodes(meRecipients, meMsg || message, extraAttrs)', `createParticipantNodes(meRecipients,
                        recoveryControlPayload(additionalAttributes?.category, protocolMsg, message, meMsg || message), extraAttrs)`);
writeFileSync(path, source);
path = join(lib, 'Utils/app-state.js'); source = readFileSync(path, 'utf8');
source = "import { snapshotNativeAudit, appStateKeyBytes } from './helpful-snapshot-audit.mjs';\n" + source;
source = replaceOnce(source, '    const mutations = Object.create(null);', `    if (name === 'regular_low' && page.snapshot) {
        const rawKeys = new Map(ids.map(id => [id, storedKeys[id]?.keyData]));
        const audit = snapshotNativeAudit(page.snapshot, rawKeys);
        console.warn(JSON.stringify({ event: 'helpful_snapshot_crypto_audit', collection: name, ...audit }));
    }
    const mutations = Object.create(null);`);
writeFileSync(path, source);
copyFileSync(join(dirname(fileURLToPath(import.meta.url)), 'snapshot-audit.mjs'), join(lib, 'Utils/helpful-snapshot-audit.mjs'));

// Only byte representation changes; the original 32-byte key must survive intact.
source = replaceOnce(source, '        const bytes = storedKeys[id]?.keyData;', '        const bytes = appStateKeyBytes(storedKeys[id]?.keyData);');
writeFileSync(path, source);

path = join(lib, 'Socket/chats.js'); source = readFileSync(path, 'utf8');
source = replaceOnce(source, '                    const reply = await appStateQuery({', `                    const requestedVersion = name === 'regular_low' ? recoveryQueryVersion(state.version, attempts) : state.version;
                    const reply = await appStateQuery({`);
source = replaceOnce(source, '                            version: String(state.version),', '                            version: String(requestedVersion),');
source = replaceOnce(source, 'page.hasMorePatches && next.state.version <= state.version', 'page.hasMorePatches && next.state.version <= requestedVersion');
source = replaceOnce(source, 'getMediaHost(), appStateMacVerification, initialVersion);', "getMediaHost(), name === 'regular_low' ? { patch: true, snapshot: true } : appStateMacVerification, initialVersion);");
writeFileSync(path, source);

// The server may return a complete patch chain from one instead of a snapshot.
// Verify it against a fresh in-memory baseline; never delete persisted state first.
source = replaceOnce(source, 'applyAppStatePage(name, page, state, ids =>', "applyAppStatePage(name, page, name === 'regular_low' && requestedVersion === 0 ? newLTHashState() : state, ids =>");
writeFileSync(path, source);
