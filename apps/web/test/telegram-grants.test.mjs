import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import postgres from 'postgres'
import { z } from 'zod'
import * as policy from '../server/utils/telegram-archive-policy.ts'
import * as consent from '../server/utils/telegram-consent.ts'
import { APP_MIGRATIONS } from '../server/db/migrations.ts'

function load(file, globals) {
  const code = ts.transpileModule(readFileSync(new URL('../server/' + file, import.meta.url), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  vm.runInNewContext(code, { exports, ...globals, require: id => ({
    './telegram-archive-policy': policy, './telegram-consent': consent, zod: { z },
  })[id] })
  return exports
}
const base = Array.from({ length: 5000 }, (_, i) => String(i + 1))
const instance = { id: 'fixture', instance_id: 'session' }
const chat = { chatId: '-789', title: 'Example group', participantCount: 5 }
const globals = {
  appDb: async () => ({}),
  defineEventHandler: fn => fn, getRouterParam: () => instance.id,
  parseBody: async (body, schema) => schema.parse(body),
  createError: e => Error(String(e.statusCode)),
  telegramAutomationChatIds: async (_, ids) => ids,
  telegramChat: async () => chat,
  requireManagedInstanceOfKind: async () => ({ instance, actor: { role: 'admin', user: { id: 'operator' } } }),
  telegramGrantAccount: async () => ({ account: '21', baseline: base }),
  listTelegramChats: async () => ({ chats: [chat] }),
}
const endpoint = 'api/instances/[id]/telegram/access.post.ts'
const grant = { account: '21', id: chat.chatId, title: chat.title, members: 5, action: 'grant',
  allParticipantsConsented: true, evidence: 'fixture', until: '2090-01-01T00:00:00Z' }
test('admin decisions require evidence, current account, exact chat and affirmative consent', async () => {
  const handler = load(endpoint, globals).default
  for (const patch of [{ account: '99' }, { title: 'Changed' }, { members: 7 }, { until: '2000-01-01T00:00:00Z' }])
    await assert.rejects(handler({ ...grant, ...patch }), /409/)
  for (const patch of [{ evidence: '' }, { allParticipantsConsented: false }, { id: '*' }])
    await assert.rejects(handler({ ...grant, ...patch }), /invalid|small|expected/i)
  await assert.rejects(load(endpoint, { ...globals, requireManagedInstanceOfKind: async () => ({ instance, actor: { role: 'member' } }) }).default(grant), /403/)
  await assert.rejects(load(endpoint, { ...globals, telegramAutomationChatIds: async () => [] }).default(grant), /409/)
})
test('unavailable supplementary register cannot add or remove baseline ids', async () => {
  const m = load('utils/telegram-grants.ts', { ...globals, appDb: async () => { throw Error() } })
  assert.equal(await m.withTelegramChatGrants(instance, '21', base), base)
})
test('PostgreSQL discovery, grant, stale membership, expiry and revocation', { skip: !process.env.GRANT_TEST_DATABASE_URL }, async () => {
  const sql = postgres(process.env.GRANT_TEST_DATABASE_URL, { max: 2 })
  try {
    assert.equal((await sql`select current_database() as db`)[0].db, 'automata_grants_test')
    await sql.unsafe(`CREATE SCHEMA app; CREATE SCHEMA telegram;
      CREATE TABLE app.instances(id text PRIMARY KEY);
      CREATE TABLE app.users(id text PRIMARY KEY);
      INSERT INTO app.instances VALUES('fixture'); INSERT INTO app.users VALUES('operator');
      CREATE TABLE telegram.chats(session_id text, chat_id bigint, title text, participant_count integer, last_message_at timestamptz);
      INSERT INTO telegram.chats SELECT 'session', n, 'Old', 2, now() FROM generate_series(1,5000) n;
      INSERT INTO telegram.chats VALUES ('session',-789,'Example group',5,null),('another',-890,'Other',5,null);`)
    await sql.unsafe(APP_MIGRATIONS.find(m => m.name === '0041_telegram_chat_grants').sql)
    const env = { ...globals, appDb: async () => sql }
    const api = load(endpoint, env).default
    const mod = load('utils/telegram-grants.ts', env)
    const db = load('utils/telegram-db.ts', { escapeLike: s => s })
    const query = db.telegramPendingDirectory.toString().replace('await telegramDbFor(instance)', 'pool')
    const directory = vm.runInNewContext('(' + query + ')', { pool: { query: fn => fn(sql) }, guarded: (_, fn) => fn(),
      sessionIdOf: i => i.instance_id, escapeLike: s => s })
    const pending = await directory(instance, base, 0, '')
    assert.equal(pending.length, 1)
    assert.equal(pending[0].id, grant.id)
    await api(grant)
    const read = (account = '21') => mod.withTelegramChatGrants(instance, account, base)
    assert.deepEqual([...await read()], [...base, grant.id])
    assert.deepEqual([...await read('22')], base)
    assert.equal((await directory(instance, await read(), 0, '')).length, 0)
    chat.participantCount++
    assert.deepEqual([...await read()], base)
    chat.participantCount--
    await api({ action: 'revoke', account: '21', id: grant.id })
    assert.deepEqual([...await read()], base)
    await api(grant)
    await sql`UPDATE app.telegram_chat_grants SET valid_until = now() - interval '1 minute'`
    assert.deepEqual([...await read()], base)
  } finally { await sql.end() }
})
