import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { defaultDesktopAuthCandidates, parseWorkBuddyAuth, RegionCredentialStore } from '../src/auth.ts'

function desktop(uid: string, domain: string, expiresAt = Date.now() + 3_600_000, enterpriseId?: string): string {
  return JSON.stringify({ auth: { accessToken: `access-${uid}`, refreshToken: `refresh-${uid}`, expiresAt, domain }, account: { uid, ...(enterpriseId === undefined ? {} : { enterpriseId }) } })
}

async function fixture(): Promise<{ root: string, auth: string, state: string }> {
  // Keep test state under the project so it also works in sandboxed Windows CI.
  const root = await mkdtemp(join(process.cwd(), '.test-workbuddy-auth-'))
  return { root, auth: join(root, 'desktop.info'), state: join(root, 'state') }
}

test('parses nested desktop credentials and normalizes second expiry', () => {
  const value = parseWorkBuddyAuth(JSON.stringify({ auth: { accessToken: 'a', refreshToken: 'r', expiresAt: 1_792_128_236, domain: 'www.workbuddy.ai' }, account: { uid: 'u' } }))
  assert.equal(value?.expiresAtMs, 1_792_128_236_000)
  assert.equal(value?.uid, 'u')
  assert.equal(value?.source, 'desktop')
})

