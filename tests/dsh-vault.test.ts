import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { dshHome, parseDshVaultDocument, rankDshVaultAccounts, readDshPoolMeta, readDshVaultAccounts } from '../src/dsh-vault.ts'

const vaultDoc = (accessToken: string, expiresAt: number, extra: Record<string, unknown> = {}) => JSON.stringify({
  version: 1,
  accountId: 'acc-1',
  owner: 'plugin',
  auth: {
    accessToken,
    refreshToken: 'refresh-' + accessToken,
    expiresAt,
    refreshExpiresAt: expiresAt + 86400,
    domain: 'www.codebuddy.cn',
  },
  account: { uid: 'u-1', nickname: 'Nick' },
  ...extra,
})

test('dsh home follows DSH_HOME then ~/.dsh', () => {
  assert.equal(dshHome({ home: 'C:\\Users\\u', env: {} }), 'C:\\Users\\u\\.dsh')
  assert.equal(dshHome({ home: 'C:\\Users\\u', env: { DSH_HOME: ' D:\\dsh ' } }), 'D:\\dsh')
})

test('parseDshVaultDocument reads the vault shape and rejects other versions', () => {
  const parsed = parseDshVaultDocument(vaultDoc('tok', 1_900_000_000))
  assert.equal(parsed?.credential.accessToken, 'tok')
  assert.equal(parsed?.credential.expiresAtMs, 1_900_000_000_000)
  assert.equal(parsed?.credential.source, 'dsh-vault')
  assert.equal(parsed?.credential.nickname, 'Nick')
  assert.equal(parsed?.owner, 'plugin')
  assert.equal(parseDshVaultDocument(JSON.stringify({ version: 2, auth: { accessToken: 'x', domain: 'www.codebuddy.cn' } })), undefined)
  assert.equal(parseDshVaultDocument('not json'), undefined)
})

test('readDshVaultAccounts filters by region and skips dotfiles', async () => {
  const root = await mkdtemp(join(process.cwd(), '.test-dsh-vault-'))
  try {
    const dir = join(root, '.dsh', 'workbuddy-vault', 'cn')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'acc-a.json'), vaultDoc('tok-a', 1_900_000_000))
    await writeFile(join(dir, 'acc-b.json'), JSON.stringify({
      version: 1, auth: { accessToken: 'tok-b', domain: 'www.workbuddy.ai', expiresAt: 1_900_000_000 }, account: { uid: 'u-2' },
    }))
    await writeFile(join(dir, '.dismissed.json'), JSON.stringify({ version: 1, accountIds: [] }))
    const accounts = await readDshVaultAccounts('cn', { home: root, env: {} })
    assert.deepEqual(accounts.map(a => a.id), ['acc-a'])
    assert.equal(accounts[0]?.credential.accessToken, 'tok-a')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('rankDshVaultAccounts prefers usable, rotation account, then credits', () => {
  const make = (id: string, expiresAtMs: number) => ({
    id,
    credential: {
      accessToken: 't', refreshToken: 'r', expiresAtMs, domain: 'www.codebuddy.cn', uid: 'u-' + id, source: 'dsh-vault' as const,
    },
  })
  const now = 1_800_000_000_000
  const ranked = rankDshVaultAccounts(
    [make('a', now + 60_000), make('b', now - 1000), make('c', now + 60_000)],
    { rotationAccountId: 'a', creditsById: { c: 999, a: 10 } },
    now,
  )
  // expired 'b' last; rotation 'a' before richer 'c'
  assert.deepEqual(ranked.map(a => a.id), ['a', 'c', 'b'])
})

test('readDshPoolMeta reads rotation and credits, tolerating absence', async () => {
  const root = await mkdtemp(join(process.cwd(), '.test-dsh-pool-'))
  try {
    await mkdir(join(root, '.dsh'), { recursive: true })
    await writeFile(join(root, '.dsh', '.workbuddy-pool.cn.json'), JSON.stringify({
      version: 1,
      rotation: { accountId: 'acc-x', atMs: 1 },
      credits: { 'acc-x': { credits: { total: 42 } }, 'acc-y': { credits: { total: 7 } } },
    }))
    const meta = await readDshPoolMeta('cn', { home: root, env: {} })
    assert.equal(meta.rotationAccountId, 'acc-x')
    assert.deepEqual(meta.creditsById, { 'acc-x': 42, 'acc-y': 7 })
    const missing = await readDshPoolMeta('global', { home: root, env: {} })
    assert.deepEqual(missing, { creditsById: {} })
  } finally { await rm(root, { recursive: true, force: true }) }
})
