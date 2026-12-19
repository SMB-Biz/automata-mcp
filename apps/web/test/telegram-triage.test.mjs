import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import * as crypto from 'node:crypto'
import * as receipts from '../server/utils/telegram-read-receipt.ts'

function load(globals = {}, policy = {}) {
  const source = readFileSync(new URL('../server/utils/telegram-triage.ts', import.meta.url), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  vm.runInNewContext(js, { exports, console, Buffer, ...globals, require: n => n === 'node:crypto' ? crypto : n === './telegram-read-receipt' ? receipts : policy })
  return exports
}
test('stable exact-ID scan covers every approved chat and wraps without recent-message reorder', () => {
  const m = load(), ids = Array.from({ length: 257 }, (_, i) => String(i)).sort()
  let offset = 0; const seen = []
  for (let i = 0; i < 3; i++) { const page = m.telegramScanWindow(ids, offset, 100); seen.push(...page.batch); offset = page.next }
  assert.equal(offset, 0); assert.deepEqual(seen, ids); assert.equal(new Set(seen).size, 257)
  assert.equal(m.telegramScanWindow(ids, 99999, 100).start, 0)
})
test('one live RPC replaces per-chat calls and never leaks bridge-injected IDs or false zeros', async () => {
  let calls = 0
  const m = load({ useTelegramBridge: () => ({ readStates: async ids => { calls++; assert.equal(ids.join(','), '1,2,3'); return [{ chatId: '1', unreadCount: 0, asOf: new Date().toISOString() }, { chatId: '2', error: 'offline' }, { chatId: '99', unreadCount: 5 }] } }) })
  const states = await m.telegramUnreadBatch(['1', '2', '3'])
  assert.equal(calls, 1); assert.equal(states.length, 3); assert.equal(states[0].unreadCount, 0)
  assert.equal(states[1].unreadCount, undefined); assert.equal(states[2].unreadCount, undefined)
  assert(states[1].error); assert(states[2].error)
})
test('failed batch preserves explicit retry delays and every ID as unknown', async () => {
  const m = load({ useTelegramBridge: () => ({ readStates: async () => { throw { data: { code: 'telegram_flood_wait', retryAfterSeconds: 42 } } } }) })
  const result = await m.telegramUnreadBatch(['1', '2'])
  assert(result.every(s => s.retryAfterSeconds === 42 && s.unreadCount === undefined))
})
test('consent and persistent Eve exclusions are intersected before any live RPC or content read', async () => {
  const m = load({ telegramArchiveChatDirectory: async () => [{ chatId: '1' }, { chatId: '2', title: 'renamed' }, { chatId: '3', title: 'Eve' }],
    appDb: async () => async () => [{ chat_id: '2' }] }, { archiveChatAllowed: (c, ids) => ids.includes(c.chatId) && c.title !== 'Eve' })
  assert.equal((await m.telegramAutomationChatIds({}, ['1', '2', '3'])).join(','), '1')
  const auth = readFileSync(new URL('../server/utils/mcp-auth.ts', import.meta.url), 'utf8')
  assert.match(auth, /chatJids: await telegramAutomationChatIds/)
})
test('durable checkpoint resumes after restart, respects lease and never advances before results persist', async () => {
  const calls = []; const ids = Array.from({ length: 150 }, (_, i) => String(i)).sort()
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify(['account', ids])).digest('hex')
  let busy = false, rowOffset = 100, bridgeIds
  const sql = Object.assign(async (parts, ...values) => {
    if (!parts.raw) return parts
    const q = parts.join('?'); calls.push({ q, values })
    if (q.includes('SELECT *, lease_until')) return [{ scope_hash: fingerprint, account_user_id: 'account', next_offset: rowOffset, busy }]
    if (q.includes('SELECT token_id')) return [{ token_id: 'token' }]
    if (q.includes('RETURNING next_offset')) { rowOffset = values[0]; return [{ next_offset: rowOffset, completed_sweeps: 1 }] }
    if (q.includes('SELECT count(*)')) return [{ observed: 150, unknown: 0, pending: 0 }]
    return []
  }, { begin: async work => work(sql) })
  const m = load({ appDb: async () => sql, createError: e => Object.assign(Error(e.message), e), useTelegramBridge: () => ({ readStates: async got => { bridgeIds = got; return got.map(chatId => ({ chatId, unreadCount: 0, asOf: new Date().toISOString() })) } }) })
  const auth = { kind: 'telegram', tokenId: 'token', telegram: { accountUserId: 'account' }, scope: { chatJids: ids } }
  const result = await m.continueTelegramTriageScan(auth, 100)
  assert.equal(bridgeIds.join(','), ids.slice(100).join(',')); assert.equal(result.coverage.nextOffset, 0)
  assert.equal(result.coverage.metadataSweepAttemptedComplete, true); assert.equal(result.coverage.allStatusesVerified, true)
  assert(calls.findIndex(c => c.q.includes('INSERT INTO app.telegram_triage_chats')) < calls.findIndex(c => c.q.includes('RETURNING next_offset')))
  busy = true
  await assert.rejects(m.continueTelegramTriageScan(auth, 100), e => e.statusCode === 409)
})