test('keeps CN and global cache files separate', async () => {
  const f = await fixture()
  try {
    await writeFile(f.auth, desktop('cn-user', 'www.codebuddy.cn', Date.now() - 1))
    const cn = new RegionCredentialStore({ region: 'cn', desktopPath: f.auth, stateDir: f.state, refresh: async () => ({ accessToken: 'cn-new', expiresInSec: 3600 }) })
    await assert.doesNotReject(() => cn.resolve())
    await writeFile(f.auth, desktop('global-user', 'www.workbuddy.ai', Date.now() - 1))
    const global = new RegionCredentialStore({ region: 'global', desktopPath: f.auth, stateDir: f.state, refresh: async () => ({ accessToken: 'global-new', expiresInSec: 3600 }) })
    await assert.doesNotReject(() => global.resolve())
    assert.notEqual(cn.cacheFile(), global.cacheFile())
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('desktop uid/domain invalidates a cache created for another account', async () => {
  const f = await fixture()
  try {
    await writeFile(f.auth, desktop('alice', 'www.codebuddy.cn', Date.now() - 1))
    const store = new RegionCredentialStore({ region: 'cn', desktopPath: f.auth, stateDir: f.state, refresh: async credential => ({ accessToken: `${credential.uid}-new`, expiresInSec: 3600 }) })
    assert.equal((await store.resolve()).accessToken, 'alice-new')
    await writeFile(f.auth, desktop('bob', 'www.codebuddy.cn'))
    assert.equal((await store.current())?.accessToken, 'access-bob')
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('desktop enterprise invalidates a cache created for a different tenant', async () => {
  const f = await fixture()
  try {
    await writeFile(f.auth, desktop('alice', 'www.codebuddy.cn', Date.now() - 1, 'tenant-a'))
    const store = new RegionCredentialStore({ region: 'cn', desktopPath: f.auth, stateDir: f.state, refresh: async () => ({ accessToken: 'tenant-a-new', expiresInSec: 3600 }) })
    await store.resolve()
    await writeFile(f.auth, desktop('alice', 'www.codebuddy.cn', Date.now() + 3_600_000, 'tenant-b'))
    assert.equal((await store.current())?.accessToken, 'access-alice')
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('desktop logout disables a persisted cache immediately', async () => {
  const f = await fixture()
  try {
    await writeFile(f.auth, desktop('alice', 'www.codebuddy.cn', Date.now() - 1))
    const store = new RegionCredentialStore({ region: 'cn', desktopPath: f.auth, stateDir: f.state, refresh: async () => ({ accessToken: 'new', expiresInSec: 3600 }) })
    await store.resolve()
    await rm(f.auth)
    assert.equal(await store.current(), undefined)
    await assert.rejects(() => store.resolve(), /no matching signed-in desktop account/)
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('a fresher desktop login supersedes the cached credential (re-login is not shadowed)', async () => {
  const f = await fixture()
  try {
    const expired = Date.now() - 1000
    await writeFile(f.auth, desktop('alice', 'www.codebuddy.cn', expired))
    const store = new RegionCredentialStore({ region: 'cn', desktopPath: f.auth, stateDir: f.state, refresh: async () => ({ accessToken: 'refreshed-old', expiresInSec: 3600 }) })
    // First resolve caches the refreshed (old-session) token with expiry now+1h.
    assert.equal((await store.resolve()).accessToken, 'refreshed-old')
    const cachedExpiry = Date.now() + 3_600_000
    // The user re-logs in in the desktop app: the desktop file is rewritten with
    // a newer token whose plaintext expiry is LATER than the stale cache's.
    const fresh = JSON.stringify({
      auth: { accessToken: 'relogin-fresh', refreshToken: 'relogin-refresh', expiresAt: cachedExpiry + 3_600_000, domain: 'www.codebuddy.cn' },
      account: { uid: 'alice' },
    })
    await writeFile(f.auth, fresh)
    // The stale cache must not shadow the fresh desktop credential.
    const current = await store.current()
    assert.equal(current?.accessToken, 'relogin-fresh')
    // ...and the cache file is rewritten to the fresh credential, so later
    // reads stay on it rather than on the pre-relogin token.
    const saved = JSON.parse(await readFile(store.cacheFile(), 'utf8')) as { credential: { accessToken: string } }
    assert.equal(saved.credential.accessToken, 'relogin-fresh')
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('refresh cache stays private and desktop auth is never modified', async () => {
  const f = await fixture()
  try {
    const original = desktop('alice', 'www.codebuddy.cn', Date.now() - 1)
    await writeFile(f.auth, original)
    const store = new RegionCredentialStore({ region: 'cn', desktopPath: f.auth, stateDir: f.state, refresh: async () => ({ accessToken: 'new', refreshToken: 'new-refresh', expiresInSec: 3600 }) })
    await store.resolve()
    assert.equal(await readFile(f.auth, 'utf8'), original)
    const saved = JSON.parse(await readFile(store.cacheFile(), 'utf8')) as { credential: { accessToken: string } }
    assert.equal(saved.credential.accessToken, 'new')
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

function deferred<T>(): { promise: Promise<T>, resolve(value: T): void } {
  let settle: (value: T) => void = () => {}
  return { promise: new Promise<T>(resolve => { settle = resolve }), resolve: settle }
}

test('account switch during refresh discards the old result and resolves the new desktop account', async () => {
  const f = await fixture()
  try {
    const gate = deferred<{ accessToken: string, expiresInSec: number }>()
    const started = deferred<void>()
    await writeFile(f.auth, desktop('alice', 'www.codebuddy.cn', Date.now() - 1))
    const store = new RegionCredentialStore({ region: 'cn', desktopPath: f.auth, stateDir: f.state, refresh: async () => { started.resolve(); return gate.promise } })
    const pending = store.resolve()
    await started.promise
    await writeFile(f.auth, desktop('bob', 'www.codebuddy.cn'))
    gate.resolve({ accessToken: 'alice-refreshed', expiresInSec: 3600 })
    assert.equal((await pending).accessToken, 'access-bob')
    // The warm cache may persist the *new* account, but alice's refreshed
    // token must never reach disk under bob's identity.
    const cached = await readFile(store.cacheFile(), 'utf8').catch(() => undefined)
    if (cached !== undefined) {
      assert.equal(cached.includes('alice-refreshed'), false)
      assert.equal(
        (JSON.parse(cached) as { credential: { accessToken: string } }).credential.accessToken,
        'access-bob',
      )
    }
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('logout during refresh rejects and never returns the stale credential', async () => {
  const f = await fixture()
  try {
    const gate = deferred<{ accessToken: string, expiresInSec: number }>()
    const started = deferred<void>()
    await writeFile(f.auth, desktop('alice', 'www.codebuddy.cn', Date.now() - 1))
    const store = new RegionCredentialStore({ region: 'cn', desktopPath: f.auth, stateDir: f.state, refresh: async () => { started.resolve(); return gate.promise } })
    const pending = store.resolve()
    await started.promise
    await rm(f.auth)
    gate.resolve({ accessToken: 'alice-refreshed', expiresInSec: 3600 })
    await assert.rejects(() => pending, /no matching signed-in desktop account/)
    await assert.rejects(() => readFile(store.cacheFile(), 'utf8'), { code: 'ENOENT' })
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('macOS probes the live ~/.workbuddy/auth directory before the legacy Application Support copy', () => {
  const out = defaultDesktopAuthCandidates('cn', { platform: 'darwin', home: '/Users/u', env: {} })
  assert.equal(out[0], '/Users/u/.workbuddy/auth/workbuddy-desktop.info')
  assert.ok(out.some(p => p.includes('Library/Application Support')), 'legacy copy stays as fallback')
  const global = defaultDesktopAuthCandidates('global', { platform: 'darwin', home: '/Users/u', env: {} })
  assert.equal(global[0], '/Users/u/.workbuddy/auth/workbuddy-desktop-ai.info')
})

test('Windows probes the live ~/.workbuddy/auth directory (5.13+ migration) before AppData', () => {
  const out = defaultDesktopAuthCandidates('cn', { platform: 'win32', home: 'C:\\Users\\u', env: {} })
  assert.equal(out[0], 'C:\\Users\\u\\.workbuddy\\auth\\workbuddy-desktop.info')
  assert.ok(out.some(p => p.includes('AppData')), 'legacy AppData copies stay as fallback')
  const global = defaultDesktopAuthCandidates('global', { platform: 'win32', home: 'C:\\Users\\u', env: {} })
  assert.equal(global[0], 'C:\\Users\\u\\.workbuddy\\auth\\workbuddy-desktop-ai.info')
})

test('status returns account state without access or refresh tokens', async () => {
  const f = await fixture()
  try {
    await writeFile(f.auth, desktop('alice', 'www.codebuddy.cn'))
    const store = new RegionCredentialStore({ region: 'cn', desktopPath: f.auth, stateDir: f.state, refresh: async () => ({ accessToken: 'unused' }) })
    const status = await store.status()
    assert.deepEqual(Object.keys(status).sort(), ['domain', 'expiresAtMs', 'region', 'source', 'state'])
    assert.equal(JSON.stringify(status).includes('access-alice'), false)
    assert.equal(JSON.stringify(status).includes('refresh-alice'), false)
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('a migrated/logged-out live dir drops legacy AppData candidates', async () => {
  const { mkdir } = await import('node:fs/promises')
  const { filterSupersededDesktopCandidates } = await import('../src/auth.ts')
  const f = await fixture()
  try {
    const liveDir = join(f.root, '.workbuddy', 'auth')
    const legacy = join(f.root, 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info')
    await mkdir(liveDir, { recursive: true })
    const live = join(liveDir, 'workbuddy-desktop.info')
    // no marker yet: both candidates stay
    assert.deepEqual(filterSupersededDesktopCandidates('cn', [live, legacy]), [live, legacy])
    // migration marker: only the live path remains
    await writeFile(join(liveDir, 'workbuddy-desktop.info.migrated'), '{}')
    assert.deepEqual(filterSupersededDesktopCandidates('cn', [live, legacy]), [live])
    // logged-out marker alone also supersedes the legacy copy
    await rm(join(liveDir, 'workbuddy-desktop.info.migrated'))
    await writeFile(join(liveDir, 'workbuddy-desktop.info.logged-out'), 'marker')
    assert.deepEqual(filterSupersededDesktopCandidates('cn', [live, legacy]), [live])
  } finally { await rm(f.root, { recursive: true, force: true }) }
})

test('when the desktop login is gone, the store falls back read-only to the dsh vault and never refreshes it', async () => {
  const { mkdir } = await import('node:fs/promises')
  const f = await fixture()
  try {
    // live auth dir exists but is signed out (no desktop file at all)
    await mkdir(join(f.root, '.workbuddy', 'auth'), { recursive: true })
    const vaultDir = join(f.root, '.dsh', 'workbuddy-vault', 'cn')
    await mkdir(vaultDir, { recursive: true })
    await writeFile(join(vaultDir, 'acc-a.json'), JSON.stringify({
      version: 1, owner: 'plugin',
      auth: { accessToken: 'vault-token', refreshToken: 'vault-refresh', expiresAt: Math.floor(Date.now() / 1000) + 86400, domain: 'www.codebuddy.cn' },
      account: { uid: 'vault-uid', nickname: 'Vault Nick' },
    }))
    let refreshCalls = 0
    const store = new RegionCredentialStore({
      region: 'cn', stateDir: f.state, desktopPath: join(f.root, 'missing-desktop.info'),
      dshVaultFallback: true,
      refresh: async () => { refreshCalls += 1; return { accessToken: 'should-not-refresh' } },
    })
    // Point the vault reader at the temp tree via DSH_HOME.
    const previous = process.env['DSH_HOME']
    process.env['DSH_HOME'] = join(f.root, '.dsh')
    try {
      const resolved = await store.resolve()
      assert.equal(resolved.accessToken, 'vault-token')
      assert.equal(resolved.source, 'dsh-vault')
      assert.equal(refreshCalls, 0, 'vault credentials must never be refreshed')
    } finally {
      if (previous === undefined) delete process.env['DSH_HOME']
      else process.env['DSH_HOME'] = previous
    }
  } finally { await rm(f.root, { recursive: true, force: true }) }
})
