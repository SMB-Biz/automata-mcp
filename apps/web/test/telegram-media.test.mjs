import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import ts from 'typescript'
import { z } from 'zod'
import { telegramAttachmentBlocks, telegramAttachmentHash, telegramAttachmentByteCost } from '../server/utils/telegram-attachment-result.ts'

function harness({ deny = false, fail = 0, budget = 100, preview = false, voice = false } = {}) {
  const calls = []
  const file = { data: Buffer.from('actual bytes'), mimeType: voice ? 'audio/ogg' : preview ? 'video/mp4' : 'image/jpeg', fileName: 'evidence.jpg' }
  const source = readFileSync(new URL('../server/mcp/tools/telegram/download-telegram-media.ts', import.meta.url), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  const previewModule = { telegramMediaPreview: async () => [{ atSeconds: 2, file: { ...file, mimeType: voice ? 'audio/wav' : 'image/jpeg' }, ...(voice && { transcript: { text: 'actual speech transcript', engine: 'local test', language: 'en', warning: 'machine-generated' } }) }] }
  vm.runInNewContext(js, { exports, z, Set, JSON,
    require: name => name === 'zod' ? { z } : name.endsWith('telegram-media-preview') ? previewModule : name.endsWith('telegram-media-spool') ? {
      withTelegramAnalysisSource: async (_, chat, id, work) => { calls.push(['download',chat,id]); if(id===fail) throw Object.assign(Error('private internal URL'),{statusCode:404}); return work({...file,path:'/private-test-source',size:file.data.length,sha256:telegramAttachmentHash(file)}, {mimeType:file.mimeType,fileName:file.fileName,size:file.data.length}) },
      telegramAnalysisOriginal: async()=>file,
    } : { telegramAttachmentBlocks, telegramAttachmentHash, telegramAttachmentByteCost },
    defineKindTool: d => d,
    useMcpAuth: () => ({ kind: 'telegram', scope: {}, instance: { id: 'instance' }, tokenId: 'token' }),
    assertChatAllowed: () => { if (deny) throw Object.assign(Error('denied'), { statusCode: 403 }) },
    createError: e => Object.assign(Error(e.message), e),
    withMediaSlot: async (_, work) => { calls.push('slot'); return work() },
    mediaInlineMaxBytes: () => budget, telegramMediaMaxBytes: () => 100,
    findTelegramMedia: async (_, chat, id) => { calls.push(['scope', chat, id]); return 'photo' },
    telegramAttachmentContext: async (_, chatId, messageId) => ({ chatId, messageId, caption: 'untrusted caption', senderId: '7', author: 'test sender', timestamp: '2026-12-16T00:00:00Z' }),
    downloadTelegramMediaInSlot: async (_, chat, id) => { calls.push(['download', chat, id]); if (id === fail) throw Object.assign(Error('private internal URL'), { statusCode: 404 }); return { meta: { mimeType: file.mimeType, fileName: file.fileName, size: file.data.length }, file } },
    httpStatusOf: e => e.statusCode,
    signMediaUrl: () => undefined,
  })
  const tool = exports.default
  return { tool, calls, run: args => tool.handler(z.object(tool.inputSchema).parse(args)) }
}
const metadata = r => JSON.parse(r.content[0].text)
test('media opt-in stays explicit and out-of-scope fails before lookup or download', async () => {
  const h = harness({ deny: true }); assert.equal(h.tool.optIn, true)
  await assert.rejects(h.run({ chatId: '42', messageId: 1 }), /denied/)
  assert.deepEqual(h.calls, [])
})
test('single actual image carries provenance, hash and exact bytes', async () => {
  const r = await harness().run({ chatId: '42', messageId: 1 })
  const item = metadata(r).attachments[0]
  assert.equal(item.caption, 'untrusted caption'); assert.equal(item.author, 'test sender')
  assert.equal(item.sha256.length, 64); assert.equal(item.originalIncluded, true)
  assert.equal(Buffer.from(r.content.find(c => c.type === 'image').data, 'base64').toString(), 'actual bytes')
})
test('batch holds one slot, deduplicates IDs, preserves order and partial failures', async () => {
  const h = harness({ fail: 2 })
  const r = await h.run({ chatId: '42', messageIds: [1, 2, 1, 3] })
  assert.equal(h.calls.filter(c => c === 'slot').length, 1)
  assert.deepEqual(metadata(r).attachments.map(m => m.messageId), [1, 2, 3])
  assert.equal(metadata(r).attachments[1].error.status, 404)
  assert(!JSON.stringify(r).includes('private internal URL'))
})
test('response budget never silently includes omitted originals', async () => {
  const r = await harness({ budget: 15 }).run({ chatId: '42', messageIds: [1, 2] })
  assert(metadata(r).inlineBytes <= 15)
  assert.equal(metadata(r).attachments[1].originalIncluded, false)
  assert(metadata(r).attachments[1].originalOmitted)
})
test('video frames are actual native images with explicit sampled coverage', async () => {
  const r = await harness({ preview: true }).run({ chatId: '42', messageId: 1 })
  assert.equal(r.content.filter(c => c.type === 'image').length, 1)
  assert.equal(r.content.filter(c => c.type === 'resource').length, 1)
  assert.equal(metadata(r).attachments[0].previews[0].atSeconds, 2)
})
test('analysis-only previews omit originals without spending the inline budget on their bytes', async () => {
  const r = await harness({ preview: true, budget: 15 }).run({ chatId: '42', messageId: 1, includeOriginal: false })
  assert.equal(metadata(r).attachments[0].originalIncluded, false)
  assert.equal(r.content.filter(c => c.type === 'resource').length, 0)
  assert.equal(r.content.filter(c => c.type === 'image').length, 1)
  assert(metadata(r).inlineBytes <= 15)
})
test('audio is native audio; documents retain exact original bytes and unique identity', () => {
  const file = { data: Buffer.from('original'), mimeType: 'audio/wav' }
  assert.equal(telegramAttachmentBlocks(file, '42/1')[0].type, 'audio')
  assert.equal(telegramAttachmentBlocks(file, '42/1')[1].type, 'resource')
  assert.equal(telegramAttachmentByteCost(file), 2 * file.data.length)
  assert.equal(telegramAttachmentBlocks(file, '42/preview', false).length, 1)
  assert.equal(telegramAttachmentByteCost(file, false), file.data.length)
  const document = telegramAttachmentBlocks({ ...file, mimeType: 'application/pdf' }, '42/2')[0]
  assert.equal(document.type, 'resource'); assert.equal(Buffer.from(document.resource.blob, 'base64').toString(), 'original')
  assert.notEqual(document.resource.uri, telegramAttachmentBlocks({ ...file, mimeType: 'application/pdf' }, '42/3')[0].resource.uri)
})
test('voice transcript and original file survive a client omitting native audio blocks', async () => {
  const r = await harness({ voice: true }).run({ chatId: '42', messageId: 1 })
  const withoutAudio = r.content.filter(c => c.type !== 'audio')
  assert.equal(JSON.parse(withoutAudio[0].text).attachments[0].transcripts[0].text, 'actual speech transcript')
  assert.equal(Buffer.from(withoutAudio.find(c => c.type === 'resource').resource.blob, 'base64').toString(), 'actual bytes')
  assert.equal(metadata(r).inlineBytes, 48)
})
test('reject ambiguous IDs, oversized batch and unbounded preview options', async () => {
  const h = harness()
  for (const args of [{}, { messageId: 1, messageIds: [2] }]) await assert.rejects(h.run({ chatId: '42', ...args }), /exactly one/)
  for (const args of [{ messageIds: [1, 2, 3, 4, 5, 6] }, { messageId: 1, durationSeconds: 121 }, { messageId: 1, videoAtSeconds: [-1] }, { messageId: 1, language: 'en;curl' }]) await assert.rejects(async () => h.run({ chatId: '42', ...args }))
})

test('video/audio derivative survives clients dropping native audio, including a resource-only byte budget', async () => {
  const full=await harness({voice:true}).run({chatId:'42',messageId:1,includeOriginal:false})
  const retained=full.content.filter(c=>c.type!=='audio')
  const resource=retained.find(c=>c.type==='resource')
  assert(resource); assert.equal(resource.resource.mimeType,'audio/wav')
  assert.equal(Buffer.from(resource.resource.blob,'base64').toString(),'actual bytes')
  assert.equal(metadata(full).attachments[0].previews[0].downloadableAudio,true)
  const small=await harness({voice:true,budget:15}).run({chatId:'42',messageId:1,includeOriginal:false})
  assert.equal(small.content.filter(c=>c.type==='audio').length,0)
  assert.equal(small.content.filter(c=>c.type==='resource').length,1)
  assert.equal(metadata(small).inlineBytes,12)
  assert(metadata(small).attachments[0].nativeAudioOmitted)
})
