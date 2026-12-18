import { test } from 'node:test'
import assert from 'node:assert/strict'
import { boundedTelegramRead, telegramReadError } from '../src/read-deadline.ts'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
test('hanging read returns explicit unknown before HTTP deadline and cannot start duplicate work', async () => {
  const client = {}, pending = deferred(); let started = 0
  const work = () => { started++; return pending.promise }
  await assert.rejects(boundedTelegramRead(client, 'same', work, async () => {}, 10, 1000), e => e.status === 504 && e.code === 'telegram_read_timeout')
  await assert.rejects(boundedTelegramRead(client, 'same', work, async () => {}, 10, 1000), e => e.status === 429)
  assert.equal(started, 1)
  pending.resolve('late'); await delay(0)
  assert.equal(await boundedTelegramRead(client, 'same', async () => 'fresh', async () => {}, 100), 'fresh')
})
test('simultaneous identical reads coalesce, while different clients stay isolated', async () => {
  const client = {}, d = deferred(); let starts = 0
  const calls = [1, 2].map(() => boundedTelegramRead(client, 'x', () => { starts++; return d.promise }, async () => {}, 1000))
  d.resolve(42)
  assert.deepEqual(await Promise.all(calls), [42, 42]); assert.equal(starts, 1)
  assert.equal(await boundedTelegramRead({}, 'x', async () => 9, async () => {}), 9)
})
test('timed-out requests retain bounded capacity until their underlying work settles', async () => {
  const c = {}, ds = [1, 2, 3, 4].map(deferred)
  await Promise.all(ds.map((d, i) => assert.rejects(boundedTelegramRead(c, String(i), () => d.promise, async () => {}, 5, 1000))))
  await assert.rejects(boundedTelegramRead(c, 'fifth', async () => 0, async () => {}), e => e.code === 'telegram_read_busy')
  ds.forEach(d => d.resolve()); await delay(0)
  assert.equal(await boundedTelegramRead(c, 'new', async () => 1, async () => {}), 1)
})
test('stuck read watchdog invokes one existing reconnect without clearing a session', async () => {
  const c = {}, d = deferred(), recover = deferred(); let recoveries = 0
  const recovered = () => { recoveries++; return recover.promise }
  await assert.rejects(boundedTelegramRead(c, 'a', () => d.promise, recovered, 5, 20))
  await assert.rejects(boundedTelegramRead(c, 'b', () => d.promise, recovered, 5, 20))
  await delay(35); assert.equal(recoveries, 1)
  recover.resolve(); d.resolve(); await delay(0)
})
test('Telegram flood wait is returned with retry delay instead of hidden sleep or zero unread', () => {
  assert.throws(() => telegramReadError({ errorMessage: 'FLOOD_WAIT_37', seconds: 37 }), e => e.status === 429 && e.details.retryAfterSeconds === 37)
  assert.throws(() => telegramReadError({ errorMessage: 'FLOOD_WAIT_65' }), e => e.details.retryAfterSeconds === 65)
})
test('deadline abort stops further multi-step read work after an in-flight result', async () => {
  const d = deferred(); let second = false
  await assert.rejects(boundedTelegramRead({}, 'steps', async signal => { await d.promise; signal.throwIfAborted(); second = true }, async () => {}, 5, 1000))
  d.resolve(); await delay(0); assert.equal(second, false)
})

test('a flood wait blocks subsequent live reads rather than hammering another chat', async () => {
  const c = {}; let second = false
  await assert.rejects(boundedTelegramRead(c, 'first', async () => { throw { errorMessage: 'FLOOD_WAIT_60', seconds: 60 } }, async () => {}))
  await assert.rejects(boundedTelegramRead(c, 'second', async () => { second = true }, async () => {}), e => e.code === 'telegram_flood_wait' && e.details.retryAfterSeconds > 0)
  assert.equal(second, false)
})