function pendingHarness(activity = [], prior = []) {
  const calls = []
  const sql = Object.assign(async (parts, ...values) => {
    if (!parts.raw) return parts
    const q = parts.join('?'); calls.push({ q, values })
    if (q.includes('SELECT chat_id, status_error')) return prior
    if (q.includes('WITH ranked')) return [{ chatId: '1', unreadCount: 3 }]
    if (q.includes('SELECT next_offset')) return [{ nextOffset: 200 }]
    if (q.includes('SELECT count(*)')) return [{ knownUnreadChats: 1, unknownStatusChats: 2000 }]
    return []
  }, { begin: async work => work(sql) })
  const auth = { kind: 'telegram', instance: {}, tokenId: 'token', telegram: { accountUserId: 'account' }, scope: { chatJids: ['1', '2'] } }
  const module = load({ appDb: async () => sql, telegramTriageActivity: async (_, ids) => { assert.equal(ids.join(','), '1,2'); return activity }, useTelegramBridge: () => { throw Error('Fast queue must not call Telegram') } })
  return { calls, auth, module }
}
test('fast content queue bypasses Telegram scan cooldown and reserves known-work capacity', async () => {
  const { module, auth, calls } = pendingHarness()
  const result = await module.pendingTelegramTriageWork(auth, 20)
  assert.equal(result.pendingOnly, true); assert.equal(result.workQueue[0].chatId, '1')
  const queue = calls.find(c => c.q.includes('WITH ranked'))
  assert(queue.q.includes('PARTITION BY')); assert(queue.q.includes('WHEN NOT actionable AND rank <= 2'))
  assert(queue.values.includes(10)); assert(queue.values.includes(8)); assert(queue.values.includes(20))
  assert.equal(result.queueCoverage.completeContentReview, false)
  assert.match(queue.q, /activity-discovery/)
  assert(!calls.some(c => c.q.includes('lease_until') || c.q.includes('next_offset =')))
  assert(calls.some(c => c.q.includes('pg_advisory_xact_lock')))
})
test('new synced activity is discovery only, exact-scope filtered, not a fabricated unread count', async () => {
  const activity = [{ chatId: '1', lastMessageAt: new Date('2026-12-18T12:00:00Z'), unreadCount: 0 }, { chatId: 'Eve', lastMessageAt: new Date(), unreadCount: 20 }]
  const { module, auth, calls } = pendingHarness(activity)
  await module.pendingTelegramTriageWork(auth, 20)
  const inserts = calls.filter(c => c.q.includes('INSERT INTO app.telegram_triage_chats'))
  assert.equal(inserts.length, 1); assert(inserts[0].values.includes('1'))
  assert(inserts[0].q.includes('NULL')); assert(inserts[0].q.includes('requires live unread verification'))
  assert(!inserts[0].values.includes('Eve'))
})
test('failed scan timestamps cannot hide new activity; a real later content fetch can', async () => {
  const item = { chatId: '1', lastMessageAt: new Date('2026-12-18T12:00:00Z'), unreadCount: 0 }
  const prior = [{ chat_id: '1', status_error: 'flood_wait', last_status_at: new Date('2026-12-18T11:59:00Z'), last_attempt_at: new Date('2026-12-18T11:59:30Z') }]
  const first = pendingHarness([item], prior)
  await first.module.pendingTelegramTriageWork(first.auth, 20)
  assert(first.calls.some(c => c.q.includes('INSERT INTO app.telegram_triage_chats')))
  prior[0].last_fetched_at = new Date('2026-12-18T12:02:00Z')
  const second = pendingHarness([item], prior)
  await second.module.pendingTelegramTriageWork(second.auth, 20)
  assert(!second.calls.some(c => c.q.includes('INSERT INTO app.telegram_triage_chats')))
})
test('fresh nonforum fetch saves a snapshot; topic-only count cannot clear aggregate unknown', async () => {
  const { module, auth, calls } = pendingHarness()
  const state = { asOf: '2026-12-18T12:00:00Z', unreadCount: 0, markedUnread: false }
  await module.recordTelegramTriageFetch(auth, '1', state)
  assert(calls.some(c => c.q.includes('INSERT INTO app.telegram_triage_chats')))
  calls.length = 0
  await module.recordTelegramTriageFetch(auth, '1', state, 680)
  assert(!calls.some(c => c.q.includes('INSERT INTO app.telegram_triage_chats')))
  await module.recordTelegramTriageFetch(auth, '1', { ...state, chatUnreadCount: 7 }, 680)
  assert(calls.some(c => c.q.includes('INSERT INTO app.telegram_triage_chats') && c.values.includes(7)))
})

