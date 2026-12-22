/**
 * Read WorkBuddy desktop credentials without modifying the desktop app, then
 * keep a region- and account-bound refresh cache inside the bridge state dir.
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { homedir, release } from 'node:os'
import { basename, dirname, join, posix } from 'node:path'
import { readJsonFile, writeJsonAtomic } from './storage.ts'
import { unwrapEncryptedFields } from './wbaes.ts'
import { rankDshVaultAccounts, readDshPoolMeta, readDshVaultAccounts } from './dsh-vault.ts'

/**
 * Read a desktop auth document, decrypting sealed fields when WorkBuddy
 * stored them as AES-GCM envelopes. Returns `undefined` on unreadable JSON.
 */
async function parseAuthDocument(text: string): Promise<Record<string, unknown> | undefined> {
  let document: unknown
  try { document = JSON.parse(text) } catch { return undefined }
  if (typeof document !== 'object' || document === null || Array.isArray(document)) return undefined
  const record = document as Record<string, unknown>
  await unwrapEncryptedFields(record)
  return record
}

export type WorkBuddyRegion = 'cn' | 'global'

export interface WorkBuddyCredential {
  accessToken: string
  refreshToken: string
  expiresAtMs: number
  refreshExpiresAtMs?: number
  domain: string
  uid: string
  enterpriseId?: string
  nickname?: string
  /**
   * Where this credential came from: the WorkBuddy desktop auth file, the
   * bridge's own refresh cache, or the read-only dsh plugin vault fallback
   * (used when the desktop app is signed out; dsh vault credentials are NEVER
   * refreshed by this bridge).
   */
  source: 'desktop' | 'cache' | 'dsh-vault'
}

export interface WorkBuddyRefreshOutcome {
  accessToken: string
  refreshToken?: string
  expiresInSec?: number
  refreshExpiresInSec?: number
  domain?: string
}

/** Safe credential summary for local health/status routes; contains no tokens. */
export interface WorkBuddyAuthStatus {
  state: 'signed-in' | 'signed-out'
  region: WorkBuddyRegion
  expiresAtMs?: number
  domain?: string
  nickname?: string
  source?: WorkBuddyCredential['source']
}

export interface RegionCredentialStoreOptions {
  region: WorkBuddyRegion
  /** Overrides platform discovery for this region's desktop credential file. */
  desktopPath?: string
  /** Bridge-owned directory. Credentials are never written beside desktop auth. */
  stateDir: string
  refresh: (credential: WorkBuddyCredential) => Promise<WorkBuddyRefreshOutcome>
  refreshMarginMs?: number
  /**
   * When the WorkBuddy desktop login is missing (signed out / migrated away),
   * fall back to the sibling dsh plugin's read-only credential vault
   * (`~/.dsh/workbuddy-vault/<region>`). Defaults to true unless `desktopPath`
   * was explicitly supplied. Vault credentials are NEVER refreshed here.
   */
  dshVaultFallback?: boolean
}

interface CacheDocument {
  version: 1
  region: WorkBuddyRegion
  /** Hash of the currently signed-in desktop identity, never a token. */
  desktopAccount: string
  credential: WorkBuddyCredential
}

const DESKTOP_AUTH_RELATIVE_PATH = ['CodeBuddyExtension', 'Data', 'Public', 'auth'] as const
const FILE_BY_REGION: Readonly<Record<WorkBuddyRegion, string>> = {
  cn: 'workbuddy-desktop.info',
  global: 'workbuddy-desktop-ai.info',
}

function isWsl(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): boolean {
  return platform === 'linux'
    && (env.WSL_DISTRO_NAME !== undefined || env.WSL_INTEROP !== undefined || release().toLowerCase().includes('microsoft'))
}

function windowsPathForWsl(value: string | undefined): string | undefined {
  const path = value?.trim()
  if (path === undefined || path === '') return undefined
  if (path.startsWith('/')) return path
  const match = /^([a-z]):[\\/](.*)$/iu.exec(path)
  return match === null ? undefined : join('/mnt', match[1]!.toLowerCase(), ...match[2]!.split(/[\\/]+/u))
}

