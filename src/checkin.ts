/**
 * 每日签到（CN + Global，可选，默认关）。
 *
 * 两个区域的 billing 网关都提供同一对接口：
 *   - `POST /v2/billing/meter/checkin-activity-status`（只读状态）
 *   - `POST /v2/billing/meter/daily-checkin`（写：领取当日奖励）
 *
 * 幂等：先查状态，`active && !todayCheckedIn` 才调用领取接口；服务端也是每账号
 * 每日一次。dsh vault 里的凭据只读，过期直接跳过，绝不刷新（刷新会轮换
 * refresh token 把 dsh 插件踢下线）。
 *
 * 开关文件 `<stateDir>/checkin.json` `{ enabled }` 默认缺失 = 关闭；也可用
 * `WORKBUDDY_AUTO_CHECKIN=1` 环境变量兼容旧版。
 */

import { join } from 'node:path'
import type { WorkBuddyCheckinStatus, WorkBuddyUpstreamClient } from './upstream.ts'
import { readJsonFile, writeJsonAtomic } from './storage.ts'

export interface CheckinAccount {
  /** 稳定指纹或 id（只用于日志，不含 token）。 */
  id: string
  credential: any
  nickname?: string
}

export interface CheckinRow {
  region: 'cn' | 'global'
  account: string
  nickname?: string
  source?: string
  status?: 'claimed' | 'already' | 'inactive' | 'expired' | 'error'
  credit?: number
  streakDays?: number
  todayCredit?: number
  dailyCredit?: number
  message?: string
}

/** 自动签到开关：文件缺失或损坏 = 关闭（与 device.json 同一保守口径）。 */
export async function autoCheckinEnabled(stateDir: string): Promise<boolean> {
  if (process.env['WORKBUDDY_AUTO_CHECKIN'] === '1') return true
  const raw = await readJsonFile(join(stateDir, 'checkin.json'))
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    && (raw as Record<string, unknown>)['enabled'] === true
}

/** 显式写自动签到开关（CLI `checkin on|off` 用）。 */
export async function setAutoCheckinEnabled(stateDir: string, enabled: boolean): Promise<void> {
  await writeJsonAtomic(join(stateDir, 'checkin.json'), { enabled })
}

/** 只读状态是否允许领取当日奖励。 */
export function canClaim(status: WorkBuddyCheckinStatus | undefined): boolean {
  return status !== undefined && status.active === true && status.todayCheckedIn !== true
}

/**
 * 逐个账号签到（可选 `--claim`），单账号失败不影响其他账号。
 * `minSpacingMs` 是账号间请求间隔，避免短时间群发。
 */
export async function runCheckin(
  client: Pick<WorkBuddyUpstreamClient, 'fetchCheckinStatus' | 'claimDailyCheckin'>,
  region: 'cn' | 'global',
  accounts: readonly CheckinAccount[],
  options: { claim?: boolean, minSpacingMs?: number, nowMs?: number } = {},
): Promise<CheckinRow[]> {
  const rows: CheckinRow[] = []
  const spacing = options.minSpacingMs ?? 600
  const nowMs = options.nowMs ?? Date.now()
  for (const [index, account] of accounts.entries()) {
    if (index > 0 && spacing > 0) await new Promise(resolve => setTimeout(resolve, spacing))
    const base: CheckinRow = {
      region,
      account: account.id.slice(0, 8),
      ...(account.nickname === undefined ? {} : { nickname: account.nickname }),
      ...(typeof account.credential?.source === 'string' ? { source: account.credential.source } : {}),
    }
    if (typeof account.credential?.expiresAtMs !== 'number' || account.credential.expiresAtMs <= nowMs) {
      rows.push({ ...base, status: 'expired' })
      continue
    }
    let status: WorkBuddyCheckinStatus | undefined
    try { status = await client.fetchCheckinStatus(account.credential) }
    catch (error: any) {
      rows.push({ ...base, status: 'error', message: String(error?.message ?? error).slice(0, 160) })
      continue
    }
    if (!status.active) {
      rows.push({ ...base, status: 'inactive', dailyCredit: status.dailyCredit })
      continue
    }
    if (!options.claim || !canClaim(status)) {
      rows.push({
        ...base,
        status: status.todayCheckedIn ? 'already' : 'inactive',
        todayCredit: status.todayCredit,
        dailyCredit: status.dailyCredit,
        streakDays: status.streakDays,
      })
      continue
    }
    try {
      const claimed = await client.claimDailyCheckin(account.credential)
      rows.push({
        ...base,
        status: 'claimed',
        credit: claimed.credit,
        streakDays: claimed.streakDays,
        dailyCredit: status.dailyCredit,
      })
    } catch (error: any) {
      rows.push({ ...base, status: 'error', message: String(error?.message ?? error).slice(0, 160) })
    }
  }
  return rows
}
