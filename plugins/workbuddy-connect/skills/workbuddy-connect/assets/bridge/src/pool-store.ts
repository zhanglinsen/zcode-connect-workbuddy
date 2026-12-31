/**
 * 账号池的**运行时层**：实测事实存储 + 池化区域存储。
 *
 * 事实存储（`pool-<region>.json`）只记录"量过的东西"——探测结论、积分快照——
 * 绝不存 token：凭据各自活在账号缓存文件里（见 `auth.ts` 的 `accountCachePath`），
 * 桌面文件始终是身份锚。删掉事实文件只是丢了冷却计时，不会丢登录。
 *
 * `PooledRegionStore` 实现桥的 `RegionStore` 接口：从发现的本机账号里挑一个
 * 可用的计费，并在上游拒绝（429/402/401/502）时换下一个。400 一类客户端错误
 * 不换号——那是请求本身的问题，换一百个账号也一样。
 *
 * @module workbuddy-connect/pool-store
 */

import { join } from 'node:path'
import {
  accountCachePath,
  accountFingerprint,
  discoverDesktopAccounts,
  isCredential,
  type WorkBuddyCredential,
  type WorkBuddyRegion,
} from './auth.ts'
import { readDshVaultAccounts } from './dsh-vault.ts'
import { readJsonFile, writeJsonAtomic } from './storage.ts'
import {
  pickAccount,
  rankPool,
  POOL_EXPIRING_WINDOW_MS,
  type WorkBuddyPoolCredits,
  type WorkBuddyPoolMember,
  type WorkBuddyPoolProbe,
  type WorkBuddyPoolProbeOutcome,
} from './pool.ts'
import { classifyUpstreamError, type WorkBuddyUpstreamClient, type WorkBuddyCredits } from './upstream.ts'

/** 池的事实文档：按账号指纹记实测值，无任何 token 字段。 */
interface PoolDocument {
  version: 1
  region: WorkBuddyRegion
  facts: Record<string, {
    probe?: WorkBuddyPoolProbe
    credits?: WorkBuddyPoolCredits
  }>
}

interface PoolFact {
  probe?: WorkBuddyPoolProbe
  credits?: WorkBuddyPoolCredits
}

/** 每账号实测事实的读写（单文件、原子替换、可随时删除重建）。 */
export class WorkBuddyPoolStore {
  private readonly path: string
  private readonly region: WorkBuddyRegion

  constructor(stateDir: string, region: WorkBuddyRegion) {
    this.region = region
    this.path = join(stateDir, `pool-${region}.json`)
  }

  private async document(): Promise<PoolDocument> {
    const raw = await readJsonFile(this.path)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return { version: 1, region: this.region, facts: {} }
    }
    const record = raw as Record<string, unknown>
    const facts = typeof record['facts'] === 'object' && record['facts'] !== null && !Array.isArray(record['facts'])
      ? record['facts'] as PoolDocument['facts'] : {}
    return { version: 1, region: this.region, facts }
  }

  private async write(document: PoolDocument): Promise<void> {
    await writeJsonAtomic(this.path, document)
  }

  /** 记录一次探测/失败结论。 */
  async recordProbe(fingerprint: string, probe: WorkBuddyPoolProbe): Promise<void> {
    const document = await this.document()
    const fact: PoolFact = document.facts[fingerprint] ?? {}
    fact.probe = probe
    document.facts[fingerprint] = fact
    await this.write(document)
  }

  /** 记录一次积分快照。 */
  async recordCredits(fingerprint: string, credits: Omit<WorkBuddyPoolCredits, 'readAtMs'>): Promise<void> {
    const document = await this.document()
    const fact: PoolFact = document.facts[fingerprint] ?? {}
    fact.credits = { ...credits, readAtMs: Date.now() }
    document.facts[fingerprint] = fact
    await this.write(document)
  }

  /** 读取一个账号的事实。 */
  async fact(fingerprint: string): Promise<PoolFact> {
    const document = await this.document()
    return document.facts[fingerprint] ?? {}
  }

  /** 文件路径（诊断输出用；文件内容不含敏感值）。 */
  get file(): string { return this.path }
}