export interface DesktopAuthCandidateOptions {
  platform?: NodeJS.Platform
  home?: string
  env?: NodeJS.ProcessEnv
}

/** Platform candidates for one login region, ordered by probe priority. */
export function defaultDesktopAuthCandidates(
  region: WorkBuddyRegion,
  options: DesktopAuthCandidateOptions = {},
): string[] {
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()
  const env = options.env ?? process.env
  const tail = [...DESKTOP_AUTH_RELATIVE_PATH, FILE_BY_REGION[region]]
  if (platform === 'darwin') {
    // WorkBuddy 5.13.0 migrated the live auth file to ~/.workbuddy/auth while
    // leaving the old Application Support copy behind (which freezes after
    // re-login). Probe the live directory first so a revoked copy is never
    // chosen over the current login.
    return [
      posix.join(home, '.workbuddy', 'auth', FILE_BY_REGION[region]),
      posix.join(home, 'Library', 'Application Support', ...tail),
    ]
  }
  if (platform === 'win32') {
    // WorkBuddy 5.13+ migrated the live auth file to ~/.workbuddy/auth on
    // Windows too (leaving the old AppData copy behind, which freezes after
    // the migration — `workbuddy-desktop.info.migrated` marks it). Probe the
    // live directory first so the stale copy is never chosen over it.
    return [
      join(home, '.workbuddy', 'auth', FILE_BY_REGION[region]),
      join(home, 'AppData', 'Local', ...tail),
      join(home, 'AppData', 'Roaming', ...tail),
    ]
  }
  if (platform !== 'linux') return []
  const linux = join(home, '.config', ...tail)
  if (!isWsl(platform, env)) return [linux]
  const profile = windowsPathForWsl(env.USERPROFILE) ?? join('/mnt/c/Users', basename(home))
  const local = windowsPathForWsl(env.LOCALAPPDATA) ?? join(profile, 'AppData', 'Local')
  const roaming = windowsPathForWsl(env.APPDATA) ?? join(profile, 'AppData', 'Roaming')
  return [join(local, ...tail), join(roaming, ...tail), linux]
}

function expiryToMs(value: unknown): number {
  if (typeof value !== 'number' || value <= 0) return 0
  return value > 1e12 ? value : value * 1000
}

/**
 * Whether the live auth directory carries a marker proving the legacy AppData
 * copies are frozen: `workbuddy-desktop*.info.migrated` (5.13+ migration) or
 * `workbuddy-desktop*.info.logged-out` (desktop signed out after the migration).
 * Once either exists, falling back to the old copy would resurrect a revoked
 * login instead of reporting the real signed-out state.
 */
function liveDirSupersedesLegacy(region: WorkBuddyRegion, liveDir: string): boolean {
  for (const suffix of ['.migrated', '.logged-out']) {
    if (existsSync(join(liveDir, `${FILE_BY_REGION[region]}${suffix}`))) return true
  }
  return false
}

/**
 * Drop legacy AppData candidates once the live `~/.workbuddy/auth` directory
 * carries a migration or logged-out marker (see {@link liveDirSupersedesLegacy}).
 * Exported for tests; pure apart from the marker probe.
 */
export function filterSupersededDesktopCandidates(
  region: WorkBuddyRegion,
  candidates: readonly string[],
): string[] {
  if (candidates.length < 2) return [...candidates]
  const live = candidates[0]!
  const liveDir = dirname(live)
  const normalized = liveDir.replaceAll('\\', '/')
  if (!normalized.endsWith('.workbuddy/auth')) return [...candidates]
  return liveDirSupersedesLegacy(region, liveDir) ? [live] : [...candidates]
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** Parse either observed WorkBuddy desktop-auth shape; never throws on bad JSON. */
export function parseWorkBuddyAuth(text: string): WorkBuddyCredential | undefined {
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return undefined }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const document = parsed as Record<string, unknown>
  const auth = typeof document.auth === 'object' && document.auth !== null && !Array.isArray(document.auth)
    ? document.auth as Record<string, unknown> : document
  const identity = auth === document ? document
    : typeof document.account === 'object' && document.account !== null && !Array.isArray(document.account)
      ? document.account as Record<string, unknown> : {}
  const accessToken = optionalString(auth.accessToken)
  if (accessToken === undefined) return undefined
  const refreshExpiresAtMs = expiryToMs(auth.refreshExpiresAt)
  const enterpriseId = optionalString(identity.enterpriseId)
  const nickname = optionalString(identity.nickname)
  return {
    accessToken,
    refreshToken: optionalString(auth.refreshToken) ?? '',
    expiresAtMs: expiryToMs(auth.expiresAt),
    ...(refreshExpiresAtMs > 0 ? { refreshExpiresAtMs } : {}),
    domain: optionalString(auth.domain) ?? '',
    uid: optionalString(identity.uid) ?? '',
    ...(enterpriseId === undefined ? {} : { enterpriseId }),
    ...(nickname === undefined ? {} : { nickname }),
    source: 'desktop',
  }
}

