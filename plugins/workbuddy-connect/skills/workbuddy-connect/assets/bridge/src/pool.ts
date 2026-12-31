/**
 * 账号池的**纯计算层**：探测结论、排除冷却、名册排序。
 *
 * 与 IO（读桌面文件、写事实存储、发上游请求）完全分离——这一层不认识文件系统，
 * 也不认识上游，所以任何排序语义都可以在没有真实账号的情况下测试。
 *
 * 排序语义对齐上游 dsh-connect-workbuddy 的实测规则（issue #70/#240/#347）：
 *   1. 可用账号排在被排除账号之前；
 *   2. 可用账号里，积分 3 天内到期的排最前（先花快过期的）；
 *   3. 同为到期风险时，先到期的排前；同一瞬间到期的，保持现任（避免无意义轮换）；
 *   4. 之后积分多的排前、凭据有效期长的排前；
 *   5. 最后以账号指纹做全序决胜，保证两次运行结果稳定。
 *
 * @module workbuddy-connect/pool
 */

import type { WorkBuddyCredential } from './auth.ts'

/** 池内一个账号：凭据 + 稳定指纹（绝不携带 token 出本模块的输出）。 */
export interface WorkBuddyPoolAccount {
  /** sha256(region\0domain\0uid\0enterpriseId) 的十六进制串，稳定且不含敏感值。 */
  id: string
  credential: WorkBuddyCredential
  nickname?: string
}

/** 一次探测（或一次真实请求失败）得到的结论。 */
export type WorkBuddyPoolProbeOutcome =
  | 'ok'
  | 'rate-limited'
  | 'out-of-credit'
  | 'credential-rejected'
  | 'account-restricted'
  | 'server'
  | 'transport'

export interface WorkBuddyPoolProbe {
  outcome: WorkBuddyPoolProbeOutcome
  atMs: number
  /** 触发探测的模型 id（便于事后诊断；只存 id，不存请求内容）。 */
  model?: string
}

/** 从 billing 目录读到的积分快照。 */
export interface WorkBuddyPoolCredits {
  total: number
  /** 3 天窗口内到期的积分量；快到期账号优先被使用。 */
  expiringSoon: number
  /** 最近的到期时刻（ms）；无到期风险时为 undefined。 */
  nearestExpiryMs?: number
  readAtMs: number
}

/** 排序的输入行：账号 + 它的实测事实（可缺）。 */
export interface WorkBuddyPoolMember {
  account: WorkBuddyPoolAccount
  probe?: WorkBuddyPoolProbe
  credits?: WorkBuddyPoolCredits
}

/** 为什么这个账号现在不能被计费。 */
export type WorkBuddyPoolExclusion =
  | { reason: 'probe-rate-limited'; untilMs: number }
  | { reason: 'probe-out-of-credit'; untilMs: number }
  | { reason: 'probe-credential-rejected'; untilMs: number }
  | { reason: 'probe-account-restricted'; untilMs: number }
  | { reason: 'probe-server'; untilMs: number }
  | { reason: 'probe-transport'; untilMs: number }

/** 被限流后的冷却：半小时后再试。 */
export const POOL_RATE_LIMIT_COOLDOWN_MS = 30 * 60_000
/** 服务器/传输错误的冷却：一分钟。 */
export const POOL_SERVER_COOLDOWN_MS = 60_000
/** 积分耗尽的冷却：一天（每日额度重置的最小粒度）。 */
export const POOL_CREDIT_COOLDOWN_MS = 24 * 60 * 60_000
/** 风控限制的冷却：7 天（对齐 dsh 的「需重登/申诉才能恢复」——无限期排除的近似）。 */
export const POOL_ACCOUNT_RESTRICTED_COOLDOWN_MS = 7 * 24 * 60 * 60_000
/** 凭据被上游拒绝（吊销/失效）的冷却：重登录前不值得反复打扰上游。 */
export const POOL_CREDENTIAL_COOLDOWN_MS = 6 * 60 * 60_000

/** 积分到期风险窗口：3 天内到期视为"先用掉"。 */
export const POOL_EXPIRING_WINDOW_MS = 3 * 24 * 60 * 60_000

/**
 * 由最近一次探测结论得出排除区间；`undefined` = 当前可用。
 * 没有探测记录的账号视为可用（新发现账号不因"还没测过"被埋没）。
 */
