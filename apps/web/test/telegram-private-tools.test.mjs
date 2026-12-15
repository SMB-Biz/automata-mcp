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
function harness(name, bridge = {}) {
  const auth = { kind: 'telegram', tokenId: 'token', telegram: { apiKey: 'test-key' },
    scope: { allChats: false, chatJids: ['42'], allTools: true, toolNames: [] } }
  const definition = load(`../server/mcp/tools/telegram/${name}.ts`, {
    defineKindTool: d => d, useMcpAuth: () => auth, useTelegramBridge: () => bridge,
    assertChatAllowed: scopeModule.assertChatAllowed, scopedTelegramChatIds: s => s.chatJids,
    createError, relayBridgeError: error => { throw error },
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
  const h = harness('list-unread-telegram-chats', { readState: async id => { seen.push(id); throw Error('offline') } })
  const page = await h.call({})
  assert.equal(seen.join(','), '42')
  assert.equal(page.chats.length, 0)
  assert.equal(page.errors.length, 1)
})
test('receipt permits exact returned message boundary, never newer messages', async () => {
  let marked
  const h = harness('read-unread-telegram-messages', { unreadMessages: async () => ({ messages: [{ messageId: 12 }], hasMore: true }) })
  const page = await h.call({ chatId: '42' })
  const write = harness('mark-telegram-read', { markRead: async (_, id) => { marked = id; return { ok: true } } })
  await assert.rejects(write.call({ chatId: '42', messageId: 13, readReceipt: page.readReceipt }), /valid receipt/)
  assert.equal(marked, undefined)
  await write.call({ chatId: '42', messageId: 12, readReceipt: page.readReceipt })
  assert.equal(marked, 12)
  await assert.rejects(h.call({ chatId: '42', afterId: 14 }), /previous page receipt/)
})
