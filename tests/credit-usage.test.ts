import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractCreditCharge, readCreditUsage, recordCreditCharge, shanghaiDayKey } from '../src/credit-usage.ts'

test('extractCreditCharge reads finite non-negative usage.credit only', () => {
  assert.equal(extractCreditCharge({ credit: 0.42 }), 0.42)
  assert.equal(extractCreditCharge({ credit: 0 }), 0)
  assert.equal(extractCreditCharge({ credit: -1 }), undefined)
  assert.equal(extractCreditCharge({ credit: '0.5' }), undefined)
  assert.equal(extractCreditCharge({}), undefined)
  assert.equal(extractCreditCharge(undefined), undefined)
})

test('recordCreditCharge accumulates within an Asia/Shanghai day and resets on rollover', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-credit-usage-'))
  const day1Noon = Date.parse('2026-12-30T04:00:00.000Z') // 12:00 Shanghai
  await recordCreditCharge(dir, 'cn', 1.25, 'm1', day1Noon)
  await recordCreditCharge(dir, 'cn', 0, 'm2', day1Noon + 1000)
  const u = await readCreditUsage(dir, 'cn', day1Noon + 2000)
  assert.equal(u.todaySpent, 1.25)
  assert.equal(u.requests, 2)
  assert.equal(u.last?.model, 'm2')
  assert.equal(shanghaiDayKey(Date.parse('2026-12-30T16:30:00.000Z')), '2026-12-31')
  const nextDay = Date.parse('2026-12-30T16:05:00.000Z') // 00:05 Shanghai next day
  const rolled = await readCreditUsage(dir, 'cn', nextDay)
  assert.equal(rolled.todaySpent, 0)
  assert.equal(rolled.requests, 0)
  assert.equal(rolled.last?.credits, 0)
})
