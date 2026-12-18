import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readFile, access, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import vm from 'node:vm'
import ts from 'typescript'

const require=createRequire(import.meta.url)
function fixture({deny=false,declared=4,integrity,bytes=Buffer.from('test')}={}) {
  let path
  let opens=0
  const source=readFileSync(new URL('../server/utils/telegram-media-spool.ts',import.meta.url),'utf8')
  const exports={}
  vm.runInNewContext(ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,
    {exports,require,Buffer,AbortSignal,requestAbortSignal:()=>undefined,createError:e=>Object.assign(Error(e.message),e),
      findTelegramMedia:async()=>{if(deny)throw Error('denied')},
      openTelegramMedia:async(_a,_c,_m,cap,_s,purpose)=>{opens++;assert.equal(cap,256*1024*1024);assert.equal(purpose,'analysis');return {meta:{mimeType:'video/mp4',size:declared,...(integrity&&{archiveSha256:integrity})},body:new ReadableStream({start(c){c.enqueue(bytes);c.close()}})}}})
  return {exports,opens:()=>opens,run:work=>exports.withTelegramAnalysisSource({},'42',1,async(s,m)=>{path=s.path;return work(s,m)}),path:()=>path}
}
test('spooled analysis verifies streamed bytes/hash, private permissions, and cleanup on success or callback failure',async()=>{
  const f=fixture()
  await f.run(async s=>{assert.equal((await readFile(s.path)).toString(),'test');assert.equal(s.sha256,createHash('sha256').update('test').digest('hex'));assert.equal((await stat(s.path)).mode&0o777,0o600)})
  await assert.rejects(access(f.path()))
  const failed=fixture()
  await assert.rejects(failed.run(async()=>{throw Error('analysis failed')}),/analysis failed/)
  await assert.rejects(access(failed.path()))
})
test('denied, oversized, truncated, over-declared and corrupt archived sources never reach analysis',async()=>{
  for(const options of [{deny:true},{declared:256*1024*1024+1},{declared:5},{declared:3},{integrity:'wrong'}]) {
    const f=fixture(options);let analyzed=false
    await assert.rejects(f.run(async()=>{analyzed=true}))
    assert.equal(analyzed,false)
    if(options.deny) assert.equal(f.opens(),0)
  }
})