/** 上游错误类别 → 池探测结论。请求/模型级错误不属于账号问题，映射为 undefined。 */
export function probeOutcomeOf(kind: string): WorkBuddyPoolProbeOutcome | undefined {
  switch (kind) {
    case 'soft_rate': return 'rate-limited'
    case 'hard_credit': return 'out-of-credit'
    case 'session_dead': return 'credential-rejected'
    // 11140 +「账号存在异常行为」（dsh #127）：凭据级风控，换号且长冷却排除。
    case 'account_restricted': return 'account-restricted'
    case 'server': return 'server'
    // model_busy（14003 模型级限流）、model_not_found（11102 已退役模型 id）、
    // gateway_auth（边缘 HTML 401，不证明凭据吊销）、not_found、client：
    // 换号解决不了，也不该给现任账号记一次账号级结论。
    case 'model_busy':
    case 'model_not_found':
    case 'model_tier':
    case 'gateway_auth':
    case 'not_found':
    case 'client': return undefined
    default: return undefined
  }
}

export interface PooledRegionStoreOptions {
  region: WorkBuddyRegion
  stateDir: string
  /** 现任账号的常规存储（桌面锚 + 暖缓存 + 刷新），池优先使用它。 */
  current: { resolve(): Promise<WorkBuddyCredential>, status(): Promise<{ state: string }> }
  client: Pick<WorkBuddyUpstreamClient, 'refreshToken' | 'fetchCredits'>
  /** 发现/换号是否生效；关掉时行为与单账号存储完全一致。 */
  enabled: boolean
}

/**
 * 池化的 RegionStore：多账号发现、排序择优、失败换号。
 *
 * 职责边界：
 *  - `resolve()` 只挑号不探测——探测是"出了问题之后"的事，正常路径零额外请求；
 *  - `rotate()` 是唯一写探测结论的入口，且只在 chat 失败后由桥调用；
 *  - 凭据新鲜度：现任账号交给常规存储（它有桌面锚），备份账号用自己的
 *    账号缓存 + 过期即刷新（刷新失败即记 credential-rejected，冷却排除）。
 */
export class PooledRegionStore {
  private readonly options: PooledRegionStoreOptions
  private readonly store: WorkBuddyPoolStore
  /** 备份账号缓存（指纹 → 凭据），生命周期与进程一致。 */
  private readonly backupCredentials = new Map<string, WorkBuddyCredential>()
  private discoveryRan = false
  /** 正在服务的账号指纹（粘性：同序时保持现任）。 */
  private incumbent: string | undefined
  private discovery: Promise<void> | undefined

  constructor(options: PooledRegionStoreOptions) {
    this.options = options
    this.store = new WorkBuddyPoolStore(options.stateDir, options.region)
  }

  get factsFile(): string { return this.store.file }

  /** 发现备份账号（桌面认证文件 + 只读 dsh vault，按指纹去重，每进程一次）。 */
  private async ensureDiscovered(): Promise<void> {
    this.discovery ??= (async () => {
      const accounts = await discoverDesktopAccounts(this.options.region)
      for (const account of accounts) {
        if (!this.backupCredentials.has(account.fingerprint)) {
          this.backupCredentials.set(account.fingerprint, account.credential)
        }
      }
      // dsh vault accounts are plugin-owned and refreshed by dsh itself; read
      // them read-only here (never refresh them: a refresh rotates the pair and
      // signs dsh out). Re-read on each discovery so dsh's own refresh is seen.
      for (const entry of await readDshVaultAccounts(this.options.region)) {
        const fingerprint = accountFingerprint(this.options.region, entry.credential)
        if (fingerprint !== undefined) {
          const previous = this.backupCredentials.get(fingerprint)
          if (previous === undefined || previous.accessToken !== entry.credential.accessToken) {
            this.backupCredentials.set(fingerprint, entry.credential)
          }
        }
      }
    })()
    await this.discovery
  }

  private fingerprintOf(credential: WorkBuddyCredential): string | undefined {
    return accountFingerprint(this.options.region, credential)
  }