export function exclusionOf(probe: WorkBuddyPoolProbe | undefined, nowMs: number): WorkBuddyPoolExclusion | undefined {
  if (probe === undefined) return undefined
  const cooldownOf = (outcome: WorkBuddyPoolProbeOutcome): number | undefined => {
    switch (outcome) {
      case 'rate-limited': return POOL_RATE_LIMIT_COOLDOWN_MS
      case 'out-of-credit': return POOL_CREDIT_COOLDOWN_MS
      case 'credential-restricted': return POOL_CREDENTIAL_COOLDOWN_MS
      case 'account-restricted': return POOL_ACCOUNT_RESTRICTED_COOLDOWN_MS
      case 'server':
      case 'transport': return POOL_SERVER_COOLDOWN_MS
      case 'ok': return undefined
    }
  }
  const cooldown = cooldownOf(probe.outcome)
  if (cooldown === undefined) return undefined
  const untilMs = probe.atMs + cooldown
  return untilMs <= nowMs
    ? undefined
    : {
      ...(probe.outcome === 'rate-limited' ? { reason: 'probe-rate-limited' as const }
        : probe.outcome === 'out-of-credit' ? { reason: 'probe-out-of-credit' as const }
        : probe.outcome === 'credential-rejected' ? { reason: 'probe-credential-rejected' as const }
        : probe.outcome === 'account-restricted' ? { reason: 'probe-account-restricted' as const }
        : { reason: 'probe-server' as const }),
      untilMs,
    }
}

/** 排序用的积分分值：没有实测积分按 0 计（不假装知道）。 */
function creditsOf(member: WorkBuddyPoolMember): number {
  return member.credits?.total ?? 0
}

export interface WorkBuddyPoolRanked {
  account: WorkBuddyPoolAccount
  exclusion?: WorkBuddyPoolExclusion
}

/**
 * 全量排序。纯函数，不改输入；顺序是全序（末位以 id 决胜），可复现。
 * `incumbentId` 只在"两行完全同序"的窄口径里起作用：保持现任，避免无谓切换。
 */
export function rankPool(
  members: readonly WorkBuddyPoolMember[],
  nowMs: number,
  incumbentId?: string,
): WorkBuddyPoolRanked[] {
  const rows = members.map(member => {
    const exclusion = exclusionOf(member.probe, nowMs)
    const expiring = member.credits?.expiringSoon ?? 0
    const deadline = expiring > 0 ? member.credits?.nearestExpiryMs ?? Number.POSITIVE_INFINITY : Number.POSITIVE_INFINITY
    return {
      member,
      exclusion,
      _usable: exclusion === undefined,
      _atRisk: expiring > 0,
      _expiring: deadline,
      _incumbent: incumbentId !== undefined && member.account.id === incumbentId,
      _credits: creditsOf(member),
      _tokenExpiresAtMs: member.account.credential.expiresAtMs,
      _id: member.account.id,
    }
  })
  rows.sort((left, right) => {
    if (left._usable !== right._usable) return left._usable ? -1 : 1
    if (left._atRisk !== right._atRisk) return left._atRisk ? -1 : 1
    if (left._atRisk && right._atRisk && left._expiring !== right._expiring) return left._expiring - right._expiring
    if (left._atRisk && right._atRisk && left._incumbent !== right._incumbent) return left._incumbent ? -1 : 1
    if (left._atRisk && right._atRisk && left.member.credits?.expiringSoon !== right.member.credits?.expiringSoon) {
      return (right.member.credits?.expiringSoon ?? 0) - (left.member.credits?.expiringSoon ?? 0)
    }
    if (left._credits !== right._credits) return right._credits - left._credits
    if (left._tokenExpiresAtMs !== right._tokenExpiresAtMs) return right._tokenExpiresAtMs - left._tokenExpiresAtMs
    return left._id < right._id ? -1 : left._id > right._id ? 1 : 0
  })
  return rows.map(row => ({
    account: row.member.account,
    ...(row.exclusion === undefined ? {} : { exclusion: row.exclusion }),
  }))
}

/** 计费对象：排序后第一个未被排除的账号；全被排除时 undefined。 */
export function pickAccount(
  members: readonly WorkBuddyPoolMember[],
  nowMs: number,
  incumbentId?: string,
): WorkBuddyPoolAccount | undefined {
  return rankPool(members, nowMs, incumbentId)
    .find(row => row.exclusion === undefined)?.account
}