/** Region decision shared with the standalone upstream module. */
export function regionOf(domain: string): WorkBuddyRegion {
  const normalized = domain.trim().toLowerCase()
  // Both international brand domains belong to the global region: the desktop
  // app signs in at workbuddy.ai, the CodeBuddy CLI at codebuddy.ai.
  if (normalized === 'workbuddy.ai' || normalized.endsWith('.workbuddy.ai')) return 'global'
  if (normalized === 'codebuddy.ai' || normalized.endsWith('.codebuddy.ai')) return 'global'
  return 'cn'
}

/**
 * 账号指纹：region + domain + uid (+ enterpriseId) 的 sha256。
 *
 * 它是账号池的稳定键——不含任何 token 字段，可以安全出现在日志、状态文件与
 * CLI 输出里。uid 为空的凭据没有稳定身份，返回 undefined（不入池）。
 */
export function accountFingerprint(region: WorkBuddyRegion, credential: WorkBuddyCredential): string | undefined {
  if (credential.uid === '') return undefined
  return createHash('sha256')
    .update(`${region}\u0000${credential.domain.trim().toLowerCase()}\u0000${credential.uid}\u0000${credential.enterpriseId ?? ''}`)
    .digest('hex')
}

function cachePath(stateDir: string, region: WorkBuddyRegion): string {
  return join(stateDir, `workbuddy-${region}-auth.json`)
}

/** 池内备份账号各自的凭据缓存文件；指纹前 16 位入文件名，不含敏感值。 */
export function accountCachePath(stateDir: string, region: WorkBuddyRegion, fingerprint: string): string {
  return join(stateDir, `workbuddy-${region}-${fingerprint.slice(0, 16)}.json`)
}

export function isCredential(value: unknown): value is WorkBuddyCredential {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.accessToken === 'string' && candidate.accessToken !== ''
    && typeof candidate.refreshToken === 'string'
    && typeof candidate.expiresAtMs === 'number'
    && typeof candidate.domain === 'string'
    && typeof candidate.uid === 'string'
}

/**
 * Region-isolated credential resolver. A desktop credential must exist for
 * every request: deleting/logging out of the desktop file invalidates cache
 * use immediately. Only a matching uid+domain cache can supersede it.
 */
export class RegionCredentialStore {
  private readonly path: string
  private readonly refresh: RegionCredentialStoreOptions['refresh']
  private readonly margin: number
  private readonly desktopPath?: string
  private readonly options: RegionCredentialStoreOptions
  /** A refresh may be shared only by calls anchored to the same desktop account. */
  private inflight: { account: string, promise: Promise<WorkBuddyCredential> } | undefined

  constructor(options: RegionCredentialStoreOptions) {
    this.options = options
    this.path = cachePath(options.stateDir, options.region)
    this.refresh = options.refresh
    this.margin = options.refreshMarginMs ?? 5 * 60_000
    this.desktopPath = options.desktopPath
  }

  cacheFile(): string { return this.path }
  desktopCandidates(): string[] { return this.desktopPath === undefined ? defaultDesktopAuthCandidates(this.options.region) : [this.desktopPath] }

  /**
   * Candidates minus legacy AppData copies once the live `~/.workbuddy/auth`
   * directory proves they are frozen (migration marker or a logged-out marker).
   * Without this, a migrated machine whose desktop app signed out keeps
   * resolving the stale pre-migration copy and reports "signed-in" with a
   * revoked token.
   */
  private effectiveDesktopCandidates(): string[] {
    return filterSupersededDesktopCandidates(this.options.region, this.desktopCandidates())
  }

