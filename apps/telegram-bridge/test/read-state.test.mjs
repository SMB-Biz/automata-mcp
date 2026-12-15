import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Api } from 'teleproto'
import { readState, markRead, unreadPage } from '../src/read-state.ts'
import { SessionManager } from '../src/sessions.ts'
import { SyncStore } from '../src/sync/store.ts'
import { createBridgeServer } from '../src/http.ts'
import { seal, unseal } from '../src/crypto.ts'

const peer = new Api.InputPeerSelf()
const dialog = () => new Api.Dialog({ peer: new Api.PeerUser({ userId: 42n }),
  topMessage: 15, readInboxMaxId: 10, readOutboxMaxId: 9, unreadCount: 5,
  notifySettings: new Api.PeerNotifySettings({}), pts: 1 })
const message = (id, chat = 42n) => new Api.Message({ id, peerId: new Api.PeerUser({ userId: chat }), date: 100, message: `test ${id}` })
const client = (invoke = async () => ({ dialogs: [dialog()], chats: [] })) => ({ invoke })

test('live status uses GetPeerDialogs and preserves exact server counts', async () => {
  let request
  const state = await readState(client(async r => { request = r; return { dialogs: [dialog()], chats: [] } }), peer, '42')
  assert(request instanceof Api.messages.GetPeerDialogs)
  assert.equal(state.unreadCount, 5)
  assert.equal(state.readInboxMaxId, 10)
})
test('missing and unsupported dialogs fail closed', async () => {
  await assert.rejects(readState(client(async () => ({ dialogs: [], chats: [] })), peer, '42'))
  await assert.rejects(readState(client(async () => ({ dialogs: [dialog()], chats: [new Api.Channel({ id: 1n, title: 'forum', photo: new Api.ChatPhotoEmpty({}), date: 0, forum: true })] })), peer, '42'), /topic-specific/)
})
test('private and basic group reads use explicit positive maxId', async () => {
  const requests = []
  await markRead(client(async r => requests.push(r)), peer, 12)
  assert(requests[0] instanceof Api.messages.ReadHistory)
  assert.equal(requests[0].maxId, 12)
})
test('channel and supergroup reads use channels.ReadHistory', async () => {
  const requests = []
  await markRead(client(async r => requests.push(r)), new Api.InputPeerChannel({ channelId: 1n, accessHash: 2n }), 12)
  assert(requests[0] instanceof Api.channels.ReadHistory)
  assert.equal(requests[0].maxId, 12)
})
test('zero, negative, fractional, and overflowing read boundaries are never sent', async () => {
  for (const id of [0, -1, 1.5, 2147483648, NaN]) {
    await assert.rejects(markRead(client(() => { throw Error('must not invoke') }), peer, id), /boundary/)
  }
})
test('unread fetch pins snapshot and returns oldest page, excludes concurrent newer messages', async () => {
  let options
  const c = { ...client(), getMessages: async (_, opts) => { options = opts; return [message(11), message(12), message(13), message(16), message(14, 99n)] } }
  const page = await unreadPage(c, peer, '42', 2)
  assert.deepEqual(page.messages.map(m => m.messageId), [11, 12])
  assert.equal(page.hasMore, true)
  assert.equal(page.throughId, 15)
  assert.equal(options.maxId, 16)
  assert.equal(options.minId, 10)
  assert.equal(options.reverse, true)
})
test('service events retain their pagination boundary instead of ending the unread window early', async () => {
  const service = new Api.MessageService({ id: 11, peerId: new Api.PeerUser({ userId: 42n }), date: 100,
    action: new Api.MessageActionChatEditTitle({ title: 'test title' }) })
  const c = { ...client(), getMessages: async () => [service, message(12)] }
  const page = await unreadPage(c, peer, '42', 1)
  assert.equal(page.hasMore, true)
  assert.equal(page.messages[0].service, true)
  assert.equal(page.nextAfterId, 11)
})
test('continuation honors both pinned upper bound and advancing read state', async () => {
  let options
  const c = { ...client(), getMessages: async (_, opts) => { options = opts; return [] } }
  await unreadPage(c, peer, '42', 5, 12, 14)
  assert.equal(options.minId, 12)
  assert.equal(options.maxId, 15)
})
test('failed live requests do not return false zero counts', async () => {
  await assert.rejects(readState(client(async () => { throw Error('offline') }), peer, '42'), /offline/)
})

