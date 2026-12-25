/**
 * 账号 × 模型维度的限流冷却（对齐 dsh 5.43.3 的 6004 连锁限流保护口径）。
 *
 * 上游 6004 是「账号 × 模型」的窗口额度：一个账号被限流不代表它在其他模型上
 * 也被限流，也不代表整账号不可用。本模块把冷却存成按区域独立的 sidecar 文件
 * `<stateDir>/cooldown-<region>.json`（只含匿名哈希键与时间戳，不含 token / uid /
 * 昵称 / 请求内容），跨进程共享，供桥在选号与换号时查询。
 */

import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { readJsonFile, writeJsonAtomic } from './storage.ts'

export const COOLDOWN_UNKNOWN_MS = 30 * 60_000
/** 30 分钟内每多一个不同账号触发 6004，按 5/10/20/40/60 分钟阶梯升级。 */
export const COOLDOWN_STEPS_MS = [5, 10, 20, 40, 60].map(minutes => minutes * 60_000)
const WINDOW_MS = 30 * 60_000
const MAX_MODELS = 200

/** 匿名键：模型 id 或账号指纹，避免把敏感值写进磁盘。 */
export function cooldownKey(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 24)
}

interface Gate {
  /** 该模型跨账号的暂停截止时间；0 = 开放。 */
  until: number
  /** 最近 30 分钟内触发过 6004 的账号键 → 触发时刻。 */
  hits: Record<string, number>
  /** 每个账号在该模型上被上游限流到的截止时间。 */
  resets: Record<string, number>
}

interface CooldownDocument {
  version: 1
  models: Record<string, Gate>
}

function cooldownPath(stateDir: string, region: 'cn' | 'global'): string {
  return join(stateDir, `cooldown-${region}.json`)
}

function validMap<T>(map: unknown, valid: (value: T) => boolean): map is Record<string, T> {
  return typeof map === 'object' && map !== null && !Array.isArray(map)
    && Object.entries(map).every(([key, value]) => /^[a-f0-9]{24}$/.test(key) && valid(value as T))
}

async function load(path: string): Promise<Record<string, Gate>> {
  const raw = await readJsonFile(path)
  if (raw === undefined) return {}
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const doc = raw as Partial<CooldownDocument>
  if (doc.version !== 1 || !validMap(doc.models, gate =>
    gate !== null && typeof gate === 'object'
    && Number.isSafeInteger(gate.until)
    && validMap(gate.hits, v => Number.isSafeInteger(v))
    && validMap(gate.resets, v => Number.isSafeInteger(v)))) return {}
  return doc.models
}

function prune(models: Record<string, Gate>, nowMs: number): void {
  for (const [id, gate] of Object.entries(models)) {
    for (const [account, hit] of Object.entries(gate.hits)) if (hit + WINDOW_MS <= nowMs) delete gate.hits[account]
    for (const [account, reset] of Object.entries(gate.resets)) if (reset <= nowMs) delete gate.resets[account]
    if (gate.until <= nowMs && !Object.keys(gate.hits).length && !Object.keys(gate.resets).length) delete models[id]
  }
  for (const id of Object.keys(models).sort().slice(0, -MAX_MODELS)) delete models[id]
}

/** 账号级与模型级的合并阻断截止时间；undefined = 当前可用。 */
export function blockedUntil(gate: Gate | undefined, accountKey: string | undefined, nowMs: number): number | undefined {
  if (gate === undefined) return undefined
  const reset = accountKey === undefined ? 0 : gate.resets[accountKey] ?? 0
  const until = Math.max(gate.until, reset)
  return until > nowMs ? until : undefined
}

/**
 * 记录一次 6004 限流，返回该模型跨账号的暂停截止时间。
 *
 * `resetAtMs` 来自上游错误体的 `resetAt` / `will reset at … UTC+8` 句子；
 * 解析不出时退回 `nowMs + COOLDOWN_UNKNOWN_MS`（30 分钟）。
 */
export async function recordRateLimit(options: {
  stateDir: string
  region: 'cn' | 'global'
  model: string
  account: string
  resetAtMs?: number
  nowMs?: number
}): Promise<number> {
  const nowMs = options.nowMs ?? Date.now()
  const path = cooldownPath(options.stateDir, options.region)
  const modelKey = cooldownKey(options.model)
  const accountKey = cooldownKey(options.account)
  const models = await load(path)
  prune(models, nowMs)
  const gate: Gate = models[modelKey] ?? { until: 0, hits: {}, resets: {} }
  const reset = Math.ceil(options.resetAtMs ?? 0)
  if (Number.isSafeInteger(reset) && reset > nowMs) gate.resets[accountKey] = Math.max(gate.resets[accountKey] ?? 0, reset)
  const duplicate = gate.hits[accountKey] !== undefined
  gate.hits[accountKey] = nowMs
  if (!duplicate || gate.until <= nowMs) {
    const stepIndex = Math.min(Object.keys(gate.hits).length, COOLDOWN_STEPS_MS.length) - 1
    gate.until = Math.max(gate.until, nowMs + COOLDOWN_STEPS_MS[stepIndex]!)
  }
  models[modelKey] = gate
  await writeJsonAtomic(path, { version: 1, models } satisfies CooldownDocument).catch(() => undefined)
  return gate.until
}

/** 读取当前账号在该模型上的阻断截止时间；undefined = 可以发送。 */
export async function checkCooldown(options: {
  stateDir: string
  region: 'cn' | 'global'
  model: string
  account?: string
  nowMs?: number
}): Promise<number | undefined> {
  const nowMs = options.nowMs ?? Date.now()
  const models = await load(cooldownPath(options.stateDir, options.region))
  return blockedUntil(models[cooldownKey(options.model)], options.account === undefined ? undefined : cooldownKey(options.account), nowMs)
}

/** 成功响应后解除该模型的跨账号暂停（保留已记录的账号级 resetAt 截止时间）。 */
export async function clearModelCooldown(options: {
  stateDir: string
  region: 'cn' | 'global'
  model: string
  nowMs?: number
}): Promise<void> {
  const nowMs = options.nowMs ?? Date.now()
  const path = cooldownPath(options.stateDir, options.region)
  const models = await load(path)
  const gate = models[cooldownKey(options.model)]
  if (gate === undefined) return
  gate.until = 0
  // Keep the 30-minute sliding hit window (for escalation) until prune() drops
  // it naturally; blockedUntil() only considers `until` and `resets`.
  await writeJsonAtomic(path, { version: 1, models } satisfies CooldownDocument).catch(() => undefined)
}
