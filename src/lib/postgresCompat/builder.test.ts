import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { createPostgresServiceClient, setQueryRunnerForTests } from './builder.js'

type Call = { sql: string; params: unknown[] | undefined }
let calls: Call[] = []
let nextRows: Record<string, unknown>[] = []

const squish = (s: string) => s.replace(/\s+/g, ' ').trim()
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = () => createPostgresServiceClient() as any

describe('postgres adapter SQL', () => {
  beforeEach(() => {
    calls = []
    nextRows = [{ id: 'row-1', c: '3' }]
    setQueryRunnerForTests((async (sql: string, params?: unknown[]) => {
      calls.push({ sql: squish(sql), params })
      return { rows: nextRows, rowCount: nextRows.length }
    }) as never)
  })
  afterEach(() => setQueryRunnerForTests(null))

  it('plain select applies filter, order and limit as parameters', async () => {
    await db().from('users').select('id, email').eq('active', true).order('created_at', { ascending: false }).limit(5)
    assert.equal(calls[0]!.sql, 'SELECT id, email FROM users WHERE active = $1 ORDER BY created_at DESC LIMIT $2')
    assert.deepEqual(calls[0]!.params, [true, 5])
  })

  it('users+roles embed honours order, limit, offset and joins', async () => {
    await db().from('users').select('*, roles(*), organizations(name)').eq('active', true).order('created_at').limit(2)
    assert.match(calls[0]!.sql, /FROM users u INNER JOIN roles r .* INNER JOIN organizations o .* WHERE u\.active = \$1 ORDER BY u\.created_at ASC LIMIT \$2 OFFSET \$3$/)
    assert.deepEqual(calls[0]!.params, [true, 2, 0])
  })

  it('users+roles exact count uses the same joins and only filter params', async () => {
    const res = await db().from('users').select('*, roles(*), organizations(name)', { count: 'exact' }).eq('active', true).limit(2)
    const count = calls.find((c) => c.sql.startsWith('SELECT COUNT(*)'))!
    assert.match(count.sql, /FROM users u INNER JOIN roles r .* INNER JOIN organizations o .* WHERE u\.active = \$1$/)
    assert.deepEqual(count.params, [true])
    assert.equal(res.count, 3)
  })

  it('update without select does not return rows', async () => {
    const res = await db().from('users').update({ full_name: 'A' }).eq('id', 'u1')
    assert.equal(calls.length, 1)
    assert.equal(calls[0]!.sql, 'UPDATE users SET full_name = $1 WHERE id = $2')
    assert.equal(res.data, null)
  })

  it('update().select().single() returns the updated row via RETURNING id + re-select', async () => {
    const res = await db().from('users').update({ full_name: 'A' }).eq('id', 'u1').select('*, roles(*), organizations(name)').single()
    assert.equal(calls[0]!.sql, 'UPDATE users SET full_name = $1 WHERE id = $2 RETURNING id')
    assert.match(calls[1]!.sql, /WHERE u\.id = ANY\(\$1\)/)
    assert.deepEqual(calls[1]!.params, [['row-1']])
    assert.equal(res.error, null)
    assert.ok(res.data)
  })

  it('update().select() with no matching row yields null for maybeSingle and an error for single', async () => {
    nextRows = []
    const maybe = await db().from('users').update({ full_name: 'A' }).eq('id', 'nope').select('id').maybeSingle()
    assert.equal(maybe.data, null)
    assert.equal(maybe.error, null)
    const single = await db().from('users').update({ full_name: 'A' }).eq('id', 'nope').select('id').single()
    assert.equal(single.error?.code, 'PGRST116')
    assert.equal(calls.length, 2, 'no re-select when nothing was updated')
  })

  it('insert returns only requested columns', async () => {
    await db().from('t').insert({ a: 1 }).select('id').single()
    assert.equal(calls[0]!.sql, 'INSERT INTO t (a) VALUES ($1) RETURNING id')
  })

  it('order() rejects anything that is not a plain column name', () => {
    assert.throws(() => db().from('users').select('id').order('id; select 1'), /Invalid order column/)
    assert.throws(() => db().from('users').select('id').order('id desc'), /Invalid order column/)
  })

  it('not() supports only the "is" operator', () => {
    assert.throws(() => db().from('users').select('id').not('phone', 'eq', 1), /Unsupported not\(\) operator/)
    db().from('users').select('id').not('phone', 'is', null)
  })
})
