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


test('real PostgreSQL status refresh does not masquerade as a content edit for reviewed holds', {skip:!process.env.TRIAGE_TEST_DATABASE_URL},async()=>{
  const sql=postgres(process.env.TRIAGE_TEST_DATABASE_URL,{max:1})
  try {
    assert.equal((await sql`SELECT current_database() AS name`)[0].name,'automata_triage_test')
    await sql`CREATE SCHEMA telegram`
    await sql`CREATE TABLE telegram.chats(session_id text,chat_id bigint,is_forum boolean,top_message_id bigint,last_message_at timestamptz,updated_at timestamptz)`
    await sql`CREATE TABLE telegram.messages(session_id text,chat_id bigint,edit_date timestamptz,deleted_at timestamptz)`
    const old=new Date(Date.now()-3600000)
    await sql`INSERT INTO telegram.chats VALUES('account',1,false,10,${old},${old}),('other',1,false,99,now(),now()),('account',9,false,99,now(),now())`
    await sql`INSERT INTO telegram.messages VALUES('account',1,NULL,NULL),('other',1,now(),NULL),('account',9,now(),NULL)`
    const api=load('../server/utils/telegram-db.ts')
    const get=()=>api.telegramReviewedHoldMetadataQuery(sql,'account',['1'])
    let rows=await get();assert.equal(rows.length,1);assert.equal(rows[0].topMessageId,'10');assert.equal(rows[0].changedAt.getTime(),old.getTime())
    await sql`UPDATE telegram.chats SET updated_at=now() WHERE session_id='account' AND chat_id=1`
    rows=await get();assert.equal(rows[0].changedAt.getTime(),old.getTime())
    const edited=new Date(Date.now()-5000)
    await sql`UPDATE telegram.messages SET edit_date=${edited} WHERE session_id='account' AND chat_id=1`
    assert.equal((await get())[0].changedAt.getTime(),edited.getTime())
    const deleted=new Date()
    await sql`UPDATE telegram.messages SET deleted_at=${deleted} WHERE session_id='account' AND chat_id=1`
    assert.equal((await get())[0].changedAt.getTime(),deleted.getTime())
    await sql`UPDATE telegram.chats SET top_message_id=11 WHERE session_id='account' AND chat_id=1`
    assert.equal((await get())[0].topMessageId,'11')
    assert.equal((await api.telegramReviewedHoldMetadataQuery(sql,'account',[])).length,0)
  }finally{await sql.end()}
})


test('real queue reserves discovery capacity under a large unchanged unread backlog and rotates all candidates', {skip:!process.env.TRIAGE_TEST_DATABASE_URL},async()=>{
  const sql=postgres(process.env.TRIAGE_TEST_DATABASE_URL,{max:1})
  try {
    assert.equal((await sql`SELECT current_database() AS name`)[0].name,'automata_triage_test')
    await sql`INSERT INTO app.mcp_tokens(id) VALUES('rotation-token')`
    const ids=[]
    for(let i=0;i<60;i++){
      const id=String(1000+i);ids.push(id)
      await sql`INSERT INTO app.telegram_triage_chats(token_id,account_user_id,chat_id,unread_count,last_status_at) VALUES('rotation-token','account',${id},3,now())`
    }
    const discovered=Array.from({length:14},(_,i)=>String(2000+i));ids.push(...discovered)
    for(const id of discovered) await sql`INSERT INTO app.telegram_triage_chats(token_id,account_user_id,chat_id,status_error,last_status_at)
      VALUES('rotation-token','account',${id},'Synced activity requires live unread verification.','epoch')`
    await sql`INSERT INTO app.telegram_triage_chats(token_id,account_user_id,chat_id,status_error,last_status_at,next_retry_at)
      VALUES('rotation-token','account','3000','timeout','epoch','epoch'),
      ('rotation-token','account','3001','timeout','epoch',now()+interval '1 hour'),
      ('rotation-token','other','2999','Synced activity requires live unread verification.','epoch','epoch'),
      ('rotation-token','account','Eve','Synced activity requires live unread verification.','epoch','epoch')`
    ids.push('3000','3001')
    const auth={kind:'telegram',tokenId:'rotation-token',telegram:{accountUserId:'account'},scope:{chatJids:ids}}
    const api=load('../server/utils/telegram-triage.ts')
    const first=await sql.begin(tx=>api.offerTelegramTriageWork(tx,auth,20))
    assert.equal(first.length,20)
    assert.equal(first.filter(r=>r.workKind==='activity-discovery').length,10)
    assert(first.some(r=>r.workKind==='known-unread'))
    assert(first.some(r=>r.chatId==='3000'))
    assert(!first.some(r=>['3001','2999','Eve'].includes(r.chatId)))
    const second=await sql.begin(tx=>api.offerTelegramTriageWork(tx,auth,20))
    const seen=new Set([...first,...second].filter(r=>r.workKind==='activity-discovery').map(r=>r.chatId))
    assert(discovered.every(id=>seen.has(id)))
    const counts=await sql`SELECT unread_count FROM app.telegram_triage_chats WHERE token_id='rotation-token' AND unread_count IS NOT NULL`
    assert(counts.every(r=>r.unread_count===3))
  }finally{await sql.end()}
})
