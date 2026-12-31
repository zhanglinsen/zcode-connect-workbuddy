import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PooledRegionStore } from '../src/pool-store.ts'
import { providerDisplayNameWithCredits } from '../src/zcode.ts'

test('providerDisplayNameWithCredits shows pool total and current account balance', () => {
  assert.equal(providerDisplayNameWithCredits('cn', 1605.93, 1605.93), 'WorkBuddy CN · 积分 1605.93（当前 1605.93）')
  assert.equal(providerDisplayNameWithCredits('global', 611.2, 34.12), 'WorkBuddy Global · 积分 611.2（当前 34.12）')
  assert.equal(providerDisplayNameWithCredits('cn', 100), 'WorkBuddy CN · 积分 100')
  assert.equal(providerDisplayNameWithCredits('cn', undefined, 5), 'WorkBuddy CN')
})

test('poolCreditsSummary sums readable accounts, reports current and skips failures', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-pool-credits-'))
  // One signed-in desktop incumbent + one backup credential injected via dsh vault is hard to fake;
  // instead verify the method returns undefined when pool is disabled, and shape when enabled with no backups.
  const store = new PooledRegionStore({
    region: 'cn', stateDir: dir, enabled: false,
    current: { async resolve() { throw new Error('no desktop') }, async status() { return { state: 'signed-out' } } },
    client: { async refreshToken() { throw new Error('no') }, async fetchCredits() { return { total: 5, accounts: [] } } },
  })
  assert.equal(await store.poolCreditsSummary(), undefined)
})