  /** 备份账号凭据的懒刷新（过期即刷；刷新结果写进账号缓存）。 */
  private async freshBackupCredential(fingerprint: string): Promise<WorkBuddyCredential | undefined> {
    const cached = this.backupCredentials.get(fingerprint)
    if (cached === undefined) return undefined
    // dsh vault credentials are read-only: never refresh them here (a refresh
    // rotates the token pair and signs dsh out). dsh refreshes its own vault.
    if (cached.source === 'dsh-vault') {
      if (cached.expiresAtMs > Date.now() + 30_000) return cached
      return undefined
    }
    if (cached.expiresAtMs > Date.now() + 60_000) return cached
    const cacheFile = accountCachePath(this.options.stateDir, this.options.region, fingerprint)
    const persisted = await readJsonFile(cacheFile)
    const persistedCredential = isCredential(persisted) ? persisted : undefined
    const candidate = persistedCredential !== undefined && persistedCredential.expiresAtMs > cached.expiresAtMs
      ? persistedCredential : cached
    if (candidate.expiresAtMs > Date.now() + 60_000) {
      this.backupCredentials.set(fingerprint, candidate)
      return candidate
    }
    try {
      const outcome = await this.options.client.refreshToken(candidate)
      const refreshed: WorkBuddyCredential = {
        ...candidate,
        accessToken: outcome.accessToken,
        ...(outcome.refreshToken !== undefined ? { refreshToken: outcome.refreshToken } : {}),
        ...(outcome.expiresInSec !== undefined ? { expiresAtMs: Date.now() + outcome.expiresInSec * 1000 } : {}),
        ...(outcome.domain !== undefined ? { domain: outcome.domain } : {}),
      }
      this.backupCredentials.set(fingerprint, refreshed)
      await writeJsonAtomic(cacheFile, refreshed).catch(() => undefined)
      return refreshed
    } catch {
      return undefined
    }
  }

  /** 组装排序输入：现任 + 备份账号，各自带上实测事实。 */
  private async membersOf(includeIncumbent: boolean, excludeId?: string): Promise<WorkBuddyPoolMember[]> {
    const members: WorkBuddyPoolMember[] = []
    let incumbentCredential: WorkBuddyCredential | undefined
    if (includeIncumbent) {
      try { incumbentCredential = await this.options.current.resolve() } catch { incumbentCredential = undefined }
    }
    const incumbentFingerprint = incumbentCredential !== undefined ? this.fingerprintOf(incumbentCredential) : undefined
    if (incumbentCredential !== undefined && incumbentFingerprint !== undefined && incumbentFingerprint !== excludeId) {
      const fact = await this.store.fact(incumbentFingerprint)
      members.push({ account: { id: incumbentFingerprint, credential: incumbentCredential }, ...fact })
    }
    for (const [fingerprint, credential] of this.backupCredentials) {
      if (fingerprint === excludeId || fingerprint === incumbentFingerprint) continue
      const fact = await this.store.fact(fingerprint)
      members.push({ account: { id: fingerprint, credential }, ...fact })
    }
    return members
  }

  /**
   * 挑一个计费账号。现任优先（同序粘性），备份账号只有在排序胜出时才接管。
   */
  async resolve(): Promise<WorkBuddyCredential> {
    if (!this.options.enabled) return this.options.current.resolve()
    let incumbentCredential: WorkBuddyCredential | undefined
    let incumbentError: unknown
    try { incumbentCredential = await this.options.current.resolve() } catch (error: unknown) { incumbentError = error }
    if (incumbentCredential === undefined && !this.hasBackups()) {
      throw incumbentError ?? new Error(`workbuddy ${this.options.region}: no signed-in desktop account`)
    }
    await this.ensureDiscovered()
    const members = await this.membersOf(true)
    const winner = pickAccount(members, Date.now(), this.incumbent)
    if (winner === undefined) {
      if (incumbentCredential !== undefined) return incumbentCredential
      throw incumbentError ?? new Error(`workbuddy ${this.options.region}: no usable pool account`)
    }
    const incumbentFingerprint = incumbentCredential !== undefined ? this.fingerprintOf(incumbentCredential) : undefined
    if (winner.id === incumbentFingerprint && incumbentCredential !== undefined) {
      this.incumbent = winner.id
      return incumbentCredential
    }
    const fresh = await this.freshBackupCredential(winner.id)
    if (fresh === undefined) {
      // 排序胜出的备份账号拿不到新鲜凭据：记一次拒绝并回落现任。
      await this.store.recordProbe(winner.id, { outcome: 'credential-rejected', atMs: Date.now() })
      if (incumbentCredential !== undefined) return incumbentCredential
      throw incumbentError ?? new Error(`workbuddy ${this.options.region}: no usable pool account`)
    }
    this.incumbent = winner.id
    return fresh
  }

  private hasBackups(): boolean { return this.backupCredentials.size > 0 }