  /** Current credential without refresh. A missing desktop login means signed out. */
  async current(): Promise<WorkBuddyCredential | undefined> {
    return (await this.currentAnchored())?.credential
  }

  async resolve(): Promise<WorkBuddyCredential> {
    const current = await this.currentAnchored()
    if (current === undefined) throw this.signedOutError()
    // dsh-vault fallback credentials belong to the dsh plugin: never refresh
    // them (a refresh rotates the pair and signs dsh out). Expired ones are
    // simply skipped when picking the vault account.
    if (current.credential.source === 'dsh-vault') return current.credential
    if (current.credential.expiresAtMs > Date.now() + this.margin) return current.credential
    // Credentials without a uid cannot be safely tied to a durable cache. They
    // still refresh for this call, but are deliberately not shared or persisted.
    if (current.account === undefined) return this.refreshNow(current)
    if (this.inflight?.account === current.account) return this.inflight.promise
    const promise = this.refreshNow(current).finally(() => {
      if (this.inflight?.promise === promise) this.inflight = undefined
    })
    this.inflight = { account: current.account, promise }
    return promise
  }

  /** Read-only status: caller can display account state without receiving tokens. */
  async status(): Promise<WorkBuddyAuthStatus> {
    const current = await this.currentAnchored()
    if (current === undefined) return { state: 'signed-out', region: this.options.region }
    const credential = current.credential
    return {
      state: 'signed-in',
      region: this.options.region,
      expiresAtMs: credential.expiresAtMs,
      ...(credential.domain === '' ? {} : { domain: credential.domain }),
      ...(credential.nickname === undefined ? {} : { nickname: credential.nickname }),
      source: credential.source,
    }
  }

  private signedOutError(): Error {
    return new Error(`workbuddy ${this.options.region}: no matching signed-in desktop account found`)
  }

  private async refreshNow(start: { desktop: WorkBuddyCredential, account?: string, credential: WorkBuddyCredential }): Promise<WorkBuddyCredential> {
    const { credential } = start
    if (credential.refreshToken === '') {
      if (credential.expiresAtMs > Date.now() + 30_000) return credential
      throw new Error(`workbuddy ${this.options.region}: access token expired; sign in again in the desktop app`)
    }
    try {
      const refreshed = await this.refresh(credential)
      const nowMs = Date.now()
      const refreshedCredential: WorkBuddyCredential = {
        ...credential,
        accessToken: refreshed.accessToken,
        ...(refreshed.refreshToken === undefined ? {} : { refreshToken: refreshed.refreshToken }),
        expiresAtMs: refreshed.expiresInSec === undefined ? credential.expiresAtMs : nowMs + refreshed.expiresInSec * 1000,
        // #402: the refresh endpoint rotates the refresh token too; keeping the
        // previous expiry left every refreshed credential claiming a stale
        // refresh-token expiry.
        ...(refreshed.refreshExpiresInSec === undefined
          ? {}
          : { refreshExpiresAtMs: nowMs + refreshed.refreshExpiresInSec * 1000 }),
        source: 'cache',
      }
      const now = await this.currentAnchored()
      // A refresh result belongs exclusively to its initiating desktop identity.
      // On logout or an account/tenant/domain switch, discard it and resolve the
      // current desktop state from scratch; never return or cache the old token.
      if (now === undefined) throw this.signedOutError()
      if (now.account !== start.account) return this.resolve()
      // A fresher login for the SAME account (new token pair, later expiry)
      // supersedes this in-flight refresh: do not hand back the stale refresh
      // result or overwrite the newer cache with it.
      if (now.credential.accessToken !== credential.accessToken
        && now.credential.expiresAtMs > credential.expiresAtMs) {
        return now.credential
      }
      // The desktop identity wins over any stale cached profile details.
      const next: WorkBuddyCredential = {
        ...refreshedCredential,
        domain: now.desktop.domain,
        uid: now.desktop.uid,
        ...(now.desktop.enterpriseId === undefined ? {} : { enterpriseId: now.desktop.enterpriseId }),
        ...(now.desktop.nickname === undefined ? {} : { nickname: now.desktop.nickname }),
      }
      if (start.account !== undefined) {
        await writeJsonAtomic(this.path, { version: 1, region: this.options.region, desktopAccount: start.account, credential: next } satisfies CacheDocument)
      }
      return next
    } catch (error: unknown) {
      // A failed old-account refresh cannot fall back to a token after the
      // desktop account changed or signed out while the request was in flight.
      const now = await this.currentAnchored()
      if (now === undefined) throw this.signedOutError()
      if (now.account !== start.account) return this.resolve()
      if (now.credential.expiresAtMs > Date.now() + 30_000) return now.credential
      throw error
    }
  }