test('failed snapshots preserve unread counts and timestamps, with scoped exponential retry metadata', async () => {
  const { module, auth, calls } = pendingHarness()
  await module.storeTelegramTriageStates(Object.assign(async(parts,...values) => { calls.push({q:parts.join('?'),values}); return [] }), auth,
    [{chatId:'1',error:'wait',errorCode:'telegram_flood_wait',retryAfterSeconds:27},{chatId:'Eve',unreadCount:0,asOf:new Date().toISOString()}], new Date().toISOString())
  assert.equal(calls.length,1)
  const conflict = calls[0].q.split('DO UPDATE SET')[1]
  assert(!conflict.includes('unread_count =')); assert(!conflict.includes('marked_unread ='))
  assert(!conflict.includes('last_status_at =')); assert(conflict.includes('next_retry_at'))
  assert(calls[0].values.includes(27))
})
test('fresh status snapshots are monotonic and clear retry errors without marking Telegram read', async () => {
  const { module, auth, calls } = pendingHarness()
  await module.recordTelegramTriageState(auth,{chatId:'1',unreadCount:0,markedUnread:false,asOf:new Date().toISOString()})
  const q = calls.find(c=>c.q.includes('INSERT INTO app.telegram_triage_chats')).q
  assert(q.includes('status_error = NULL')); assert(q.includes('failure_count = 0'))
  assert(q.includes('GREATEST(app.telegram_triage_chats.last_status_at'))
  assert(q.includes('last_attempt_at'))
})


