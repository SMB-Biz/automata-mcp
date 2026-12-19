import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import ts from 'typescript'
import { z } from 'zod'
import * as receipts from '../server/utils/telegram-read-receipt.ts'

const require = createRequire(import.meta.url)
function load(path, globals = {}, imports = {}) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  vm.runInNewContext(js, { exports, console, ...globals,
    require: name => name in imports ? imports[name] : require(name) })
  return exports
}
const createError = value => Object.assign(new Error(value.message), value)
const scopeModule = load('../server/utils/mcp-scope.ts', { createError }, {
  '#shared/connection': {}, './whatsapp-identity': {},
})
function harness(name, bridge = {}, extra = {}) {
  const auth = { kind: 'telegram', tokenId: 'token', telegram: { apiKey: 'test-key' },
    scope: { allChats: false, chatJids: ['42'], allTools: true, toolNames: [] } }
  const definition = load(`../server/mcp/tools/telegram/${name}.ts`, {
    recordTelegramTriageState: async () => {}, recordTelegramTriageFetch: async () => {}, recordTelegramTriageMark: async () => {},
    telegramUnreadBatch: async ids => {
      try { const r = await bridge.readStates(ids); return r }
      catch { return ids.map(chatId => ({ chatId, error: 'unknown' })) }
    },
    telegramChatContextForRead: async () => ({ profile: null }), telegramChatContexts: async () => new Map(),
    defineKindTool: d => d, useMcpAuth: () => auth, useTelegramBridge: () => bridge,
    assertChatAllowed: scopeModule.assertChatAllowed, scopedTelegramChatIds: s => s.chatJids,
    ...extra, createError, relayBridgeError: error => { throw error },
    withSendDisclaimer: text => text,
    resolveTelegramSendTarget: async (_, scope, { chatId }) => { scopeModule.assertChatAllowed(scope, chatId); return chatId },
  }, { '~~/server/utils/telegram-read-receipt': receipts }).default
  return { auth, definition, call: args => definition.handler(z.object(definition.inputSchema).parse(args)) }
}
test('each new mutation is opt-in; existing all-tools grants do not authorize it', () => {
  for (const name of ['mark-telegram-read', 'mark-telegram-unread', 'reply-telegram-message']) {
    const { definition, auth } = harness(name)
    assert.equal(definition.optIn, true)
    assert.equal(definition.annotations.readOnlyHint, false)
    assert.equal(scopeModule.isToolAllowed({ context: { mcpAuth: auth } }, name, 'telegram', { optIn: true }), false)
    auth.scope.toolNames.push(name)
    assert.equal(scopeModule.isToolAllowed({ context: { mcpAuth: auth } }, name, 'telegram', { optIn: true }), true)
    assert.equal(scopeModule.isToolAllowed({ context: { mcpAuth: auth } }, name, 'whatsapp', { optIn: true }), false)
  }
})
test('unapproved chat is denied before any bridge read or mutation', async () => {
  let calls = 0
  const bridge = new Proxy({}, { get: () => () => { calls++; return {} } })
  for (const name of ['get-telegram-read-status', 'read-unread-telegram-messages', 'mark-telegram-read', 'mark-telegram-unread', 'reply-telegram-message']) {
    await assert.rejects(harness(name, bridge).call({ chatId: '99', messageId: 12, readReceipt: 'invalid', text: 'test', requestId: '12345678-1234-4234-8234-123456789abc' }), /not scoped/)
  }
  assert.equal(calls, 0)
})
test('unread listing requests only scoped chats and exposes failure as unknown', async () => {
  const seen = []
  const h = harness('list-unread-telegram-chats', { readStates: async ids => { seen.push(...ids); throw Error('offline') } })
  const page = await h.call({})
  assert.equal(seen.join(','), '42')
  assert.equal(page.chats.length, 0)
  assert.equal(page.errors.length, 1)
})
test('receipt permits exact returned message boundary, never newer messages', async () => {
  let marked
  const h = harness('read-unread-telegram-messages', { unreadMessages: async () => ({ messages: [{ messageId: 12 }], hasMore: true }) })
  const page = await h.call({ chatId: '42' })
  const write = harness('mark-telegram-read', { markRead: async (_, id) => { marked = id; return { ok: true, verified: true, verifiedThroughId: id } } })
  await assert.rejects(write.call({ chatId: '42', messageId: 13, readReceipt: page.readReceipt }), /valid receipt/)
  assert.equal(marked, undefined)
  await write.call({ chatId: '42', messageId: 12, readReceipt: page.readReceipt })
  assert.equal(marked, 12)
  await assert.rejects(h.call({ chatId: '42', afterId: 14 }), /previous page receipt/)
})