  /** Desktop anchor plus the only cache that is permitted to shadow it. */
  private async currentAnchored(): Promise<{ desktop: WorkBuddyCredential, account?: string, credential: WorkBuddyCredential } | undefined> {
    // Unsealing an encrypted desktop file costs one Electron spawn, which is
    // unreliable under a scheduled task. A cached plaintext credential for the
    // same account is equivalent for this request, so prefer it and only fall
    // back to the desktop file when the cache is missing or stale.
    const warm = await this.readWarmCredential()
    if (warm !== undefined) return warm
    const desktop = await this.readDesktop()
    if (desktop === undefined || regionOf(desktop.domain) !== this.options.region) return this.readDshVaultFallback()
    const account = accountFingerprint(this.options.region, desktop)
    if (account === undefined) return { desktop, credential: desktop }
    const cached = await this.readCache(account)
    const credential = cached === undefined || cached.expiresAtMs <= desktop.expiresAtMs
      ? desktop
      : { ...cached, source: 'cache' as const }
    // Unsealing an encrypted desktop file costs one Electron spawn per read.
    // Persist the freshly decrypted credential so later requests reuse it
    // instead of spawning the app again; the desktop file still anchors
    // identity, so a logout or account switch invalidates this immediately.
    // The write is awaited: it is one small file, once per cold start, and a
    // detached write would leave the state directory transiently locked.
    if ((cached === undefined || cached.expiresAtMs < desktop.expiresAtMs)
      && desktop.source === 'desktop' && desktop.expiresAtMs > Date.now()) {
      await writeJsonAtomic(this.path, {
        version: 1, region: this.options.region, desktopAccount: account, credential: desktop,
      } satisfies CacheDocument).catch(() => undefined)
    }
    return { desktop, account, credential }
  }

  /**
   * Read-only fallback to the dsh plugin's credential vault when the WorkBuddy
   * desktop login is absent. Picks the best usable account (dsh's current
   * rotation account first, then most credits). NEVER refreshes or writes
   * anything: the vault belongs to dsh.
   */
  private async readDshVaultFallback(): Promise<{ desktop: WorkBuddyCredential, account: string, credential: WorkBuddyCredential } | undefined> {
    const enabled = this.options.dshVaultFallback ?? (this.desktopPath === undefined)
    if (!enabled) return undefined
    const accounts = await readDshVaultAccounts(this.options.region)
    if (accounts.length === 0) return undefined
    const meta = await readDshPoolMeta(this.options.region)
    const ranked = rankDshVaultAccounts(accounts, meta)
    const chosen = ranked.find(entry => entry.credential.expiresAtMs > Date.now() + 30_000)
    if (chosen === undefined) return undefined
    const account = accountFingerprint(this.options.region, chosen.credential) ?? chosen.id
    return {
      desktop: { ...EMPTY_CREDENTIAL, uid: chosen.credential.uid, domain: chosen.credential.domain, nickname: chosen.credential.nickname },
      account,
      credential: chosen.credential,
    }
  }

  private async readDesktop(): Promise<WorkBuddyCredential | undefined> {
    const { readFile } = await import('node:fs/promises')
    for (const path of this.effectiveDesktopCandidates()) {
      try {
        const text = await readFile(path, 'utf8')
        // WorkBuddy 5.6.2+ seals tokens as AES-GCM envelopes; unwrap them
        // in memory before parsing so a plain-token install is unaffected.
        const document = await parseAuthDocument(text)
        if (document === undefined) continue
        return parseWorkBuddyAuth(JSON.stringify(document))
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw error
      }
    }
    return undefined
  }

