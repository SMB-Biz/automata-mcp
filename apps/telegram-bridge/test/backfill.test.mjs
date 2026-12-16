import { test } from 'node:test'
import assert from 'node:assert/strict'
import { historyDays, historyLimit, insideHistory } from '../src/sync/backfill-policy.ts'
import { SessionSync } from '../src/sync/syncer.ts'
import { Api } from 'teleproto'

test('unlimited import includes messages older than 365 days and beyond 20k', () => {
  assert.equal(insideHistory(1, 0), true)
  assert.equal(insideHistory(1, 365), false)
  assert.equal(historyLimit(0, 20001), Infinity)
  assert.equal(historyDays(0, null), 0)
  assert.equal(historyDays(0, 90), 90)
  assert.equal(historyDays(365, 0), 365)
  assert.equal(historyDays(365, 90), 90)
})
test('unlimited history continues past count limit, persists old page, then reaches start', async () => {
  const sync = Object.create(SessionSync.prototype)
  sync.options = { days: 0, maxPerChat: 0, includeBroadcast: false }
  const pages = []
  sync.store = { recordBackfill: async (...a) => pages.push(a), stopBackfill: async () => assert.fail('unexpected cap') }
  const old = new Api.Message({ id: 4, peerId: new Api.PeerUser({ userId: 42n }), date: 1, message: 'old' })
  sync.history = async () => ({ messages: [old], ids: [4], entities: new Map() })
  let saved
  sync.saveMessages = async m => { saved = m }
  const chat = { chat_id: '42', access_hash: '1', backfill_cursor: '5', backfill_count: 20001, backfill_limit: null, type: 'private' }
  await sync.backfillPage(chat)
  assert.equal(saved.length, 1)
  assert.equal(pages[0][1].stopped, null)
  assert.equal(pages[0][1].cursor, 4)
  sync.history = async () => ({ messages: [], ids: [], entities: new Map() })
  await sync.backfillPage(chat)
  assert.equal(pages[1][1].stopped, 'start')
})
test('storage pressure and failed measurements pause before fetching Telegram history', async () => {
  for (const measure of [async () => 800000000, async () => { throw Error('unavailable') }]) {
    const sync = Object.create(SessionSync.prototype)
    sync.options = { maxStorageMb: 750, pageDelayMs: 0 }
    sync.client = { connected: true }
    sync.stopped = false
    sync.pausedUntil = 0
    sync.store = { nextBackfillChat: async () => ({}), storageBytes: async () => { sync.stopped = true; return measure() } }
    sync.backfillPage = async () => assert.fail('must not fetch')
    await sync.runBackfill()
    assert.equal(sync.storagePaused, true)
    assert.equal(sync.backfilling, false)
  }
})
