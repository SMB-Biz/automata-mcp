import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import { z } from 'zod'
function load(path, globals = {}, imports = {}) {
  const js = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  vm.runInNewContext(js, { exports, Date, Map, console: { info() {} }, ...globals, require: name => {
    if (!(name in imports)) throw Error(`Unexpected import ${name}`)
    return imports[name]
  } })
  return exports
}
const shared = load('../shared/telegram-chat-context.ts', {}, { zod: { z } })
const policy = load('../server/utils/telegram-archive-policy.ts')
const error = e => Object.assign(Error(e.message), e)
const input = { status: 'awaiting-owner', question: 'Is this a current partnership?', proposed: { business: 'Proposed', relationship: 'partner', userRole: 'Owner', summary: 'Bounded history proposal.' },
  evidence: [{ messageId: 19, note: 'Landing page names the business.' }], coverage: { hasMore: true, nextPage: 2, limitation: 'One bounded page, not full history.' } }
function harness({ confirmed = false, concurrent = false, sourceMissing = false, title = 'Work group' } = {}) {
  const calls = [], sources = []
  const original = shared.telegramChatContextSchema.parse({ verification: confirmed ? 'confirmed' : 'suggested', business: 'Owner label', relationship: 'unknown', priority: 'important', readPolicy: 'keep-unread' })
  let written
  const sql = Object.assign((strings, ...values) => {
    if (!strings.raw) return strings
    const text = strings.join('?'); calls.push({ text, values })
    if (/UPDATE/.test(text)) { written = values[0]; return Promise.resolve(concurrent ? [] : [{ revision: 2 }]) }
    return Promise.resolve([{ profile: original, revision: 1 }])
  }, { json: p => p })
  const m = load('../server/utils/telegram-context-review.ts', {
    createError: error, appDb: async () => sql,
    assertChatAllowed: (scope, id) => { if (!scope.chatJids.includes(id)) throw Error('denied') },
    telegramChat: async (_, id) => ({ chatId: id, title }),
    telegramAttachmentContext: async (_, id, messageId) => { sources.push([id, messageId]); return sourceMissing ? undefined : { timestamp: '2026-12-18T12:00:00.000Z' } },
    telegramChatContextForRead: async () => ({ profile: written, revision: 2 }),
  }, { '#shared/telegram-chat-context': shared, './telegram-archive-policy': policy })
  const auth = { kind: 'telegram', instance: { id: 'instance' }, telegram: { accountUserId: 'account' }, user: { id: 'owner' }, tokenId: 'test-token', scope: { allChats: false, chatJids: ['1', '2'] } }
  return { m, auth, calls, sources, original, get written() { return written } }
}
test('tentative history fills gaps but preserves saved facts, read policy, priority and authority', () => {
  const h = harness()
  const review = shared.telegramHistoryReviewSchema.parse({ ...input, reviewedAt: new Date().toISOString(), evidence: [{ ...input.evidence[0], timestamp: '2026-12-18T12:00:00.000Z' }] })
  const p = h.m.mergeTentativeTelegramReview(h.original, review)
  assert.equal(p.business, 'Owner label'); assert.equal(p.userRole, 'Owner'); assert.equal(p.relationship, 'partner')
  assert.equal(p.priority, 'important'); assert.equal(p.readPolicy, 'keep-unread'); assert.equal(p.verification, 'suggested')
  assert.equal(p.historyReview.coverage.hasMore, true); assert.equal(p.privateChatId, undefined)
  assert.throws(() => h.m.mergeTentativeTelegramReview({ ...h.original, verification: 'confirmed' }, review), /confirmed/)
  assert.throws(() => shared.telegramHistoryReviewSchema.parse({ ...review, proposed: { allChats: true } }))
})
test('save binds exact chat, account, revision and evidence; reread shows persisted tentative review', async () => {
  const h = harness(); const result = await h.m.saveTelegramContextReview(h.auth, '1', 1, input)
  assert.equal(result.revision, 2); assert.equal(result.chatContext.profile.verification, 'suggested')
  assert.equal(result.chatContext.profile.historyReview.evidence[0].timestamp, '2026-12-18T12:00:00.000Z')
  assert.deepEqual(h.sources, [['1', 19]])
  const update = h.calls.find(c => /UPDATE/.test(c.text)); assert.match(update.text, /account_user_id/); assert.match(update.text, /revision = /)
  assert(update.values.includes('instance')); assert(update.values.includes('account')); assert(update.values.includes('1'))
  assert(!h.calls.some(c => /telegram\.messages|DELETE|mcp_tokens/.test(c.text)))
})
test('out-of-scope, Eve and confirmed profiles refuse before evidence or writes', async () => {
  const h = harness(); await assert.rejects(h.m.saveTelegramContextReview(h.auth, '99', 1, input), /denied/); assert.equal(h.calls.length, 0)
  const eve = harness({ title: 'Eve renamed' }); await assert.rejects(eve.m.saveTelegramContextReview(eve.auth, '1', 1, input), /excluded/); assert.equal(eve.calls.length, 0)
  const confirmed = harness({ confirmed: true }); await assert.rejects(confirmed.m.saveTelegramContextReview(confirmed.auth, '1', 1, input), /confirmed/)
  assert.equal(confirmed.sources.length, 0); assert(!confirmed.calls.some(c => /UPDATE/.test(c.text)))
})
test('missing source evidence and concurrent profile edits never report success', async () => {
  const missing = harness({ sourceMissing: true }); await assert.rejects(missing.m.saveTelegramContextReview(missing.auth, '1', 1, input), /Evidence/)
  assert(!missing.calls.some(c => /UPDATE/.test(c.text)))
  const conflict = harness({ concurrent: true }); await assert.rejects(conflict.m.saveTelegramContextReview(conflict.auth, '1', 1, input), /concurrently/)
  const stale = harness(); await assert.rejects(stale.m.saveTelegramContextReview(stale.auth, '1', 3, input), /revision/); assert.equal(stale.sources.length, 0)
})
test('the save action is individually opt-in and rejects empty owner questions', async () => {
  const h = harness()
  const d = load('../server/mcp/tools/telegram/save-telegram-context-review.ts', {
    defineKindTool: d => d, createError: error, useMcpAuth: () => h.auth,
  }, { zod: { z }, '#shared/telegram-chat-context': shared, '~~/server/utils/telegram-context-review': h.m }).default
  assert.equal(d.optIn, true); assert.equal(d.annotations.readOnlyHint, false); assert.equal(d.annotations.openWorldHint, false)
  await assert.rejects(d.handler({ chatId: '1', expectedRevision: 1, ...input, question: '' }), /question/)
})
test('durable queue separates unreviewed, partial, questions and reviewed evidence without unread RPCs', async () => {
  const selections = []
  const rows = [{ chat_id: '1', review: null }, { chat_id: '2', review: { status: 'partial' } }, { chat_id: '3', review: { status: 'awaiting-owner' } }, { chat_id: '4', review: { status: 'evidence-reviewed' } }]
  const sql = (strings, ...values) => { if (!strings.raw) return strings; assert(values.includes('account')); return Promise.resolve(rows) }
  const m = load('../server/utils/telegram-context-review.ts', {
    createError: error, appDb: async () => sql,
    listTelegramChats: async (_, options) => { selections.push(options); return { chats: options.allowedChatIds.map(chatId => ({ chatId, title: chatId === '2' ? 'Eve' : 'Work', history: { complete: false } })), hasMore: false } },
    telegramChatContexts: async (_, chats) => new Map(chats.map(c => [c.chatId, { revision: 2 }])),
  }, { '#shared/telegram-chat-context': shared, './telegram-archive-policy': policy })
  const auth = { kind: 'telegram', instance: { id: 'instance' }, telegram: { accountUserId: 'account' }, scope: { allChats: false, chatJids: ['1', '2', '3', '4'] } }
  const review = await m.listTelegramContextReview(auth, 'review', 5)
  assert.equal(selections[0].allowedChatIds.join(','), '1,2'); assert.equal(review.chats.map(c => c.chatId).join(','), '1')
  assert.equal(review.counts.needsHistory, 1); assert.equal(review.counts.partial, 1); assert.equal(review.counts.awaitingOwner, 1); assert.equal(review.counts.evidenceReviewed, 1)
  const questions = await m.listTelegramContextReview(auth, 'questions', 5)
  assert.equal(questions.chats[0].chatId, '3'); assert.equal(questions.chats[0].chatContext.revision, 2)
  assert.equal('unreadCount' in review.chats[0], false)
})
