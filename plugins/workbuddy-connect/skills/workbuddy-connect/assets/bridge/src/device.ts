/**
 * 设备标识的**IO 层**：本机盐的生成与持久化、启用开关、出站头构造。
 *
 * 设计口径（用户确认）：**只做虚拟派生值**。本模块生成的头只有
 * `X-Machine-ID` / `X-Session-ID` 两个，且只出现在 chat 与 billing 两族请求上；
 * refresh 的字节永远不变（它是"失败即掉登录"的一跳），目录读取不加（元数据
 * 读，加了只是多几个可比对落点）。
 *
 * 盐与开关各自一个文件，都在桥自己的状态目录里：
 *   - `device-salt.json` `{ salt }`——首次使用时生成本机随机值，之后恒定；
 *   - `device.json` `{ enabled }`——默认缺文件 = 关闭。
 *
 * 删除这两个文件就回到"无设备头"状态，不影响登录与凭据。
 *
 * @module workbuddy-connect/device
 */

import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import type { WorkBuddyCredential } from './auth.ts'
import { deriveDeviceId, isDeviceSalt } from './device-id.ts'
import { readJsonFile, writeJsonAtomic } from './storage.ts'

/** 出站请求携带的设备标识对；空对象 = 这条请求不发设备头。 */
export interface WorkBuddyDeviceHeaders {
  'X-Machine-ID'?: string
  'X-Session-ID'?: string
}

export interface WorkBuddyDeviceProfile {
  enabled: boolean
  salt: string
}

function saltPath(stateDir: string): string { return join(stateDir, 'device-salt.json') }
function profilePath(stateDir: string): string { return join(stateDir, 'device.json') }

/** 读本机盐；没有就生成一个（64 位十六进制）并持久化。生成失败返回空串（=不发头）。 */
export async function loadDeviceSalt(stateDir: string): Promise<string> {
  const raw = await readJsonFile(saltPath(stateDir))
  const existing = typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)['salt'] : undefined
  if (typeof existing === 'string' && isDeviceSalt(existing)) return existing
  const generated = randomBytes(32).toString('hex')
  try { await writeJsonAtomic(saltPath(stateDir), { salt: generated }) } catch { return '' }
  return generated
}

/** 读启用开关：文件缺失、损坏或 enabled !== true 一律视为关闭。 */
export async function deviceEnabled(stateDir: string): Promise<boolean> {
  const raw = await readJsonFile(profilePath(stateDir))
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    && (raw as Record<string, unknown>)['enabled'] === true
}

/** 显式写启用开关（CLI `device on|off` 用）。 */
export async function setDeviceEnabled(stateDir: string, enabled: boolean): Promise<void> {
  await writeJsonAtomic(profilePath(stateDir), { enabled })
}

/**
 * 一次出站请求的设备头：关闭、盐缺失或凭据没有 uid 时返回空对象。
 * 每个账号得到自己的一对"虚拟设备"，互不共享；同一账号跨请求恒定。
 */
export async function deviceHeadersFor(stateDir: string, credential: WorkBuddyCredential): Promise<WorkBuddyDeviceHeaders> {
  if (credential.uid === '') return {}
  if (!await deviceEnabled(stateDir)) return {}
  const salt = await loadDeviceSalt(stateDir)
  if (salt === '') return {}
  return {
    'X-Machine-ID': deriveDeviceId(credential.uid, 'machine', salt),
    'X-Session-ID': deriveDeviceId(credential.uid, 'session', salt),
  }
}
