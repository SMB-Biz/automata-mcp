import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import * as crypto from 'node:crypto'
function load(path, globals = {}, imports = {}) {
  const exports = {}
  const js = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  vm.runInNewContext(js, { exports, Buffer, Date, Set, Map, JSON, console: { info() {}, warn() {} }, ...globals, require: n => imports[n] ?? (n === 'node:crypto' ? crypto : (() => { throw Error(n) })()) })
  return exports
}
const proof = load('../server/utils/whatsapp-read-proof.ts')
const engine = load('../../whatsapp-engine/bounded-read.ts')
const row = (id, extra = {}) => ({ key: { id, fromMe: false, remoteJid: '123@lid' }, messageTimestamp: 100, message: { conversation: id }, ...extra })
test('read proof binds token/account/chat/content, exact ordered prefix and expiry', () => {
  const rows = [row('a'), row('b')]
  const p = proof.issueWhatsappReadProof('key', 'token', 'instance', '123@lid', rows, 100)
  assert(proof.verifyWhatsappReadProof('key', 'token', 'instance', '123@lid', rows, p, 101))
  for (const values of [ ['key','other','instance','123@lid',rows], ['key','token','other','123@lid',rows], ['key','token','instance','456@lid',rows], ['key','token','instance','123@lid',[rows[1]]], ['key','token','instance','123@lid',[rows[1],rows[0]]], ['key','token','instance','123@lid',[row('a'),row('b',{message:{conversation:'edited'}})]] ]) {
    assert.equal(proof.verifyWhatsappReadProof(...values, p, 101), false)
  }
  assert.equal(proof.verifyWhatsappReadProof('key','token','instance','123@lid',rows,p,900101),false)
})
function harness(rows, failure) {
  const calls = [], newer = row('new')
  const deps = { prefix: async () => rows,
    read: async keys => { calls.push(['read', keys]); if (failure === 'read') throw Error('offline') },
    modify: async (last,jid) => { calls.push(['modify',last,jid]); if (failure === 'modify') throw Error('offline') },
    acknowledge: async (jid,ids) => calls.push(['ack',jid,ids]) }
  return { deps, calls, newer }
}
test('LID real read/app-state precede mirror, exact boundary leaves newer unchecked alone', async () => {
  const rows = [row('a'),row('b')], h=harness(rows)
  const result=await engine.boundedRead(rows.map(r=>r.key),engine.digest(rows),h.deps)
  assert.equal(result.boundedRead,true)
  assert.deepEqual(h.calls.map(c=>c[0]),['modify','read','ack'])
  assert.equal(h.calls[0][1].key.id,'b'); assert.equal(h.calls[0][1].messageTimestamp,100)
  assert(!JSON.stringify(h.calls).includes('"new"'))
})
test('rejects skipped, outgoing, mixed-chat, missing group participant and altered message before network action', async () => {
  const rows=[row('a')]
  for (const keys of [[row('b').key],[{...rows[0].key,fromMe:true}],[rows[0].key,{...row('b').key,remoteJid:'456@lid'}]]) {
    const h=harness(rows); await assert.rejects(engine.boundedRead(keys,engine.digest(rows),h.deps)); assert.equal(h.calls.length,0)
  }
  const group=[row('a',{key:{id:'a',remoteJid:'123@g.us',fromMe:false}})], h=harness(group)
  await assert.rejects(engine.boundedRead(group.map(r=>r.key),engine.digest(group),h.deps)); assert.equal(h.calls.length,0)
  const changed=harness([row('a',{message:{conversation:'edit'}})])
  await assert.rejects(engine.boundedRead(rows.map(r=>r.key),engine.digest(rows),changed.deps)); assert.equal(changed.calls.length,0)
})
test('network failures never mirror read or acknowledge success; retry already-read prefix refuses safely',async()=>{
  const rows=[row('a')]
  for(const failure of ['read','modify']) {const h=harness(rows,failure);await assert.rejects(engine.boundedRead(rows.map(r=>r.key),engine.digest(rows),h.deps));assert(!h.calls.some(c=>c[0]==='ack'))}
  const h=harness([]);await assert.rejects(engine.boundedRead(rows.map(r=>r.key),engine.digest(rows),h.deps));assert.equal(h.calls.length,0)
})
const fail = input => Object.assign(Error(input.message), input)
function webHarness({ name='Work', allowed=true, count=2, rows=[row('a'),row('b')], available=true, bounded=true }={}) {
  let contentReads=0,writes=0
  const auth={ kind:'whatsapp',tokenId:'token',instance:{id:'instance',name:'private',api_key:'key'},scope:{} }
  const mod=load('../server/utils/whatsapp-unread.ts',{
    assertChatAllowed:()=>{if(!allowed) throw fail({statusCode:403})},lidLinks:async()=>({}),expandChat:()=>({jids:['123@lid']}),chatLabels:async()=>new Map([['123@lid',name]]),
    createError:fail,evolutionClientForInstance:()=>async(path,options)=>{
      if(path.includes('readStatesBounded'))return {states:available?[{jid:'123@lid',unreadCount:count,markedUnread:false}]:[]}
      writes++;return {boundedRead:bounded}
    },whatsappUnreadRows:async()=>{contentReads++;return rows},shapeWhatsappRecords:async(_i,_j,records)=>({messages:records.map(r=>({id:r.key.id,text:r.message.conversation})),protocolMessagesExcluded:0}),
  },{'./whatsapp-read-proof':proof})
  return {mod,auth,counts:()=>({contentReads,writes})}
}
test('scope/Eve exclusions precede message retrieval and provider writes',async()=>{
  for(const cfg of [{allowed:false},{name:'Eve - Operator'},{name:'Mo’s Eve'},{name:'EveAI'}]) {
    const h=webHarness(cfg);await assert.rejects(h.mod.readWhatsappUnread(h.auth,'123@lid',50));assert.deepEqual(h.counts(),{contentReads:0,writes:0})
  }
})
test('unknown state and count mismatches fail closed; merely reading never writes',async()=>{
  for(const cfg of [{available:false},{count:3}]){const h=webHarness(cfg);await assert.rejects(h.mod.readWhatsappUnread(h.auth,'123@lid',50));assert.equal(h.counts().writes,0)}
  const h=webHarness(),page=await h.mod.readWhatsappUnread(h.auth,'123@lid',50)
  assert.equal(page.messages.length,2);assert(page.messages[0].readProof);assert.equal(h.counts().writes,0)
})
test('changed prefix or content invalidates marking proof without provider mutation',async()=>{
  const h=webHarness(),page=await h.mod.readWhatsappUnread(h.auth,'123@lid',50)
  await assert.rejects(h.mod.markWhatsappReviewed(h.auth,'123@lid',['b'],page.messages[1].readProof))
  assert.equal(h.counts().writes,0)
})

