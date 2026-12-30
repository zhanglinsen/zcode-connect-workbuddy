/**
 * 记录每个区域当日通过桥消耗的真实 WorkBuddy 积分（对齐 dsh 从上游 `usage.credit` 抓取消耗的做法）。
 *
 * 上游 Chat Completions 在结束帧的 `usage.credit` 给出本轮扣除的积分（浮点数，免费模型常为 0）。
 * ZCode 的 Responses 页脚不渲染自定义 usage 字段，所以桥在本地按日期聚合落盘，供 `/status`、
 * `/credits` 与 CLI `credits` 展示。
 */

import { join } from 'node:path'
import { readJsonFile, writeJsonAtomic } from './storage.ts'
import type { WorkBuddyRegion } from './upstream.ts'

export const CREDIT_USAGE_FILE_PREFIX = 'credits-usage-'

export interface CreditUsageDocument {
  version: 1
  /** Asia/Shanghai 日历日 YYYY-MM-DD（CN/Global 积分日界均按国内零点对齐展示）。 */
  day: string
  /** 当日累计消耗积分（已四舍五入到 4 位小数防浮点漂移）。 */
  todaySpent: number
  /** 当日计入的请求次数。 */
  requests: number
  /** 最近一次请求消耗（含日期外的最近一条，方便即时查看）。 */
  last?: { credits: number, model: string, atMs: number, day: string }
}

/** Asia/Shanghai 日历日键（UTC+8 固定偏移，不依赖宿主机时区）。 */
export function shanghaiDayKey(nowMs: number): string {
  const d = new Date(nowMs + 8 * 3600 * 1000)
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  const day = String(d.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** Extract numeric `credit` from an upstream `usage` object, or undefined when absent/invalid. */
export function extractCreditCharge(usage: unknown): number | undefined {
  if (typeof usage !== 'object' || usage === null) return undefined
  const raw = (usage as Record<string, unknown>)['credit']
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return undefined
  return raw
}

export function creditUsagePath(stateDir: string, region: WorkBuddyRegion): string {
  return join(stateDir, `${CREDIT_USAGE_FILE_PREFIX}${region}.json`)
}

export async function readCreditUsage(stateDir: string, region: WorkBuddyRegion, nowMs = Date.now()): Promise<CreditUsageDocument> {
  const today = shanghaiDayKey(nowMs)
  try {
    const raw = await readJsonFile(creditUsagePath(stateDir, region))
    if (typeof raw === 'object' && raw !== null) {
      const doc = raw as Partial<CreditUsageDocument>
      if (doc.day === today && typeof doc.todaySpent === 'number' && typeof doc.requests === 'number') {
        return { version: 1, day: today, todaySpent: doc.todaySpent, requests: doc.requests, ...(doc.last !== undefined ? { last: doc.last } : {}) }
      }
      // Day rolled over: report 0 spent today while keeping the last request summary.
      return { version: 1, day: today, todaySpent: 0, requests: 0, ...(doc.last !== undefined ? { last: doc.last } : {}) }
    }
  } catch {
    // Missing or unreadable file starts clean.
  }
  return { version: 1, day: today, todaySpent: 0, requests: 0 }
}

/** Record one completed request's charge and persist atomically. Returns the updated document. */
export async function recordCreditCharge(
  stateDir: string,
  region: WorkBuddyRegion,
  credits: number | undefined,
  model: string,
  nowMs = Date.now(),
): Promise<CreditUsageDocument> {
  const current = await readCreditUsage(stateDir, region, nowMs)
  const next: CreditUsageDocument = credits === undefined
    ? current
    : {
        ...current,
        todaySpent: Math.round((current.todaySpent + credits) * 10000) / 10000,
        requests: current.requests + 1,
        last: { credits, model, atMs: nowMs, day: current.day },
      }
  if (credits !== undefined) {
    await writeJsonAtomic(creditUsagePath(stateDir, region), next).catch(() => {})
  }
  return next
}