test('WhatsApp paging reaches older allowed chats after an empty scoped page', async () => {
  const queries = []
  const definition = load('../server/mcp/tools/whatsapp/list-chats.ts', {
    defineKindTool: d => d,
    useMcpAuth: () => ({ instance: { id: 'wa' }, scope: { chatJids: ['allowed@lid'] } }),
    listChats: async (_, query) => {
      queries.push(query)
      return query.skip === 0
        ? { chats: [{ jid: 'denied@lid' }], hasMore: true }
        : { chats: [{ jid: 'allowed@lid' }], hasMore: false }
    },
    filterChatsToScope: (scope, chats) => chats.filter(c => scope.chatJids.includes(c.jid)),
  }).default
  const call = args => definition.handler(z.object(definition.inputSchema).parse(args))
  const first = await call({})
  assert.equal(first.count, 0)
  assert.equal(first.hasMore, true)
  assert.equal(first.nextPage, 2)
  const last = await call({ page: first.nextPage })
  assert.equal(last.chats[0].jid, 'allowed@lid')
  assert.equal(last.hasMore, false)
  assert.equal(last.nextPage, undefined)
  assert.deepEqual(JSON.parse(JSON.stringify(queries)), [{ take: 200, skip: 0, strict: true }, { take: 200, skip: 200, strict: true }])
  for (const page of [0, -1, 1.5, 100001]) assert.throws(() => z.object(definition.inputSchema).parse({ page }))
  assert.equal(queries.length, 2)
})

test('forum receipts cannot authorize a different topic or chat-wide action', async () => {
  const h = harness('read-unread-telegram-messages', { unreadMessages: async () => ({ messages: [{ messageId: 12 }], topicId: 5 }) })
  const page = await h.call({ chatId: '42', topicId: 5 })
  let written
  const w = harness('mark-telegram-read', { markRead: async (...args) => { written = args; return { verified: true, verifiedThroughId: args[1] } } })
  await assert.rejects(w.call({ chatId: '42', messageId: 12, topicId: 6, readReceipt: page.readReceipt }), /valid receipt/)
  await assert.rejects(w.call({ chatId: '42', messageId: 12, readReceipt: page.readReceipt }), /valid receipt/)
  await w.call({ chatId: '42', messageId: 12, topicId: 5, readReceipt: page.readReceipt })
  assert.deepEqual(written, ['42', 12, 5, false])
})


test('chat listing replaces stale badges with live server counts and scopes the request', async () => {
  let queried, read
  const h = harness('list-telegram-chats', { readStates: async ids => { read = ids; return [{ chatId: '42', unreadCount: 0, markedUnread: false, asOf: 'now' }] } }, {
    listTelegramChats: async (_, opts) => { queried = opts; return { chats: [{ chatId: '42', unreadCount: 99 }], hasMore: false } },
  })
  const page = await h.call({})
  assert.equal(queried.allowedChatIds.join(','), '42')
  assert.equal(read.join(','), '42')
  assert.equal(page.chats[0].unreadCount, 0)
  assert.equal(page.chats[0].unreadCountSource, 'telegram_live')
})
test('failed live listing never presents its stale snapshot as a current count', async () => {
  const h = harness('list-telegram-chats', { readStates: async () => { throw Error('offline') } }, {
    listTelegramChats: async () => ({ chats: [{ chatId: '42', unreadCount: 99 }], hasMore: false }),
  })
  const page = await h.call({})
  assert.equal(page.chats[0].unreadCount, undefined)
  assert.equal(page.chats[0].unreadCountSnapshot, 99)
  assert.equal(page.chats[0].unreadCountSource, 'unavailable')
})

test('per-message receipts permit a checked safe prefix without authorizing a later important message', async () => {
  const h = harness('read-unread-telegram-messages', { unreadMessages: async () => ({ messages: [{ messageId: 11 }, { messageId: 12 }, { messageId: 13 }], hasMore: false, topicId: 5 }) })
  const page = await h.call({ chatId: '42', topicId: 5 })
  const written = []
  const w = harness('mark-telegram-read', { markRead: async (...args) => { written.push(args); return { verified: true, verifiedThroughId: args[1] } } })
  const safeReceipt = page.messages[1].readReceipt
  await w.call({ chatId: '42', topicId: 5, messageId: 12, readReceipt: safeReceipt })
  assert.deepEqual(written, [['42', 12, 5, false]])
  await assert.rejects(w.call({ chatId: '42', topicId: 5, messageId: 13, readReceipt: safeReceipt }), /valid receipt/)
  await assert.rejects(w.call({ chatId: '42', topicId: 6, messageId: 12, readReceipt: safeReceipt }), /valid receipt/)
  assert.equal(page.readReceipt, page.messages[2].readReceipt)
})
test('empty unread pages never create a safe-prefix receipt', async () => {
  const h = harness('read-unread-telegram-messages', { unreadMessages: async () => ({ messages: [], hasMore: false }) })
  const page = await h.call({ chatId: '42' })
  assert.equal(page.readReceipt, undefined)
  assert.equal(page.messages.length, 0)
})