test('reviewed holds require exact fetched proof, unchanged nonforum metadata, current scope and future due time', async () => {
  const now = Date.now(), asOf = new Date(now-1000).toISOString()
  const auth = {kind:'telegram',instance:{},tokenId:'token',telegram:{apiKey:'key',accountUserId:'account'},scope:{chatJids:['1','2']}}
  const h = {chatId:'1',throughId:10,readReceipt:receipts.issueTelegramReadReceipt('key:account','token','1',10,now,undefined,asOf)}
  let meta = [{chatId:'1',forum:false,topMessageId:10,changedAt:new Date(now-2000)}], metadataIds
  const sql = Object.assign(async parts => parts.raw ? [{chat_id:'1'}] : parts,{begin:async f=>f(sql)})
  const api = load({appDb:async()=>sql,telegramTriageHoldMetadata:async(_,ids)=>{metadataIds=ids;return meta}})
  assert.equal((await api.validatedTelegramReviewedHolds(auth,[h],now)).length,1)
  meta[0].topMessageId='10'
  assert.equal((await api.validatedTelegramReviewedHolds(auth,[h],now)).length,1)
  meta[0].topMessageId=11
  assert.equal((await api.validatedTelegramReviewedHolds(auth,[h],now)).length,0)
  meta[0].topMessageId=10;meta[0].changedAt=new Date(now)
  assert.equal((await api.validatedTelegramReviewedHolds(auth,[h],now)).length,0)
  meta[0].changedAt=new Date(now-2000);meta[0].forum=true
  assert.equal((await api.validatedTelegramReviewedHolds(auth,[h],now)).length,0)
  meta[0].forum=false
  assert.equal((await api.validatedTelegramReviewedHolds(auth,[{...h,dueAt:new Date(now-1).toISOString()}],now)).length,0)
  assert.equal((await api.validatedTelegramReviewedHolds(auth,[h],now+16*60000)).length,0)
  metadataIds=undefined
  assert.equal((await api.validatedTelegramReviewedHolds(auth,[{...h,chatId:'Eve'}],now)).length,0)
  assert.equal(metadataIds,undefined)
})

test('half-hour reviewed holds survive write-proof expiry but can never authorize a read', async () => {
  const now=Date.now(),asOf=new Date(now-1000).toISOString(),key='key:account'
  const auth={kind:'telegram',instance:{},tokenId:'token',telegram:{apiKey:'key',accountUserId:'account'},scope:{chatJids:['1']}}
  const proof=receipts.issueTelegramReviewReceipt(key,'token','1',10,asOf,now)
  const h={chatId:'1',throughId:10,readReceipt:proof}
  let meta=[{chatId:'1',forum:false,topMessageId:10,changedAt:new Date(now-2000)}]
  const sql=Object.assign(async parts=>parts.raw?[{chat_id:'1'}]:parts,{begin:async f=>f(sql)})
  const api=load({appDb:async()=>sql,telegramTriageHoldMetadata:async()=>meta})
  const later=now+30*60000
  assert.equal((await api.validatedTelegramReviewedHolds(auth,[h],later)).length,1)
  assert.equal(receipts.verifyTelegramReadReceipt(key,'token','1',10,proof,later),false)
  assert.equal(receipts.verifyTelegramReadReceipt(key,'token','1',10,proof,now,undefined,{requireMarkEligible:true}),false)
  for(const [token,chat,id] of [['other','1',10],['token','2',10],['token','1',11]]) assert.equal(receipts.verifyTelegramReviewReceipt(key,token,chat,id,proof,later),false)
  assert.equal((await api.validatedTelegramReviewedHolds(auth,[h],now+61*60000)).length,0)
  assert.equal((await api.validatedTelegramReviewedHolds(auth,[{...h,dueAt:new Date(now+20*60000).toISOString()}],later)).length,0)
  meta[0].topMessageId=11
  assert.equal((await api.validatedTelegramReviewedHolds(auth,[h],later)).length,0)
  meta[0].topMessageId=10;meta[0].changedAt=new Date(now+1)
  assert.equal((await api.validatedTelegramReviewedHolds(auth,[h],later)).length,0)
  meta[0].changedAt=new Date(now-2000);meta[0].forum=true
  assert.equal((await api.validatedTelegramReviewedHolds(auth,[h],later)).length,0)
})