test('provider and web digest ignore JSON decoder key order, and receipts use canonical false direction',async()=>{
 const a=[row('a',{message:{b:2,a:{z:1,y:2}}})],b=[row('a',{message:{a:{y:2,z:1},b:2}})]
 assert.equal(proof.whatsappReadDigest(a),engine.digest(b))
 const rows=[row('a',{key:{id:'a',remoteJid:'123@lid'}})], h=harness(rows)
 await engine.boundedRead([{...rows[0].key,fromMe:false}],engine.digest(rows),h.deps)
 assert.equal(h.calls[1][1][0].fromMe,false);assert.equal(h.calls[0][1].key.fromMe,false)
})
test('provider errors identify the failed stage without a fake acknowledgement',async()=>{
 const rows=[row('a')],h=harness(rows,'modify')
 await assert.rejects(engine.boundedRead(rows.map(r=>r.key),engine.digest(rows),h.deps),/bounded_read_app_state_failed/)
 assert(!h.calls.some(c=>c[0]==='ack'))
})

test('metadata batch scopes and excludes before provider requests, rejects unrelated response IDs',async()=>{
 const h=webHarness()
 const r=await h.mod.whatsappReadStatesBatch(h.auth,['123@lid','123@lid'])
 assert.equal(r.states.length,1);assert.equal(r.states[0].jid,'123@lid');assert.equal(h.counts().contentReads,0);assert.equal(h.counts().writes,0)
 const other=await h.mod.whatsappReadStatesBatch(h.auth,['456@lid']);assert.equal(other.states.length,0);assert.equal(other.unknown.length,1);assert.equal(other.unknown[0].jid,'456@lid')
 const excluded=webHarness({name:'Eve'})
 const e=await excluded.mod.whatsappReadStatesBatch(excluded.auth,['123@lid'])
 assert.equal(e.states.length,0);assert.equal(e.unknown.length,0);assert.equal(e.excludedCount,1)
 assert.deepEqual(excluded.counts(),{contentReads:0,writes:0})
})

test('targeted app-state diagnostics redact opaque keys and never serialize error payloads',()=>{
 const logs=[], forwarded=[]
 const base={warn:(...args)=>forwarded.push(args),child(){return this}}
 const mod=load('../../whatsapp-engine/app-state-log.ts',{console:{warn:s=>logs.push(JSON.parse(s))}})
 const logger=mod.helpfulStateLogger(base)
 logger.warn({name:'regular_low',attempts:2,err:{message:'failed to find key ABCDEFGHIJKLMNOPQRSTUVWXYZ123456 to decode patch',data:{secret:'DO_NOT_LOG_THIS'},output:{statusCode:409}}},'app-state page failed')
 assert.equal(logs.length,1);assert.equal(logs[0].collection,'regular_low');assert(!JSON.stringify(logs).includes('DO_NOT_LOG_THIS'));assert(!JSON.stringify(logs).includes('ABCDEFGHIJKLMNOPQRSTUVWXYZ123456'))
 logger.warn({x:1},'unrelated');assert.equal(forwarded.length,1)
})

test('broken app-state aborts before sending any read receipt or mirroring a database status',async()=>{
 const rows=[row('a')], h=harness(rows,'modify')
 await assert.rejects(engine.boundedRead(rows.map(r=>r.key),engine.digest(rows),h.deps),/bounded_read_app_state_failed/)
 assert.deepEqual(h.calls.map(c=>c[0]),['modify'])
})
