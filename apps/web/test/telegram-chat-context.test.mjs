import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import { z } from 'zod'

function load(path, globals = {}, imports = {}) {
  const js = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  vm.runInNewContext(js, { exports, Date, console: { info() {} }, ...globals, require: name => {
    if (!(name in imports)) throw Error(`Unexpected import ${name}`)
    return imports[name]
  } })
  return exports
}
const shared = load('../shared/telegram-chat-context.ts', {}, { zod: { z } })
const policy = load('../server/utils/telegram-archive-policy.ts')
const error = e => Object.assign(Error(e.message), e)
function harness({ rows = [], ids = ['1', '2'], titles = {}, account = 'account-A', allowInsert = true } = {}) {
  const calls = []
  const sql = Object.assign((strings, ...values) => {
    if (!strings.raw) return strings
    const text = strings.join('?'); calls.push({ text, values })
    return Promise.resolve(/RETURNING revision/.test(text) ? allowInsert ? [{ revision: 1 }] : [] : rows)
  }, { json: value => value })
  const m = load('../server/utils/telegram-chat-context.ts', {
    createError: error, appDb: async () => sql,
    withTelegramChatGrants: async () => [],
    assertChatAllowed: (_, id) => { if (!ids.includes(id)) throw Error('denied') },
    telegramChat: async (_, id) => ({ chatId: id, title: titles[id] ?? 'Ordinary', type: 'private' }),
    telegramCredentialsForInstance: () => ({}), createTelegramBridge: () => ({ state: async () => ({ me: { id: account } }) }),
    useRuntimeConfig: () => ({}),
  }, { '#shared/telegram-chat-context': shared, './telegram-archive-policy': policy, './telegram-consent': { consentedTelegramChats: () => ids } })
  return { m, calls, auth: { kind: 'telegram', instance: { id: 'instance-A' }, telegram: { accountUserId: account }, scope: { allChats: false, chatJids: ids } } }
}
test('suggestions cannot become authority, send approval or automatic read permission', () => {
  const p = shared.suggestTelegramChatContext('Business Core Team')
  assert.equal(p.verification, 'suggested'); assert.equal(p.relationship, 'team'); assert.equal(p.userRole, '')
  const guide = shared.telegramContextGuidance({ ...p, readPolicy: 'routine-after-review' })
  assert.equal(guide.classification, 'suggested'); assert.equal(guide.needsReview, true); assert.equal(guide.readPolicy, 'review-first')
  assert.match(guide.rules.join(' '), /verify the current task/)
  assert.match(guide.rules.join(' '), /private chat or the core group/)
  assert.equal(shared.suggestTelegramChatContext('John'), undefined)
})
test('confirmed roles prioritize partners/work; stale profiles require renewed review', () => {
  const p = shared.telegramChatContextSchema.parse({ verification: 'confirmed', relationship: 'partner', readPolicy: 'routine-after-review' })
  assert.equal(shared.telegramContextGuidance(p).attention, 'important')
  assert.equal(shared.telegramContextGuidance(p, true).readPolicy, 'review-first')
  assert.equal(shared.telegramContextGuidance(p, true).needsReview, true)
  assert.equal(shared.telegramChatContextSchema.parse({ privateChatId: '' }).privateChatId, undefined)
  assert.throws(() => shared.telegramChatContextSchema.parse({ allChats: true }))
})
test('context queries are bound to instance/account and scoped IDs; Eve profiles never queried', async () => {
  const h = harness()
  const results = await h.m.telegramChatContexts(h.auth, [{ chatId: '1', title: 'Ordinary' }, { chatId: '99' }, { chatId: '2', title: 'Eve' }])
  assert.equal(results.has('99'), false); assert.equal(results.has('2'), false)
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].values[0], 'instance-A'); assert.equal(h.calls[0].values[1], 'account-A')
  assert.equal(h.calls[0].values[2].join(','), '1')
  await assert.rejects(h.m.telegramChatContextForRead(h.auth, '99'), /denied/)
})
test('out-of-scope or renamed Eve routing targets are redacted from allowed profiles', async () => {
  const profile = shared.telegramChatContextSchema.parse({ privateChatId: '99', coreGroupChatId: '2', relationship: 'team' })
  const h = harness({ rows: [{ chat_id: '1', profile, revision: 1, updated_at: new Date().toISOString() }], titles: { '2': 'Eve renamed' } })
  const c = (await h.m.telegramChatContexts(h.auth, [{ chatId: '1' }])).get('1')
  assert.equal(c.profile.privateChatId, undefined); assert.equal(c.profile.coreGroupChatId, undefined)
})
test('context writes reject missing consent and unsafe routing before writes', async () => {
  const h = harness({ titles: { '2': 'Eve' } })
  const instance = h.auth.instance
  await assert.rejects(h.m.saveManagedTelegramContext(instance, '99', {}, 0, 'owner'), /not currently approved/)
  await assert.rejects(h.m.saveManagedTelegramContext(instance, '1', { privateChatId: '99' }, 0, 'owner'), /Routing target/)
  await assert.rejects(h.m.saveManagedTelegramContext(instance, '1', { privateChatId: '2' }, 0, 'owner'), /excluded/)
  assert.equal(h.calls.length, 0)
})
test('simultaneous edits fail with conflict rather than overwrite; account bound on every write', async () => {
  const h = harness({ allowInsert: false })
  await assert.rejects(h.m.saveManagedTelegramContext(h.auth.instance, '1', {}, 3, 'owner'), e => e.statusCode === 409)
  assert.match(h.calls[0].text, /revision = /)
  assert(h.calls[0].values.includes('account-A'))
})
test('a successful save is reread from persistence without message sends or read mutations', async () => {
  const p = shared.telegramChatContextSchema.parse({ verification: 'confirmed', relationship: 'partner' })
  const h = harness({ rows: [{ chat_id: '1', profile: p, revision: 1 }] })
  const result = await h.m.saveManagedTelegramContext(h.auth.instance, '1', p, 0, 'owner')
  assert.equal(result.revision, 1); assert.equal(result.profile.relationship, 'partner')
  assert.match(h.calls[0].text, /ON CONFLICT DO NOTHING/)
  assert.equal(h.calls.length, 2)
})
test('normal and forum message reads both carry context; manager APIs enforce management before lookup', () => {
  for (const file of ['read-telegram-messages', 'read-unread-telegram-messages', 'get-telegram-read-status']) {
    assert.match(readFileSync(new URL(`../server/mcp/tools/telegram/${file}.ts`, import.meta.url), 'utf8'), /telegramChatContextForRead/)
  }
  for (const verb of ['get', 'put']) {
    const source = readFileSync(new URL(`../server/api/instances/[id]/chat-context/index.${verb}.ts`, import.meta.url), 'utf8')
    assert(source.indexOf('requireManagedInstanceOfKind') < source.indexOf('TelegramContext(instance'))
  }
})
test('no invisible leave is promised for basic groups or supergroups; no membership mutation', () => {
  for (const type of ['group', 'supergroup', 'channel']) {
    const result = shared.telegramLeaveVisibility(type)
    assert.equal(result.canLeaveSilently, false); assert.equal(result.actionTaken, 'none')
  }
  assert.match(shared.telegramLeaveVisibility('group').warning, /service message/)
})