  private async readCache(expectedAccount: string): Promise<WorkBuddyCredential | undefined> {
    const value = await readJsonFile(this.path)
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
    const document = value as Partial<CacheDocument>
    if (document.version !== 1 || document.region !== this.options.region || document.desktopAccount !== expectedAccount || !isCredential(document.credential)) return undefined
    // The cache document's label is not enough: reject a manually stale or
    // malformed payload whose credential identity does not match that label.
    if (accountFingerprint(this.options.region, document.credential) !== expectedAccount) return undefined
    return document.credential
  }

  /** Diagnostic only; true if any region candidate is a file. */
  async desktopFilePresent(): Promise<boolean> {
    for (const path of this.effectiveDesktopCandidates()) {
      try { if ((await stat(path)).isFile()) return true } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw error
      }
    }
    return false
  }

  /**
   * A cached plaintext credential that still matches the *current* desktop
   * identity, without decrypting anything.
   *
   * The desktop file is read only for its unencrypted identity fields, so this
   * stays cheap and cannot spawn the WorkBuddy app. Any change to the signed-in
   * account, region or logout invalidates the cache immediately.
   */
  private async readWarmCredential(): Promise<{ desktop: WorkBuddyCredential, account: string, credential: WorkBuddyCredential } | undefined> {
    const { readFile } = await import('node:fs/promises')
    for (const path of this.effectiveDesktopCandidates()) {
      let document: Record<string, unknown>
      try { document = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown> } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') continue
        return undefined
      }
      const auth = typeof document.auth === 'object' && document.auth !== null
        ? document.auth as Record<string, unknown> : document
      const identity = typeof document.account === 'object' && document.account !== null
        ? document.account as Record<string, unknown> : {}
      const uid = typeof identity.uid === 'string' ? identity.uid : ''
      const domain = typeof auth.domain === 'string' ? auth.domain : ''
      if (uid === '' || regionOf(domain) !== this.options.region) continue
      const account = accountFingerprint(this.options.region, { ...EMPTY_CREDENTIAL, uid, domain })
      if (account === undefined) continue
      const cached = await this.readCache(account)
      if (cached === undefined || cached.expiresAtMs <= Date.now() + 60_000) continue
      // A fresher desktop login supersedes the cache. `auth.expiresAt` is
      // plaintext (only the tokens are sealed), so this comparison costs no
      // Electron spawn; without it a re-login leaves the stale cached token
      // shadowing the new desktop credential until the old cache expires.
      // When superseded, give up on the warm path entirely: falling through to
      // the next candidate (a legacy AppData copy) would put the same stale
      // cache back on top.
      const desktopExpiresAtMs = expiryToMs(auth.expiresAt)
      if (desktopExpiresAtMs > cached.expiresAtMs) return undefined
      return { desktop: { ...EMPTY_CREDENTIAL, uid, domain }, account, credential: { ...cached, source: 'cache' as const } }
    }
    return undefined
  }
}

/** Shape filler for identity-only comparisons; never used for a request. */
const EMPTY_CREDENTIAL: WorkBuddyCredential = {
  accessToken: '', refreshToken: '', expiresAtMs: 0, domain: '', uid: '', source: 'desktop',
}

/** 池里发现的一个桌面账号（指纹 + 解封后的凭据）。 */
export interface DiscoveredDesktopAccount {
  fingerprint: string
  credential: WorkBuddyCredential
  /** 凭据来自哪个文件（诊断用，不含内容）。 */
  file: string
}

export interface DesktopDiscoveryOptions {
  /** 目录内候选文件（含 mtime）；注入以便测试。缺省扫描真实认证目录。 */
  listAuthFiles?: () => Promise<Array<{ path: string, mtimeMs: number }>>
  /** 读一个文件全文；注入以便测试。 */
  readFileText?: (path: string) => Promise<string | undefined>
}