test('outgoing and service receipts paginate but cannot trigger a Telegram read mutation', async () => {
  const h = harness('read-unread-telegram-messages', { unreadMessages: async () => ({ messages: [{ messageId: 11, fromMe: false }, { messageId: 12, fromMe: true }, { messageId: 13, service: true }] }) })
  const page = await h.call({ chatId: '42' })
  let calls = 0
  const write = harness('mark-telegram-read', { markRead: async () => { calls++; return { verified: true, verifiedThroughId: 11 } } })
  for (const m of page.messages.slice(1)) await assert.rejects(write.call({ chatId: '42', messageId: m.messageId, readReceipt: m.readReceipt }), /valid receipt/)
  await write.call({ chatId: '42', messageId: 11, readReceipt: page.messages[0].readReceipt })
  assert.equal(calls, 1)
  await h.call({ chatId: '42', afterId: 13, readReceipt: page.readReceipt })
})

test('forum dialog-gap receipts cannot cross topic, ordinary dialog, token or newer boundary scopes', async () => {
  const h = harness('read-unread-telegram-messages', { unreadMessages: async () => ({ readScope: 'forum-dialog', messages: [{ messageId: 11, topicId: 5 }, { messageId: 12, topicId: 6 }], hasMore: false }) })
  const page = await h.call({ chatId: '42', forumDialog: true })
  const calls = []
  const w = harness('mark-telegram-read', { markRead: async (...args) => { calls.push(args); return { readScope: 'forum-dialog', verified: true, verifiedThroughId: args[1] } } })
  await assert.rejects(w.call({ chatId: '42', messageId: 11, readReceipt: page.messages[0].readReceipt }), /valid receipt/)
  await assert.rejects(w.call({ chatId: '42', topicId: 5, messageId: 11, readReceipt: page.messages[0].readReceipt }), /valid receipt/)
  await assert.rejects(w.call({ chatId: '42', forumDialog: true, messageId: 12, readReceipt: page.messages[0].readReceipt }), /valid receipt/)
  await assert.rejects(h.call({ chatId: '42', forumDialog: true, topicId: 5 }), /separate read scopes/)
  await w.call({ chatId: '42', forumDialog: true, messageId: 11, readReceipt: page.messages[0].readReceipt })
  assert.deepEqual(calls, [['42', 11, undefined, true]])
})


test('a success-looking bridge response without the exact verified boundary is never reported as success', async () => {
  const h = harness('read-unread-telegram-messages', { unreadMessages: async () => ({ messages: [{ messageId: 12 }], hasMore: false }) })
  const page = await h.call({ chatId: '42' })
  for (const result of [{ ok: true }, { verified: true, verifiedThroughId: 13 }]) {
    const w = harness('mark-telegram-read', { markRead: async () => result })
    await assert.rejects(w.call({ chatId: '42', messageId: 12, readReceipt: page.readReceipt }), e => e.statusCode === 502)
  }
})

test('queue review proofs are emitted only for nonforum windows and cannot mark or paginate', async () => {
  const h=harness('read-unread-telegram-messages',{unreadMessages:async()=>({forum:false,asOf:new Date().toISOString(),messages:[{messageId:12,fromMe:false}],hasMore:false})})
  const page=await h.call({chatId:'42'}), proof=page.messages[0].reviewReceipt
  assert.equal(typeof proof,'string')
  let mutations=0
  const w=harness('mark-telegram-read',{markRead:async()=>{mutations++;return{verified:true,verifiedThroughId:12}}})
  await assert.rejects(w.call({chatId:'42',messageId:12,readReceipt:proof}),/valid receipt/)
  await assert.rejects(h.call({chatId:'42',afterId:12,readReceipt:proof}),/Continuation requires/)
  assert.equal(mutations,0)
  const f=harness('read-unread-telegram-messages',{unreadMessages:async()=>({forum:true,readScope:'forum-dialog',asOf:new Date().toISOString(),messages:[{messageId:12,fromMe:false}],hasMore:false})})
  assert.equal((await f.call({chatId:'42',forumDialog:true})).messages[0].reviewReceipt,undefined)
})
