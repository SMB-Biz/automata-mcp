import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import ts from 'typescript'
import { pcmWaveDuration } from '../server/utils/telegram-audio-coverage.ts'

const available = !spawnSync('ffmpeg', ['-version']).error
const require = createRequire(import.meta.url)
const source = readFileSync(new URL('../server/utils/telegram-media-preview.ts', import.meta.url), 'utf8')
const exports = {}
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
  { exports, require: name => name === './telegram-audio-coverage' ? {pcmWaveDuration} : require(name), Buffer, AbortSignal, requestAbortSignal: () => undefined })
test('real video decoding returns both sampled frames and full requested audio, with distinct coverage', { skip: !available && !process.env.CI }, async () => {
  assert(available, 'CI must install ffmpeg for real audio/video regression coverage')
  const dir = await mkdtemp(join(tmpdir(), 'telegram-av-test-'))
  try {
    const path = join(dir, 'fixture.mp4')
    execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','testsrc=size=160x120:rate=5','-f','lavfi','-i','sine=frequency=440:sample_rate=16000','-t','2','-c:v','mpeg4','-threads','1','-c:a','aac','-y',path])
    const previews = await exports.telegramMediaPreview({ path, mimeType:'video/mp4',size:1,sha256:'test' }, { offsetSeconds:0.5,durationSeconds:1,transcribe:false })
    assert.equal(previews.filter(p=>p.kind==='video-frame').length,4)
    const audio = previews.find(p=>p.kind==='audio')
    assert(audio)
    assert.equal(audio.file.data.subarray(0,4).toString(),'RIFF')
    assert.equal(audio.atSeconds,0.5); assert.equal(audio.durationSeconds,1)
    assert(audio.file.data.length>30000)
    for(const frame of previews.filter(p=>p.kind==='video-frame')) {
      assert(frame.atSeconds>=0.5 && frame.atSeconds<1.5)
      assert.equal(frame.durationSeconds,undefined)
      assert.equal(frame.audioPresent,true)
    }
    assert((await readFile(path)).length>0, 'preview cleanup must not remove the owned source')
    const silent = join(dir,'silent.mp4')
    execFileSync('ffmpeg',['-v','error','-i',path,'-an','-c:v','copy','-y',silent])
    const noAudio=await exports.telegramMediaPreview({path:silent,mimeType:'video/mp4',size:1,sha256:'test'}, {offsetSeconds:0,durationSeconds:1,transcribe:false})
    assert.equal(noAudio.filter(p=>p.kind==='audio').length,0)
    assert(noAudio.every(p=>p.audioPresent===false))
    const shorter=join(dir,'shorter-audio.mp4')
    execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc=size=160x120:rate=5:duration=4','-f','lavfi','-i','sine=frequency=440:sample_rate=16000:duration=1','-c:v','mpeg4','-threads','1','-c:a','aac','-y',shorter])
    const short=await exports.telegramMediaPreview({path:shorter,mimeType:'video/mp4',size:1,sha256:'test'},{offsetSeconds:0,durationSeconds:4,transcribe:false})
    const actual=short.find(p=>p.kind==='audio')
    assert(actual.durationSeconds<1.2)
    assert(actual.sourceDurationSeconds>=4)
    assert.equal(actual.durationSeconds,pcmWaveDuration(actual.file.data))
  }
  finally { await rm(dir,{recursive:true,force:true}) }
})