/**
 * 发现本机所有已登录的桌面账号（含备份文件里的历史账号）。
 *
 * WorkBuddy 每次重新登录都会把当前认证文件另存为
 * `workbuddy-desktop.<时间戳>.info` 备份，于是同一台机器的认证目录里可能躺着
 * 多个账号的凭据。发现流程分两步，把昂贵的解封降到最少：
 *
 * 1. 只用**明文**的 uid/domain 做区域过滤与指纹去重（无需 spawn Electron）；
 * 2. 同一指纹的文件按 mtime 从新到旧排序，逐个解封，取第一个成功者——
 *    旧备份的 token 大概率已被上游轮换吊销，最新文件才是活的。
 *
 * 只读，绝不写桌面认证目录；发现的凭据进池后由池自己的缓存文件维护。
 */
export async function discoverDesktopAccounts(
  region: WorkBuddyRegion,
  options: DesktopDiscoveryOptions = {},
): Promise<DiscoveredDesktopAccount[]> {
  const listFiles = options.listAuthFiles ?? (async () => {
    const { readdir, stat } = await import('node:fs/promises')
    const files: Array<{ path: string, mtimeMs: number }> = []
    for (const dir of desktopDirectoriesFor(region)) {
      let entries: string[]
      try { entries = await readdir(dir) } catch { continue }
      for (const entry of entries) {
        // 两个区域的文件在同一目录：按名字粗筛，区域归属交给明文 domain 判定。
        if (!/^workbuddy-desktop[^/\\]*\.info$/iu.test(entry)) continue
        const path = join(dir, entry)
        try { files.push({ path, mtimeMs: (await stat(path)).mtimeMs }) } catch { continue }
      }
    }
    return files
  })
  const readText = options.readFileText ?? (async (path: string) => {
    try { return await (await import('node:fs/promises')).readFile(path, 'utf8') } catch { return undefined }
  })

  const files = (await listFiles()).sort((left, right) => right.mtimeMs - left.mtimeMs)
  const byFingerprint = new Map<string, Array<{ path: string, mtimeMs: number }>>()
  for (const file of files) {
    const text = await readText(file.path)
    if (text === undefined) continue
    let document: unknown
    try { document = JSON.parse(text) } catch { continue }
    if (typeof document !== 'object' || document === null || Array.isArray(document)) continue
    const record = document as Record<string, unknown>
    const auth = typeof record['auth'] === 'object' && record['auth'] !== null
      ? record['auth'] as Record<string, unknown> : record
    const identity = typeof record['account'] === 'object' && record['account'] !== null
      ? record['account'] as Record<string, unknown> : {}
    const uid = typeof identity['uid'] === 'string' ? identity['uid'] : ''
    const domain = typeof auth['domain'] === 'string' ? auth['domain'] : ''
    // 区域过滤在解封之前：错区的文件连 Electron 都不用请。
    if (uid === '' || regionOf(domain) !== region) continue
    const fingerprint = accountFingerprint(region, { ...EMPTY_CREDENTIAL, uid, domain })
    if (fingerprint === undefined) continue
    const bucket = byFingerprint.get(fingerprint) ?? []
    bucket.push(file)
    byFingerprint.set(fingerprint, bucket)
  }

  const accounts: DiscoveredDesktopAccount[] = []
  for (const [fingerprint, bucket] of byFingerprint) {
    for (const file of bucket) {
      const text = await readText(file.path)
      if (text === undefined) continue
      let record: Record<string, unknown> | undefined
      try {
        const parsed: unknown = JSON.parse(text)
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          record = parsed as Record<string, unknown>
        }
      } catch { continue }
      if (record === undefined) continue
      await unwrapEncryptedFields(record)
      const credential = parseWorkBuddyAuth(JSON.stringify(record))
      if (credential === undefined) continue
      if (regionOf(credential.domain) !== region || accountFingerprint(region, credential) !== fingerprint) continue
      accounts.push({ fingerprint, credential, file: file.path })
      break
    }
  }
  return accounts
}

/** 一个区域的认证目录集合（发现用：目录本身，不是单个文件）。 */
function desktopDirectoriesFor(region: WorkBuddyRegion): string[] {
  return defaultDesktopAuthCandidates(region).map(candidate => dirname(candidate))
}
