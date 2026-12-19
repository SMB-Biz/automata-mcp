import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Api } from 'teleproto'
import { readState, markRead, unreadPage, forumTopics, unreadMediaSummary } from '../src/read-state.ts'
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

test('explicit forum dialog scope retrieves the unexplained aggregate gap across topics without marking', async () => {
  const forumPeer = new Api.InputPeerChannel({ channelId: 1n, accessHash: 2n })
  const d = new Api.Dialog({ peer: new Api.PeerChannel({ channelId: 1n }), topMessage: 15, readInboxMaxId: 10, readOutboxMaxId: 10, unreadCount: 2, notifySettings: new Api.PeerNotifySettings({}), pts: 1 })
  const channel = new Api.Channel({ id: 1n, title: 'test', photo: new Api.ChatPhotoEmpty(), date: 1, forum: true })
  const messages = [11,12,13,16].map(id => new Api.Message({ id, peerId: d.peer, date: 100, message: `item${id}`, replyTo: new Api.MessageReplyHeader({ replyToMsgId: id % 2 ? 5 : 6, forumTopic: true }) }))
  const rpc = []
  let opts
  const c = { invoke: async r => { rpc.push(r); return { dialogs: [d], chats: [channel] } }, getMessages: async (_, options) => { opts=options; return messages } }
  const page = await unreadPage(c, forumPeer, '-1000000000001', 2, undefined, undefined, undefined, true)
  assert.equal(page.readScope, 'forum-dialog')
  assert.deepEqual(page.messages.map(m=>m.messageId), [11,12])
  assert.deepEqual(page.messages.map(m=>m.topicId), [5,6])
  assert.equal(page.hasMore,true); assert.equal(opts.minId,10); assert.equal(opts.maxId,16)
  assert.equal(opts.replyTo,undefined)
  assert(rpc.every(r=>r instanceof Api.messages.GetPeerDialogs))
  await assert.rejects(unreadPage(c, forumPeer, '-1000000000001',2,undefined,undefined,5,true), /forumDialog/)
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
  let marked = false
  t.mock.method(SyncStore.prototype, 'updateReadSnapshot', async () => {})
  manager.runtime = () => ({})
  manager.connectedClient = () => client(async r => {
    requests.push(r)
    if (r instanceof Api.messages.MarkDialogUnread) { marked = r.unread; return true }
    const d = dialog(); d.unreadMark = marked
    return { dialogs: [d], chats: [] }
  })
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

test('read action cannot report success when Telegram boundary did not advance', async t => {
  t.mock.method(SyncStore.prototype, 'chat', async () => ({ access_hash: '1' }))
  const { manager } = managerFixture()
  manager.runtime = () => ({})
  manager.connectedClient = () => client(async r => r instanceof Api.messages.ReadHistory ? {} : { dialogs: [dialog()], chats: [] })
  await assert.rejects(manager.changeReadState('s', '42', 12), /not confirmed/)
})
test('verified read persists server count and leaves concurrent newer messages unread', async t => {
  t.mock.method(SyncStore.prototype, 'chat', async () => ({ access_hash: '1' }))
  let snapshot, read = 10
  t.mock.method(SyncStore.prototype, 'updateReadSnapshot', async s => { snapshot = s })
  const { manager } = managerFixture()
  manager.runtime = () => ({})
  manager.connectedClient = () => client(async r => {
    if (r instanceof Api.messages.ReadHistory) { read = r.maxId; return {} }
    const d = dialog(); d.readInboxMaxId = read; d.topMessage = 16; d.unreadCount = 16 - read
    return { dialogs: [d], chats: [] }
  })
  const state = await manager.changeReadState('s', '42', 12)
  assert.equal(state.verifiedThroughId, 12)
  assert.equal(state.fullyRead, false)
  assert.equal(state.unreadCount, 4)
  assert.equal(snapshot.unreadCount, 4)
})
test('manual unread badge is cleared only after fully processing the latest message', async t => {
  t.mock.method(SyncStore.prototype, 'chat', async () => ({ access_hash: '1' }))
  t.mock.method(SyncStore.prototype, 'updateReadSnapshot', async () => {})
  const { manager } = managerFixture()
  let read = 10, marked = true
  manager.runtime = () => ({})
  manager.connectedClient = () => client(async r => {
    if (r instanceof Api.messages.ReadHistory) { read = r.maxId; return {} }
    if (r instanceof Api.messages.MarkDialogUnread) { marked = r.unread; return true }
    const d = dialog(); d.readInboxMaxId = read; d.unreadCount = 15 - read; d.unreadMark = marked
    return { dialogs: [d], chats: [] }
  })
  assert.equal((await manager.changeReadState('s', '42', 15)).fullyRead, true)
  assert.equal(marked, false)
})

const forumPeer = new Api.InputPeerChannel({ channelId: 7n, accessHash: 2n })
const forumId = '-1000000000007'
function forumClient() {
  let boundary = 10
  const calls = []
  const c = { calls, invoke: async r => {
    calls.push(r)
    if (r instanceof Api.messages.ReadDiscussion) { boundary = r.readMaxId; return true }
    if (r instanceof Api.messages.GetForumTopicsByID) return { topics: [new Api.ForumTopic({ id: r.topics[0], topMessage: 15, readInboxMaxId: boundary, readOutboxMaxId: 0, unreadCount: 15 - boundary })] }
    const d = dialog(); d.peer = new Api.PeerChannel({ channelId: 7n })
    return { dialogs: [d], chats: [new Api.Channel({ id: 7n, forum: true })] }
  }}
  return c
}
test('forums expose topic read boundaries and use ReadDiscussion, never whole-chat ReadHistory', async () => {
  const c = forumClient()
  assert.equal((await readState(c, forumPeer, forumId, 5)).unreadCount, 5)
  await markRead(c, forumPeer, 12, 5)
  assert.equal((await readState(c, forumPeer, forumId, 5)).readInboxMaxId, 12)
  const action = c.calls.find(r => r instanceof Api.messages.ReadDiscussion)
  assert.equal(action.msgId, 5)
  assert.equal(action.readMaxId, 12)
  assert(!c.calls.some(r => r instanceof Api.channels.ReadHistory))
})
test('forum unread window refuses chat-wide ambiguity and filters wrong-topic messages', async () => {
  const c = forumClient()
  const make = (id, topic) => new Api.Message({ id, peerId: new Api.PeerChannel({ channelId: 7n }), date: 100, message: 'test', replyTo: new Api.MessageReplyHeader({ forumTopic: true, replyToTopId: topic, replyToMsgId: topic }) })
  let opts
  c.getMessages = async (_, o) => { opts = o; return [make(11, 5), make(12, 6), make(16, 5)] }
  await assert.rejects(unreadPage(c, forumPeer, forumId, 10), /topicId/)
  const page = await unreadPage(c, forumPeer, forumId, 10, undefined, 15, 5)
  assert.deepEqual(page.messages.map(m => m.messageId), [11])
  assert.equal(opts.replyTo, 5)
  assert.equal(page.topicId, 5)
})
test('Telegram false acceptance is an error rather than reported success', async () => {
  await assert.rejects(markRead(client(async () => false), forumPeer, 12), /not accept/)
  await assert.rejects(markRead(client(async () => false), forumPeer, 12, 5), /not accept/)
})


test('forum topic pagination respects Telegram creation-date ordering', async () => {
  const topics = Array.from({ length: 100 }, (_, i) => new Api.ForumTopic({ id: i + 1, date: 1000 + i, topMessage: 2000 + i }))
  const c = client(async () => ({ topics, orderByCreateDate: true, messages: [new Api.Message({ id: 2099, date: 9999 })] }))
  const result = await forumTopics(c, forumPeer)
  assert.equal(result.hasMoreTopics, true)
  assert.deepEqual(result.nextTopicOffset, { date: 1099, id: 2099, topic: 100 })
})

test('forum fetch honors the global read cursor as well as the older topic cursor', async () => {
  const c = forumClient()
  let opts
  c.getMessages = async (_, options) => { opts = options; return [] }
  const invoke = c.invoke
  c.invoke = async r => {
    const result = await invoke(r)
    if (r instanceof Api.messages.GetPeerDialogs) result.dialogs[0].readInboxMaxId = 14
    return result
  }
  await unreadPage(c, forumPeer, forumId, 10, undefined, undefined, 5)
  assert.equal(opts.minId, 14)
})
test('topic receipt never authorizes an aggregate write even when all topic counters are zero', async t => {
  t.mock.method(SyncStore.prototype, 'chat', async () => ({ access_hash: '2' }))
  t.mock.method(SyncStore.prototype, 'updateReadSnapshot', async () => {})
  for (const otherUnread of [0, 2]) {
    const { manager } = managerFixture()
    let global = 10, topic = 10
    const calls = []
    manager.runtime = () => ({})
    manager.connectedClient = () => client(async r => {
      calls.push(r)
      if (r instanceof Api.messages.ReadDiscussion) { topic = r.readMaxId; return true }
      if (r instanceof Api.channels.ReadHistory) { global = r.maxId; return true }
      if (r instanceof Api.messages.GetForumTopicsByID) return { topics: [new Api.ForumTopic({ id: 5, topMessage: 12, readInboxMaxId: topic, unreadCount: 12 - topic })] }
      if (r instanceof Api.messages.GetForumTopics) return { topics: [new Api.ForumTopic({ id: 5, unreadCount: 12 - topic }), new Api.ForumTopic({ id: 6, unreadCount: otherUnread })], messages: [] }
      const d = dialog(); d.peer = new Api.PeerChannel({ channelId: 7n }); d.readInboxMaxId = global; d.unreadCount = 12 - global + otherUnread
      return { dialogs: [d], chats: [new Api.Channel({ id: 7n, forum: true })] }
    })
    const state = await manager.changeReadState('s', forumId, 12, 5)
    assert.equal(calls.some(r => r instanceof Api.channels.ReadHistory), false)
    assert.equal(state.chatFullyRead, false)
    assert.equal(global, 10)
    const topicWrites = calls.filter(r => r instanceof Api.messages.ReadDiscussion).length
    await manager.changeReadState('s', forumId, 12, 5)
    assert.equal(calls.filter(r => r instanceof Api.messages.ReadDiscussion).length, topicWrites)
  }
})

test('stale aggregate badge can recheck an exact already-read topic boundary without fetching newer messages', async () => {
  for (const variant of ['valid', 'newer', 'wrong-chat', 'wrong-topic', 'missing']) {
    const c = forumClient()
    await markRead(c, forumPeer, 15, 5)
    let exact
    c.getMessages = async (_, opts) => {
      if (!opts.ids) assert.fail('empty read window must not call the library history iterator')
      exact = opts.ids
      if (variant === 'missing') return []
      return [new Api.Message({ id: variant === 'newer' ? 16 : 15,
        peerId: new Api.PeerChannel({ channelId: variant === 'wrong-chat' ? 99n : 7n }), date: 100, message: 'test',
        replyTo: new Api.MessageReplyHeader({ forumTopic: true, replyToTopId: variant === 'wrong-topic' ? 6 : 5, replyToMsgId: 5 }) })]
    }
    const page = await unreadPage(c, forumPeer, forumId, 1, undefined, undefined, 5)
    assert.deepEqual(exact, [15])
    assert.equal(page.messages.length, variant === 'valid' ? 1 : 0)
    assert.equal(page.recheckedReadBoundary, variant === 'valid')
    assert.equal(page.throughId, 15)
  }
})


test('a caught-up ordinary chat returns an empty unread window without a library history request', async () => {
  const c = client(async () => { const d = dialog(); d.readInboxMaxId = d.topMessage; d.unreadCount = 0; return { dialogs: [d], chats: [] } })
  c.getMessages = async () => assert.fail('empty history iterator can throw Request not set yet')
  const page = await unreadPage(c, peer, '42', 10)
  assert.equal(page.messages.length, 0)
  assert.equal(page.hasMore, false)
})

test('topic read preserves manual dialog follow-up; only explicit reviewed dialog scope can clear it', async t => {
  t.mock.method(SyncStore.prototype, 'chat', async () => ({ access_hash: '2' }))
  t.mock.method(SyncStore.prototype, 'updateReadSnapshot', async () => {})
  for (const variant of ['caught-up', 'newer-arrival', 'other-topic-unread']) {
    const { manager } = managerFixture()
    let marked = true, topicRead = 10, globalRead = 10
    const top = variant === 'newer-arrival' ? 13 : 12
    const otherUnread = variant === 'other-topic-unread' ? 1 : 0
    manager.runtime = () => ({})
    manager.connectedClient = () => client(async r => {
      if (r instanceof Api.messages.ReadDiscussion) { topicRead = r.readMaxId; return true }
      if (r instanceof Api.channels.ReadHistory) { globalRead = r.maxId; return true }
      if (r instanceof Api.messages.MarkDialogUnread) { marked = r.unread; return true }
      if (r instanceof Api.messages.GetForumTopicsByID) return { topics: [new Api.ForumTopic({ id: 5, topMessage: top, readInboxMaxId: topicRead, unreadCount: top - topicRead })] }
      if (r instanceof Api.messages.GetForumTopics) return { topics: [new Api.ForumTopic({ id: 5, unreadCount: top - topicRead }), new Api.ForumTopic({ id: 6, unreadCount: otherUnread })], messages: [] }
      const d = dialog(); d.peer = new Api.PeerChannel({ channelId: 7n })
      d.topMessage = top; d.readInboxMaxId = globalRead; d.unreadCount = top - globalRead + otherUnread; d.unreadMark = marked
      return { dialogs: [d], chats: [new Api.Channel({ id: 7n, forum: true })] }
    })
    const state = await manager.changeReadState('s', forumId, 12, 5)
    assert.equal(marked,true,variant)
    assert.equal(state.markedUnread,true,variant)
    assert.equal(state.chatFullyRead,false,variant)
    const dialogState = await manager.changeReadState('s',forumId,12,undefined,true)
    assert.equal(marked,variant!=='caught-up',variant)
    assert.equal(dialogState.chatFullyRead,variant==='caught-up',variant)
    assert.equal(state.verifiedThroughId, 12)
  }
})

test('forum aggregate read advances through checked prefix while a newer arrival stays unread', async t => {
  t.mock.method(SyncStore.prototype, 'chat', async () => ({ access_hash: '2' }))
  t.mock.method(SyncStore.prototype, 'updateReadSnapshot', async () => {})
  for (const otherUnread of [false, true]) {
    const { manager } = managerFixture()
    let global = 10, topic = 10
    manager.runtime = () => ({})
    manager.connectedClient = () => client(async r => {
      if (r instanceof Api.messages.ReadDiscussion) { topic = r.readMaxId; return true }
      if (r instanceof Api.channels.ReadHistory) { global = r.maxId; return true }
      if (r instanceof Api.messages.GetForumTopicsByID) return { topics: [new Api.ForumTopic({ id: 5, topMessage: 13, readInboxMaxId: topic, unreadCount: 13 - topic })] }
      if (r instanceof Api.messages.GetForumTopics) return { topics: [new Api.ForumTopic({ id: 5, readInboxMaxId: topic, unreadCount: 13 - topic }), new Api.ForumTopic({ id: 6, readInboxMaxId: 10, unreadCount: otherUnread ? 1 : 0 })], messages: [] }
      const d = dialog(); d.peer = new Api.PeerChannel({ channelId: 7n }); d.topMessage = 13; d.readInboxMaxId = global; d.unreadCount = 13 - global + (otherUnread ? 1 : 0)
      return { dialogs: [d], chats: [new Api.Channel({ id: 7n, forum: true })] }
    })
    const state = await manager.changeReadState('s', forumId, 12, 5)
    assert.equal(global,10)
    const reconciled = await manager.changeReadState('s',forumId,12,undefined,true)
    assert.equal(global,12)
    assert.equal(reconciled.readScope,'forum-dialog')
    assert.equal(reconciled.chatUnreadCount,otherUnread?2:1)
    assert.equal(state.unreadCount, 1)
    assert.equal(state.chatUnreadCount, otherUnread ? 4 : 3)
    assert.equal(state.chatFullyRead, false)
    assert.equal(state.verifiedThroughId, 12)
  }
})

test('forum stale aggregate can recheck an explicit processed boundary without fetching newer unread content', async () => {
  const c = forumClient()
  await markRead(c, forumPeer, 12, 5)
  c.getMessages = async (_, opts) => {
    assert.deepEqual(opts.ids, [12])
    return [new Api.Message({ id: 12, peerId: new Api.PeerChannel({ channelId: 7n }), date: 100, message: 'test', replyTo: new Api.MessageReplyHeader({ forumTopic: true, replyToTopId: 5, replyToMsgId: 5 }) })]
  }
  const page = await unreadPage(c, forumPeer, forumId, 10, undefined, 12, 5)
  assert.equal(page.unreadCount, 3)
  assert.equal(page.recheckedReadBoundary, true)
  assert.deepEqual(page.messages.map(m => m.messageId), [12])
  assert.equal(page.throughId, 12)
})

test('unread metadata resolves 100 peers in one SQL lookup and one Telegram RPC', async t => {
  const ids = Array.from({ length: 100 }, (_, i) => String(i + 1)); let lookups = 0, rpcs = 0
  t.mock.method(SyncStore.prototype, 'readPeers', async got => { lookups++; assert.deepEqual(got, ids); return got.map(chat_id => ({ chat_id, access_hash: '1' })) })
  const { manager } = managerFixture(); manager.runtime = () => ({})
  manager.connectedClient = () => client(async request => {
    rpcs++; assert(request instanceof Api.messages.GetPeerDialogs); assert.equal(request.peers.length, 100)
    return { dialogs: ids.map(id => new Api.Dialog({ peer: new Api.PeerUser({ userId: BigInt(id) }), topMessage: 1, readInboxMaxId: 0, readOutboxMaxId: 0, unreadCount: 1, notifySettings: new Api.PeerNotifySettings({}) })), chats: [] }
  })
  const states = await manager.chatReadStates('session', ids)
  assert.equal(lookups, 1); assert.equal(rpcs, 1); assert.equal(states.length, 100)
  assert(states.every(s => s.unreadCount === 1 && !s.error))
})
test('unknown peer in a batch is unknown rather than a false zero and does not prevent valid peers', async t => {
  t.mock.method(SyncStore.prototype, 'readPeers', async () => [{ chat_id: '42', access_hash: '1' }])
  const { manager } = managerFixture(); manager.runtime = () => ({})
  manager.connectedClient = () => client()
  const result = await manager.chatReadStates('session', ['42', '99'])
  assert.equal(result[0].unreadCount, 5); assert.equal(result[1].unreadCount, undefined); assert(result[1].error)
})


test('live unread metadata distinguishes link previews from actual, unavailable and disappearing attachments', async () => {
  assert.equal(unreadMediaSummary(undefined).mediaStatus, 'none')
  assert.equal(unreadMediaSummary(new Api.MessageMediaEmpty({})).hasMedia, false)
  const link = new Api.MessageMediaWebPage({ webpage: new Api.WebPageEmpty({ id: 1n }) })
  assert.equal(unreadMediaSummary(link).mediaStatus, 'link-preview')
  assert.equal(unreadMediaSummary(link).mediaKind, 'webPage')
  assert.equal(unreadMediaSummary(link).attachment, undefined)
  const document = new Api.Document({ id: 2n, accessHash: 3n, fileReference: Buffer.alloc(0), date: 100, mimeType: 'audio/ogg',
    size: 50n, dcId: 1, attributes: [new Api.DocumentAttributeAudio({ duration: 1, voice: true })] })
  const voice = new Api.MessageMediaDocument({ document })
  assert.equal(unreadMediaSummary(voice).mediaStatus, 'downloadable')
  assert.equal(unreadMediaSummary(voice).attachment.mediaType, 'voice')
  assert.equal(unreadMediaSummary(voice).attachment.size, 50)
  assert.equal(unreadMediaSummary(new Api.MessageMediaDocument({ document, ttlSeconds: 5 })).mediaStatus, 'self-destructing')
  assert.equal(unreadMediaSummary(new Api.MessageMediaDocument({ document: new Api.DocumentEmpty({ id: 2n }) })).mediaStatus, 'unsupported-or-unavailable')
  const withLink = message(11); withLink.media = link
  const withVoice = message(12); withVoice.media = voice
  const page = await unreadPage({ ...client(), getMessages: async () => [withLink, withVoice] }, peer, '42', 10)
  assert.deepEqual(page.messages.map(m => m.mediaStatus), ['link-preview', 'downloadable'])
  assert.equal(page.throughId, 15)
})
