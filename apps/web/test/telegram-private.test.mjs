import { test } from 'node:test'
import assert from 'node:assert/strict'
import { consentedTelegramChats } from '../server/utils/telegram-consent.ts'
import { issueTelegramReadReceipt, verifyTelegramReadReceipt } from '../server/utils/telegram-read-receipt.ts'

const record = { instanceId: 'instance', accountUserId: '123', chatId: '42', allParticipantsConsented: true,
  context: 'full-chat-history', evidenceRef: 'local consent record', validUntil: '2030-01-01T00:00:00Z' }
test('consent denies missing, expired, other-instance and withdrawn chat access', () => {
  assert.deepEqual(consentedTelegramChats('', 'instance', '123'), [])
  assert.deepEqual(consentedTelegramChats([record], 'other', '123'), [])
  assert.deepEqual(consentedTelegramChats([record], 'instance', '123', Date.parse('2031-01-01')), [])
  assert.deepEqual(consentedTelegramChats([record], 'instance', '123'), ['42'])
  assert.deepEqual(consentedTelegramChats([], 'instance', '123'), [])
  assert.deepEqual(consentedTelegramChats([record], 'instance', '999'), [])
})
test('malformed, vague or nonaffirmative consent fails closed', () => {
  for (const value of ['broken json', [{ ...record, allParticipantsConsented: false }], [{ ...record, evidenceRef: '' }], [{ ...record, context: 'some messages' }]]) {
    assert.throws(() => consentedTelegramChats(value, 'instance', '123'), /access denied/)
  }
})
test('bulk consent is an explicit snapshot bound to the paired account, with no new-chat access', () => {
  const { chatId, ...base } = record
  const snapshot = { ...base, chatIds: Array.from({ length: 4917 }, (_, i) => String(i + 1)) }
  const allowed = consentedTelegramChats([snapshot], 'instance', '123')
  assert.equal(allowed.length, 4917)
  assert.equal(allowed.includes('4918'), false)
  assert.deepEqual(consentedTelegramChats([snapshot], 'instance', '999'), [])
  assert.deepEqual(consentedTelegramChats([snapshot], 'instance', '123', Date.parse('2031-01-01')), [])
  for (const invalid of [{ ...base }, { ...record, chatIds: ['42'] }, { ...base, chatIds: [] }, { ...base, chatIds: ['*'] }]) {
    assert.throws(() => consentedTelegramChats([invalid], 'instance', '123'), /access denied/)
  }
})
test('read receipt binds exact boundary, token, chat and session secret', () => {
  const receipt = issueTelegramReadReceipt('secret', 'token', '42', 12, 1000)
  assert(verifyTelegramReadReceipt('secret', 'token', '42', 12, receipt, 1001))
  for (const [key, token, chat, boundary] of [['secret', 'token', '42', 13], ['secret', 'token', '43', 12], ['secret', 'other', '42', 12], ['another', 'token', '42', 12]]) {
    assert.equal(verifyTelegramReadReceipt(key, token, chat, boundary, receipt, 1001), false)
  }
})
test('expired and modified receipts cannot mark newer incoming messages read', () => {
  const receipt = issueTelegramReadReceipt('key', 'token', '42', 12, 1000)
  assert.equal(verifyTelegramReadReceipt('key', 'token', '42', 12, receipt, 901001), false)
  assert.equal(verifyTelegramReadReceipt('key', 'token', '42', 12, receipt + 'x', 1001), false)
  assert.equal(verifyTelegramReadReceipt('key', 'token', '42', 0, receipt, 1001), false)
})
