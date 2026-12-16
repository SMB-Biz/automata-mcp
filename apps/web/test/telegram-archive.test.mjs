import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import * as crypto from 'node:crypto'
import { archiveChatAllowed, archiveCanReserve } from '../server/utils/telegram-archive-policy.ts'

test('archive excludes Eve identities and unapproved chats before content access', () => {
  const scope = ['1', '2', '3', '-1003993837947', '8823726988']
  for (const title of ['Eve', 'Evee', 'EveAI', 'Eve - Operator', 'Mo / Eve', 'Evelyn']) assert.equal(archiveChatAllowed({ chatId: '1', title }, scope), false, title)
  assert.equal(archiveChatAllowed({ chatId: '-1003993837947', title: 'renamed' }, scope), false)
  assert.equal(archiveChatAllowed({ chatId: '8823726988', title: 'renamed' }, scope), false)
  assert.equal(archiveChatAllowed({ chatId: '9', title: 'ordinary' }, scope), false)
  assert.equal(archiveChatAllowed({ chatId: '2', title: 'Operator Development' }, scope), true)
  assert.equal(archiveChatAllowed({ chatId: '3', username: 'EveBot' }, scope), false)
})
test('archive budget includes reservations and cannot exceed the approved hard limit', () => {
  assert.equal(archiveCanReserve(9_999_999_999, 1, 10_000_000_000), true)
  assert.equal(archiveCanReserve(9_999_999_999, 2, 10_000_000_000), false)
  for (const args of [[-1, 1, 10], [0, 0, 10], [0, 1, 10_000_000_001], [0, Infinity, 10], [0, 1.5, 10]]) assert.equal(archiveCanReserve(...args), false)
})
function load(path, globals, imports) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  vm.runInNewContext(js, { exports, Buffer, URL, ...globals, require: name => imports[name] })
  return exports
}
test('S3 originals stay private and are verified after upload, with no credential or public URL response', async () => {
  const sent = []
  class Command { constructor(input) { this.input = input } }
  class Put extends Command {} class Head extends Command {}
  class S3Client { destroy() {} async send(c) { sent.push(c); return c instanceof Head ? { ContentLength: 3, Metadata: { sha256: 'digest' } } : {} } }
  const sdk = { S3Client, PutObjectCommand: Put, HeadObjectCommand: Head, GetObjectCommand: Command, HeadBucketCommand: Command }
  const m = load('../server/utils/telegram-archive-s3.ts', { useRuntimeConfig: () => ({ telegramArchiveEnabled: true, telegramArchiveEndpoint: 'https://t3.storageapi.dev', telegramArchiveBucket: 'private', telegramArchiveRegion: 'auto', telegramArchiveAccessKeyId: 'private-key', telegramArchiveSecretAccessKey: 'private-secret' }), createError: e => Object.assign(Error(e.message), e) }, { '@aws-sdk/client-s3': sdk })
  assert.equal(await m.putTelegramArchiveObject('opaque-key', Buffer.from('abc'), 'text/plain', 'digest'), undefined)
  assert.equal(sent[0].input.ACL, undefined)
  assert.equal(sent[0].input.Metadata.sha256, 'digest')
  assert.equal(sent[0].input.Body.toString(), 'abc')
  assert(sent[1] instanceof Head)
})
test('archive cache checks current consent scope and source version before serving bytes', async () => {
  let denied = true, queries = 0, opened = 0, currentVersion = 'v1'
  const meta = { editedAt: 'v1', size: 3, sha256: 'digest', mediaType: 'document', mimeType: 'text/plain' }
  const m = load('../server/utils/telegram-archive.ts', {
    assertChatAllowed: () => { if (denied) throw Error('denied') },
    appDb: async () => async () => { queries++; return [{ object_key: 'opaque-key', meta }] },
    telegramAttachmentContext: async () => ({ editedAt: currentVersion }),
    createError: e => Object.assign(Error(e.message), e),
  }, { 'node:crypto': crypto, './telegram-consent': {}, './telegram-archive-policy': { archiveChatAllowed, archiveCanReserve }, './telegram-attachment-result': {},
    './telegram-archive-s3': { telegramArchiveConfigured: () => true, getTelegramArchiveObject: async () => { opened++; return { ContentLength: 3, Metadata: { sha256: 'digest' }, Body: { transformToWebStream: () => 'actual-stream' } } } },
  })
  const auth = { instance: { id: 'instance' }, scope: {} }
  await assert.rejects(m.openTelegramArchivedMedia(auth, '42', 1, 10), /denied/)
  assert.equal(queries, 0); denied = false; currentVersion = 'v2'
  assert.equal(await m.openTelegramArchivedMedia(auth, '42', 1, 10), undefined); assert.equal(opened, 0)
  currentVersion = 'v1'
  await assert.rejects(m.openTelegramArchivedMedia(auth, '42', 1, 2), /budget/)
  const result = await m.openTelegramArchivedMedia(auth, '42', 1, 10)
  assert.equal(result.meta.source, 'private_archive'); assert.equal(result.body, 'actual-stream')
})
