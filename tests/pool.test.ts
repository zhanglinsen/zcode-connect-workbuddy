import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  exclusionOf, pickAccount, rankPool,
  POOL_RATE_LIMIT_COOLDOWN_MS, POOL_CREDIT_COOLDOWN_MS,
} from '../src/pool.ts'
import { WorkBuddyPoolStore, probeOutcomeOf, PooledRegionStore } from '../src/pool-store.ts'
import { discoverDesktopAccounts } from '../src/auth.ts'

const HOUR = 60 * 60_000
const now = 1_700_000_000_000

function credential(uid: string, expiresAtMs = now + 10 * HOUR) {
  return {
    accessToken: 'at-' + uid, refreshToken: 'rt-' + uid, expiresAtMs,
    domain: 'www.codebuddy.cn', uid, source: 'desktop' as const,
  }
}

function account(id: string, expiresAtMs?: number) {
  return { id, credential: credential('uid-' + id, expiresAtMs) }
}

test('ranking: usable first, expiring credits first, richer first, total order by id', () => {
  const members = [
    { account: account('rich'), credits: { total: 500, expiringSoon: 0, readAtMs: now } },
    { account: account('risky'), credits: { total: 10, expiringSoon: 8, nearestExpiryMs: now + HOUR, readAtMs: now } },
    { account: account('broke'), probe: { outcome: 'out-of-credit' as const, atMs: now - HOUR } },
  ]
  const ranked = rankPool(members, now)
  // 可用在前；可用里快过期的积分先花；被排除的垫底
  assert.deepEqual(ranked.map(row => row.account.id), ['risky', 'rich', 'broke'])
  assert.equal(ranked[2].exclusion?.reason, 'probe-out-of-credit')
  // 全序：同分账号两次运行顺序一致（以 id 决胜）
  const tie = [
    { account: account('bbb'), credits: { total: 100, expiringSoon: 0, readAtMs: now } },
    { account: account('aaa'), credits: { total: 100, expiringSoon: 0, readAtMs: now } },
  ]
  assert.deepEqual(rankPool(tie, now).map(row => row.account.id), ['aaa', 'bbb'])
})

test('exclusions: cooldown windows expire; unprobed accounts stay usable', () => {
  const rateLimited: any = { outcome: 'rate-limited', atMs: now - POOL_RATE_LIMIT_COOLDOWN_MS - 1 }
  assert.equal(exclusionOf(rateLimited, now), undefined)
  const stillHot: any = { outcome: 'rate-limited', atMs: now - POOL_RATE_LIMIT_COOLDOWN_MS + 1000 }
  assert.equal(exclusionOf(stillHot, now)?.reason, 'probe-rate-limited')
  const credit: any = { outcome: 'out-of-credit', atMs: now - 1000 }
  assert.equal(exclusionOf(credit, now)?.reason, 'probe-out-of-credit')
  assert.equal(exclusionOf(undefined, now), undefined)
  assert.equal(POOL_CREDIT_COOLDOWN_MS, 24 * 60 * 60_000)
})

test('pickAccount: incumbent sticky on at-risk ties; excluded incumbent loses', () => {
  // 两个账号都在 3 天窗口内到期、额度相同：保持现任，避免随花销反复横跳
  const deadline = now + 2 * HOUR
  const atRisk = [
    { account: account('one'), credits: { total: 100, expiringSoon: 50, nearestExpiryMs: deadline, readAtMs: now } },
    { account: account('two'), credits: { total: 100, expiringSoon: 50, nearestExpiryMs: deadline, readAtMs: now } },
  ]
  assert.equal(pickAccount(atRisk, now, 'two')?.id, 'two')
  // 现任被限流冷却：立刻让位
  const limited = [
    { account: account('one'), probe: { outcome: 'rate-limited' as const, atMs: now - 1000 } },
    { account: account('two'), credits: { total: 100, expiringSoon: 0, readAtMs: now } },
  ]
  assert.equal(pickAccount(limited, now, 'one')?.id, 'two')
})

