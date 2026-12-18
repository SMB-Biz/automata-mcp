import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import postgres from 'postgres'
import * as crypto from 'node:crypto'
import * as receipts from '../server/utils/telegram-read-receipt.ts'

function load(file, globals = {}) {
  const source = readFileSync(new URL(file, import.meta.url), 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  vm.runInNewContext(code, { exports, console, Buffer, require: n => n === 'node:crypto' ? crypto : n === './telegram-read-receipt' ? receipts : {}, ...globals })
  return exports
}

test('real PostgreSQL migration, status retry, stale-result races and topic isolation', { skip: !process.env.TRIAGE_TEST_DATABASE_URL }, async () => {
  const sql = postgres(process.env.TRIAGE_TEST_DATABASE_URL, { max: 4 })
  try {
    // Never run fixture setup against a production or otherwise named database.
    const [db] = await sql`SELECT current_database() AS name`
    assert.equal(db.name, 'automata_triage_test')
    await sql`CREATE SCHEMA app`
    await sql`CREATE TABLE app.mcp_tokens(id text PRIMARY KEY)`
    const migrations = load('../server/db/migrations.ts').APP_MIGRATIONS
    for (const name of ['0039_telegram_triage_checkpoints', '0040_telegram_status_retry_health']) {
      const migration = migrations.find(m => m.name === name)
      assert(migration, name)
      await sql.unsafe(migration.sql)
    }
    await sql`INSERT INTO app.mcp_tokens(id) VALUES('token')`
    const auth = { kind: 'telegram', tokenId: 'token', telegram: { accountUserId: 'account', apiKey: 'key' }, scope: { chatJids: ['1','2'] } }
    let rpcCalls=0
    const api = load('../server/utils/telegram-triage.ts', { appDb: async () => sql, useTelegramBridge:()=>({readStates:async ids=>{rpcCalls++; return ids.map(chatId=>({chatId,unreadCount:0,markedUnread:false,asOf:new Date().toISOString()}))}}) })
    const base = Date.now() - 10000
    const at = offset => new Date(base + offset).toISOString()
    const save = (states, offset) => sql.begin(tx => api.storeTelegramTriageStates(tx, auth, states, at(offset)))
    await save([{ chatId:'1', unreadCount:7, markedUnread:true, asOf:at(0), topMessageId:100 }], 0)
    await save([{ chatId:'1', error:'rate limit', errorCode:'telegram_flood_wait', retryAfterSeconds:27 }], 1000)
    let [row] = await sql`SELECT * FROM app.telegram_triage_chats WHERE chat_id='1'`
    assert.equal(row.unread_count, 7); assert.equal(row.marked_unread, true)
    assert.equal(row.last_status_at.toISOString(), at(0)); assert.equal(row.failure_count, 1)
    assert(row.next_retry_at.getTime() > Date.now())
    // A delayed success started before the newer failure must not clear its uncertainty.
    await save([{ chatId:'1', unreadCount:0, markedUnread:false, asOf:at(500) }], 500)
    ;[row] = await sql`SELECT * FROM app.telegram_triage_chats WHERE chat_id='1'`
    assert.equal(row.unread_count, 7); assert.equal(row.status_error, 'telegram_flood_wait')
    await api.recordTelegramTriageState(auth, { chatId:'1', unreadCount:0, markedUnread:false, asOf:at(2000) })
    ;[row] = await sql`SELECT * FROM app.telegram_triage_chats WHERE chat_id='1'`
    assert.equal(row.unread_count, 0); assert.equal(row.status_error, null); assert.equal(row.failure_count, 0)
    // Independent races converge to the newest successful snapshot.
    await Promise.all([
      save([{chatId:'1',unreadCount:1,markedUnread:false,asOf:at(3000)}],3000),
      save([{chatId:'1',unreadCount:5,markedUnread:false,asOf:at(4000)}],4000),
    ])
    ;[row] = await sql`SELECT * FROM app.telegram_triage_chats WHERE chat_id='1'`
    assert.equal(row.unread_count, 5)
    // Topic count zero is not aggregate count zero. Explicit aggregate 9 can repair it.
    await api.recordTelegramTriageState(auth, {chatId:'1',unreadCount:0,markedUnread:false,asOf:at(5000)}, 680)
    ;[row] = await sql`SELECT * FROM app.telegram_triage_chats WHERE chat_id='1'`; assert.equal(row.unread_count,5)
    await api.recordTelegramTriageState(auth, {chatId:'1',unreadCount:0,chatUnreadCount:9,markedUnread:false,asOf:at(6000)}, 680)
    ;[row] = await sql`SELECT * FROM app.telegram_triage_chats WHERE chat_id='1'`; assert.equal(row.unread_count,9)
    await save([{chatId:'Eve',unreadCount:0,markedUnread:false,asOf:at(7000)}],7000)
    assert.equal((await sql`SELECT * FROM app.telegram_triage_chats WHERE chat_id='Eve'`).length,0)
    await save([{chatId:'2',error:'no current dialog',errorCode:'dialog_unavailable'}],7000)
    ;[row] = await sql`SELECT * FROM app.telegram_triage_chats WHERE chat_id='2'`
    assert.equal(row.unread_count,null); assert(row.next_retry_at.getTime() > Date.now()+23*3600000)
    await sql`INSERT INTO app.telegram_triage_scans(token_id,account_user_id,scope_hash) VALUES('token','account','scope')`
    const notDue = await api.retryTelegramTriageStatuses(auth,100)
    assert.equal(notDue.attempted,0);assert.equal(rpcCalls,0)
    await sql`UPDATE app.telegram_triage_chats SET next_retry_at='epoch' WHERE chat_id='2'`
    const repaired = await api.retryTelegramTriageStatuses(auth,100)
    assert.equal(repaired.attempted,1);assert.equal(repaired.repaired,1);assert.equal(rpcCalls,1)
    const paced = await api.retryTelegramTriageStatuses(auth,100)
    assert.equal(paced.attempted,0);assert.equal(rpcCalls,1)
    // PostgreSQL bigint fields arrive as strings with this driver's defaults.
    const snapshotAt = new Date().toISOString()
    const realMetadata = await sql`SELECT '1' AS "chatId", false AS forum, 10::bigint AS "topMessageId", now()-interval '1 minute' AS "changedAt"`
    assert.equal(typeof realMetadata[0].topMessageId,'string')
    const holdApi = load('../server/utils/telegram-triage.ts',{appDb:async()=>sql,telegramTriageHoldMetadata:async()=>realMetadata})
    const proof = receipts.issueTelegramReadReceipt('key:account','token','1',10,Date.now(),undefined,snapshotAt)
    assert.equal((await holdApi.validatedTelegramReviewedHolds(auth,[{chatId:'1',throughId:10,readReceipt:proof}])).length,1)
  }
  finally { await sql.end() }
})