function managerFixture(ledger = new Map()) {
  const sql = async (parts, ...values) => {
    const q = parts.join('?')
    if (q.includes('INSERT INTO action_receipts')) {
      const [session, request, fingerprint] = values
      if (ledger.has(`${session}:${request}`)) return []
      ledger.set(`${session}:${request}`, { fingerprint, result: null })
      return [{ request_id: request }]
    }
    if (q.includes('SELECT fingerprint')) return [ledger.get(`${values[0]}:${values[1]}`)]
    if (q.includes('UPDATE action_receipts')) { ledger.get(`${values[1]}:${values[2]}`).result = values[0]; return [] }
    throw Error('unexpected SQL')
  }
  sql.json = v => v
  const manager = Object.create(SessionManager.prototype)
  manager.sql = sql
  manager.row = async () => ({})
  return { manager, ledger }
}
test('same send request is executed once, including across manager restart', async () => {
  const { manager, ledger } = managerFixture()
  let sends = 0
  manager.sendTo = async () => { sends++; return { chatId: '42', messageId: 123, date: 'test' } }
  const a = await manager.send('session', '42', 'hello', 'request')
  const b = await manager.send('session', '42', 'hello', 'request')
  const restarted = managerFixture(ledger).manager
  restarted.sendTo = async () => { throw Error('duplicate after restart') }
  assert.deepEqual(await restarted.send('session', '42', 'hello', 'request'), a)
  assert.deepEqual(a, b)
  assert.equal(sends, 1)
  await assert.rejects(manager.send('session', '42', 'different', 'request'), /different action/)
})
test('uncertain send and concurrent retry cannot cause a second send', async () => {
  const { manager } = managerFixture()
  let sends = 0
  manager.sendTo = async () => { sends++; throw Error('connection lost after send') }
  const results = await Promise.allSettled([manager.send('s', '42', 'hello', 'r'), manager.send('s', '42', 'hello', 'r')])
  assert(results.every(r => r.status === 'rejected'))
  await assert.rejects(manager.send('s', '42', 'hello', 'r'), /uncertain/)
  assert.equal(sends, 1)
})
test('reply target is verified in destination chat and passed to teleproto', async t => {
  t.mock.method(SyncStore.prototype, 'chat', async () => ({ access_hash: '1', migrated_to: null }))
  const { manager } = managerFixture()
  let sent
  const c = { getMessages: async () => [message(7)], sendMessage: async (_, opts) => { sent = opts; return message(8) } }
  manager.runtime = () => ({ sync: { saveMessages: async () => {} } })
  manager.connectedClient = () => c
  await manager.send('s', '42', 'reply', 'r', 7)
  assert.equal(sent.replyTo, 7)
  assert.equal(sent.parseMode, false)
  c.getMessages = async () => [message(7, 99n)]
  await assert.rejects(manager.send('s', '42', 'reply', 'r2', 7), /does not belong/)
})
test('mark unread invokes the real Telegram API without decrementing read boundary', async t => {
  t.mock.method(SyncStore.prototype, 'chat', async () => ({ access_hash: '1' }))
  const { manager } = managerFixture()
  const requests = []
  manager.runtime = () => ({})
  manager.connectedClient = () => client(async r => { requests.push(r); return { dialogs: [dialog()], chats: [] } })
  const result = await manager.changeReadState('s', '42')
  assert(requests.some(r => r instanceof Api.messages.MarkDialogUnread && r.unread === true))
  assert.equal(result.readInboxMaxId, 10)
})
test('sealed session survives reload with same key, rejects wrong key or context', () => {
  const key = Buffer.alloc(32, 3)
  const saved = seal(key, 'test-session', 'test-context')
  assert.equal(unseal(Buffer.from(key), saved, 'test-context'), 'test-session')
  assert.throws(() => unseal(Buffer.alloc(32, 4), saved, 'test-context'))
  assert.throws(() => unseal(key, saved, 'another-session'))
})
test('bridge authenticates before dispatch and validates boundary and request id', async t => {
  const manager = { authorize: async (_, key) => key === 'test-key', changeReadState: async () => ({ ok: true }), send: async () => ({ ok: true }) }
  const server = createBridgeServer(manager, { adminKey: 'admin-key', telegram: { apiId: 1, apiHash: 'test' } })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const url = `http://127.0.0.1:${server.address().port}/sessions/s`
  const call = (route, body, key = 'test-key') => fetch(url + route, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  assert.equal((await call('/mark-read', { chatId: '42', maxId: 12 }, 'wrong')).status, 401)
  assert.equal((await call('/mark-read', { chatId: '42', maxId: 0 })).status, 400)
  assert.equal((await call('/send', { chatId: '42', text: 'hi' })).status, 400)
  assert.equal((await call('/mark-read', { chatId: '42', maxId: 12 })).status, 200)
})
