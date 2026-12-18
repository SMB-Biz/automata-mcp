import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import { z } from 'zod'
import * as blocks from '../server/utils/telegram-attachment-result.ts'
function harness({ denied=false, budget=500, mime='image/jpeg', fail='bad', preview=false }={}) {
 const exports={}, calls=[]
 const file={data:Buffer.from('original evidence'),mimeType:mime,fileName:'original.dat'}
 const source=readFileSync(new URL('../server/mcp/tools/whatsapp/download-whatsapp-media.ts',import.meta.url),'utf8')
 const js=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText
 vm.runInNewContext(js,{exports,Buffer,Set,JSON,defineKindTool:d=>d,require:n=>n==='zod'?{z}:n.endsWith('chat-jid')?{chatJidSchema:z.string()}:n.endsWith('telegram-media-preview')?{telegramMediaPreview:async()=>preview?[{kind:mime.startsWith('audio/')?'audio':'pdf-page',page:1,file:{data:mime.startsWith('audio/')?Buffer.alloc(40):Buffer.from('preview'),mimeType:mime.startsWith('audio/')?'audio/wav':'image/jpeg'}}]:[]}:blocks,
 useMcpAuth:()=>({kind:'whatsapp',instance:{id:'i'},tokenId:'t'}),assertWhatsappReviewChat:async()=>{if(denied)throw Error('denied')},createError:e=>Object.assign(Error(e.message),e),
 withMediaSlot:async(_i,work)=>{calls.push('slot');return work()},mediaInlineMaxBytes:()=>budget,mediaMaxBytes:()=>100,
 findWhatsappMedia:async(_a,_j,id)=>{calls.push(['lookup',id]);return{meta:{fileName:'original.dat'},id}},
 fetchWhatsappMedia:async(_a,t)=>{calls.push(['download',t.id]);if(t.id===fail)throw Object.assign(Error('secret URL'),{statusCode:404});return file},
 whatsappAttachmentContext:async()=>({caption:'untrusted caption',sender:'sender',timestamp:'2026-12-18T00:00:00Z'}),
 signMediaUrl:()=>undefined,httpStatusOf:e=>e.statusCode,
 })
 const tool=exports.default
 return{calls,tool,run:a=>tool.handler(z.object(tool.inputSchema).parse(a))}
}
const meta=r=>JSON.parse(r.content[0].text)
test('denied media fails before file lookup/download and opt-in remains explicit',async()=>{
 const h=harness({denied:true});assert.equal(h.tool.optIn,true);await assert.rejects(h.run({jid:'123@lid',messageId:'a'}));assert.equal(h.calls.length,0)
})
test('batch preserves original bytes/provenance, deduplicates and isolates unavailable media',async()=>{
 const h=harness(),r=await h.run({jid:'123@lid',messageIds:['a','bad','a','b']})
 assert.equal(h.calls.filter(c=>c==='slot').length,1)
 assert.deepEqual(meta(r).attachments.map(m=>m.messageId),['a','bad','b'])
 assert.equal(meta(r).attachments[0].caption,'untrusted caption');assert.equal(meta(r).attachments[0].sha256.length,64)
 assert.equal(meta(r).attachments[1].error.code,404);assert(!JSON.stringify(r).includes('secret URL'))
 assert.equal(Buffer.from(r.content.find(c=>c.type==='image').data,'base64').toString(),'original evidence')
})
test('preview-only PDF gives a real inline image with bounded page coverage and no original',async()=>{
 const r=await harness({mime:'application/pdf',preview:true}).run({jid:'123@lid',messageId:'a',includeOriginal:false})
 assert.equal(meta(r).attachments[0].previews[0].page,1);assert.equal(meta(r).attachments[0].originalIncluded,false)
 assert.equal(Buffer.from(r.content.find(c=>c.type==='image').data,'base64').toString(),'preview')
})
test('audio/document identity is WhatsApp and shared response budget never overflows',async()=>{
 const r=await harness({mime:'audio/ogg'}).run({jid:'123@lid',messageId:'a'})
 assert(r.content.some(c=>c.type==='audio'));assert(r.content.find(c=>c.type==='resource').resource.uri.startsWith('whatsapp-attachment:'))
 const small=await harness({budget:20}).run({jid:'123@lid',messageIds:['a','b']})
 assert(meta(small).inlineBytes<=20);assert.equal(meta(small).attachments[1].originalIncluded,false);assert(meta(small).attachments[1].originalOmitted)
})
test('ambiguous IDs and overlarge batches are refused',async()=>{
 const h=harness();await assert.rejects(h.run({jid:'123@lid',messageId:'a',messageIds:['a']}));assert.throws(()=>h.run({jid:'123@lid',messageIds:['a','b','c','d','e','f']}))
})

test('budget pressure preserves a downloadable WAV instead of dropping all audio',async()=>{
 const r=await harness({mime:'audio/ogg',preview:true,budget:60}).run({jid:'123@lid',messageId:'a',includeOriginal:false})
 assert.equal(meta(r).inlineBytes,40);assert(meta(r).attachments[0].nativeAudioOmitted)
 assert.equal(meta(r).attachments[0].previews.length,1)
 assert(r.content.some(c=>c.type==='resource'&&c.resource.mimeType==='audio/wav'));assert(!r.content.some(c=>c.type==='audio'))
})