test('probeOutcomeOf: account-level kinds map, request-level kinds do not', () => {
  assert.equal(probeOutcomeOf('soft_rate'), 'rate-limited')
  assert.equal(probeOutcomeOf('hard_credit'), 'out-of-credit')
  assert.equal(probeOutcomeOf('session_dead'), 'credential-rejected')
  assert.equal(probeOutcomeOf('server'), 'server')
  // 400/404 是请求的问题，换号解决不了
  assert.equal(probeOutcomeOf('client'), undefined)
  assert.equal(probeOutcomeOf('not_found'), undefined)
})

test('pool store: probes and credits round-trip, no token fields in the file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-pool-'))
  const store = new WorkBuddyPoolStore(dir, 'cn')
  await store.recordProbe('fp-1', { outcome: 'rate-limited', atMs: now })
  await store.recordCredits('fp-1', { total: 320, expiringSoon: 20, nearestExpiryMs: now + HOUR })
  const fact = await store.fact('fp-1')
  assert.equal(fact.probe?.outcome, 'rate-limited')
  assert.equal(fact.credits?.total, 320)
  const text = await (await import('node:fs/promises')).readFile(store.file, 'utf8')
  assert.ok(!text.includes('accessToken') && !text.includes('rt-'), 'facts file must never carry tokens')
  // 重建实例读同一份事实
  const second = new WorkBuddyPoolStore(dir, 'cn')
  assert.equal((await second.fact('fp-1')).credits?.expiringSoon, 20)
})

test('discovery: plaintext uid/domain dedups accounts before any decrypt', async () => {
  const accounts = await discoverDesktopAccounts('cn', {
    listAuthFiles: async () => [
      { path: '/auth/workbuddy-desktop.info', mtimeMs: 200 },
      { path: '/auth/workbuddy-desktop.old.info', mtimeMs: 100 },
      { path: '/auth/workbuddy-desktop-ai.info', mtimeMs: 300 },
    ],
    readFileText: async (path: string) => {
      if (path.endsWith('desktop.info')) {
        return JSON.stringify({
          auth: { domain: 'www.codebuddy.cn', accessToken: { $wbEncrypted: 1, envelope: 'zzz' } },
          account: { uid: 'u-cn-1' },
        })
      }
      if (path.endsWith('desktop.old.info')) {
        return JSON.stringify({
          auth: { domain: 'www.codebuddy.cn', accessToken: 'plain-old-token' },
          account: { uid: 'u-cn-1' },
        })
      }
      return JSON.stringify({
        auth: { domain: 'www.workbuddy.ai', accessToken: 'global-token' },
        account: { uid: 'u-global-1' },
      })
    },
  })
  // 同一 uid 的两个文件去重成一个；global 区被过滤掉
  assert.equal(accounts.length, 1)
  assert.equal(accounts[0].credential.uid, 'u-cn-1')
})

test('pooled store: disabled mode behaves exactly like the plain store', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-pool-'))
  const plain = {
    resolve: async () => credential('u-current'),
    status: async () => ({ state: 'signed-in' }),
  }
  const client = { refreshToken: async () => ({ accessToken: 'x' }), fetchCredits: async () => ({ total: 0, accounts: [] }) }
  const pooled = new PooledRegionStore({ region: 'cn', stateDir: dir, current: plain, client, enabled: false })
  const resolved = await pooled.resolve()
  assert.equal(resolved.uid, 'u-current')
  assert.equal((await pooled.rotate(resolved, 'hard_credit')), undefined)
  assert.deepEqual(await pooled.status(), { state: 'signed-in' })
})

test('account-restricted probe excludes the account indefinitely (dsh #127)', () => {
  const probe = { outcome: 'account-restricted' as const, atMs: Date.now() }
  const exclusion = exclusionOf(probe, Date.now() + 400 * 24 * 3600 * 1000)
  assert.equal(exclusion?.reason, 'probe-account-restricted')
  assert.equal(exclusion?.untilMs, Number.POSITIVE_INFINITY)
})
