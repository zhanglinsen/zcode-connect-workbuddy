import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { autoCheckinEnabled, canClaim, runCheckin, setAutoCheckinEnabled } from '../src/checkin.ts'

const now = 1_800_000_000_000
const account = (id: string, expiresAtMs = now + 3_600_000) => ({
  id,
  credential: { accessToken: 't-' + id, refreshToken: '', expiresAtMs, domain: 'www.workbuddy.ai', uid: id, source: 'dsh-vault' },
  nickname: 'nick-' + id,
})

test('autoCheckinEnabled: file opt-in, env override, default off', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.test-checkin-'))
  const previous = process.env['WORKBUDDY_AUTO_CHECKIN']
  try {
    delete process.env['WORKBUDDY_AUTO_CHECKIN']
    assert.equal(await autoCheckinEnabled(dir), false)
    await setAutoCheckinEnabled(dir, true)
    assert.equal(await autoCheckinEnabled(dir), true)
    await setAutoCheckinEnabled(dir, false)
    assert.equal(await autoCheckinEnabled(dir), false)
    process.env['WORKBUDDY_AUTO_CHECKIN'] = '1'
    assert.equal(await autoCheckinEnabled(dir), true)
  } finally {
    if (previous === undefined) delete process.env['WORKBUDDY_AUTO_CHECKIN']
    else process.env['WORKBUDDY_AUTO_CHECKIN'] = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('canClaim requires active and not yet checked in', () => {
  assert.equal(canClaim(undefined), false)
  assert.equal(canClaim({ active: false, todayCheckedIn: false, streakDays: 0, dailyCredit: 25, todayCredit: 0, isStreakDay: false, nextStreakDay: 0, streakBonusDays: 0, streakBonusCredit: 0 }), false)
  assert.equal(canClaim({ active: true, todayCheckedIn: true, streakDays: 1, dailyCredit: 25, todayCredit: 25, isStreakDay: false, nextStreakDay: 0, streakBonusDays: 0, streakBonusCredit: 0 }), false)
  assert.equal(canClaim({ active: true, todayCheckedIn: false, streakDays: 0, dailyCredit: 25, todayCredit: 0, isStreakDay: false, nextStreakDay: 0, streakBonusDays: 0, streakBonusCredit: 0 }), true)
})

test('runCheckin: read-only status, idempotent claim, expired skipped, error isolated', async () => {
  const status = (active: boolean, todayCheckedIn: boolean) => ({
    active, todayCheckedIn, streakDays: 1, dailyCredit: 25, todayCredit: todayCheckedIn ? 25 : 0,
    isStreakDay: false, nextStreakDay: 0, streakBonusDays: 0, streakBonusCredit: 0,
  })
  const calls: string[] = []
  const client = {
    async fetchCheckinStatus(credential: any) {
      calls.push('status:' + credential.accessToken)
      if (credential.uid === 'bad') throw new Error('upstream down')
      return status(true, credential.uid !== 'todo')
    },
    async claimDailyCheckin(credential: any) {
      calls.push('claim:' + credential.accessToken)
      return { credit: 25, streakDays: 1, isStreakDay: false }
    },
  }
  const accounts = [account('done'), account('todo'), account('expired', now - 1000), account('bad')]
  const readOnly = await runCheckin(client, 'global', accounts, { claim: false, minSpacingMs: 0, nowMs: now })
  assert.deepEqual(readOnly.map(row => row.status), ['already', 'inactive', 'expired', 'error'])
  assert.equal(calls.filter(c => c.startsWith('claim:')).length, 0)

  calls.length = 0
  const claimed = await runCheckin(client, 'global', accounts, { claim: true, minSpacingMs: 0, nowMs: now })
  assert.deepEqual(claimed.map(row => row.status), ['already', 'claimed', 'expired', 'error'])
  assert.equal(claimed[1]?.credit, 25)
  assert.deepEqual(calls.filter(c => c.startsWith('claim:')), ['claim:t-todo'])
})