  /**
   * 全池积分汇总（只读）：逐个账号实时查余额，失败/过期账号跳过并计数。
   * 返回 { total, current, accounts }；total 为所有能读到的账号余额之和，
   * current 为当前活跃（resolve 选中）账号的余额，accounts 为逐号明细（指纹前 8 位）。
   * 仅在池启用时有意义；池关闭时返回 undefined。
   */
  async poolCreditsSummary(): Promise<{ total: number, current?: number, accounts: Array<{ id: string, total?: number, error?: string }> } | undefined> {
    if (!this.options.enabled) return undefined
    await this.ensureDiscovered()
    const members = await this.membersOf(true)
    const accounts: Array<{ id: string, total?: number, error?: string }> = []
    let total = 0
    let current: number | undefined
    const currentId = this.incumbent ?? pickAccount(members, Date.now(), this.incumbent)?.id
    for (const member of members) {
      const id = member.account.id
      try {
        const answer = await this.options.client.fetchCredits(member.account.credential)
        accounts.push({ id: id.slice(0, 8), total: answer.total })
        total += answer.total
        if (id === currentId) current = answer.total
      } catch (error: unknown) {
        accounts.push({ id: id.slice(0, 8), error: String((error as Error)?.message ?? error).slice(0, 120) })
      }
    }
    return { total: Math.round(total * 100) / 100, ...(current === undefined ? {} : { current }), accounts }
  }

  /** 与单账号存储对齐的状态视图（池模式下附队列摘要，只带指纹前 8 位）。 */
  async status(): Promise<{ state: string, pool?: Array<{ id: string, usable: boolean }> }> {
    const base = await this.options.current.status()
    if (!this.options.enabled) return base
    await this.ensureDiscovered()
    const members = await this.membersOf(true)
    if (members.length === 0) return base
    return {
      ...base,
      pool: rankPool(members, Date.now()).map(row => ({
        id: row.account.id.slice(0, 8),
        usable: row.exclusion === undefined,
      })),
    }
  }

  /**
   * 换号：记录这次失败、按冷却与积分重排，返回下一个可用凭据。
   * 只在桥的 chat 失败路径被调用；400 一类不该走到这里。
   */
  async rotate(failedCredential: WorkBuddyCredential, kind: string, model?: string): Promise<WorkBuddyCredential | undefined> {
    if (!this.options.enabled) return undefined
    const outcome = probeOutcomeOf(kind)
    if (outcome === undefined) return undefined
    const failedFingerprint = this.fingerprintOf(failedCredential)
    if (failedFingerprint !== undefined) {
      await this.store.recordProbe(failedFingerprint, { outcome, atMs: Date.now(), ...(model !== undefined ? { model } : {}) })
    }
    await this.ensureDiscovered()
    const ranked = rankPool(await this.membersOf(false, failedFingerprint), Date.now())
    for (const row of ranked) {
      if (row.exclusion !== undefined) continue
      const fresh = await this.freshBackupCredential(row.account.id)
      if (fresh === undefined) {
        await this.store.recordProbe(row.account.id, { outcome: 'credential-rejected', atMs: Date.now() })
        continue
      }
      this.incumbent = row.account.id
      return fresh
    }
    return undefined
  }

  /**
   * 拉取并记录一个账号的积分快照；到期风险从账单包的 EndTime 推导
   * （3 天窗口内的余量算"先用掉"的部分）。
   */
  async refreshCredits(credential: WorkBuddyCredential): Promise<WorkBuddyPoolCredits | undefined> {
    const fingerprint = this.fingerprintOf(credential)
    if (fingerprint === undefined) return undefined
    let answer: WorkBuddyCredits
    try {
      answer = await this.options.client.fetchCredits(credential)
    } catch {
      return undefined
    }
    const windowEnd = Date.now() + POOL_EXPIRING_WINDOW_MS
    let expiringSoon = 0
    let nearestExpiryMs: number | undefined
    for (const account of answer.accounts) {
      if (account.remain <= 0) continue
      if (account.endTimeMs === undefined || account.endTimeMs > windowEnd) continue
      expiringSoon += account.remain
      nearestExpiryMs = nearestExpiryMs === undefined
        ? account.endTimeMs
        : Math.min(nearestExpiryMs, account.endTimeMs)
    }
    const snapshot: Omit<WorkBuddyPoolCredits, 'readAtMs'> = {
      total: answer.total,
      expiringSoon,
      ...(nearestExpiryMs !== undefined ? { nearestExpiryMs } : {}),
    }
    await this.store.recordCredits(fingerprint, snapshot)
    return snapshot
  }
}
