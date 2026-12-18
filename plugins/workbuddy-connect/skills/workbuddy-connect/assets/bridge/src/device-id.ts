/**
 * 设备标识的**纯计算层**：派生与格式校验，不读盘、不发请求、不认识上游。
 *
 * ## 为什么是派生，而不是真值
 *
 * 官方设备身份只能由客户端的设备 SDK 签发。派生是明确选择"牺牲真实性、换账号
 * 隔离"的那一格（用户确认的口径：**只做虚拟派生值**）：
 *
 *   - 同 uid + 同盐 + 同用途 → 恒同值（跨进程、跨重启、跨插件升级稳定）；
 *   - 异 uid → 互异值（多账号池里一个号一台"虚拟设备"，不共享）；
 *   - 异盐 → 互异值（两个装了本插件的用户，同一个账号不会算出同一个 id）。
 *
 * 盐由 `src/device.ts` 生成本机随机值并持久化，**不是常量**。
 *
 * ## 它不是真实设备
 *
 * 派生值**不含任何来自物理设备的信息**，也与官方 `X-Device-Token` 无关。两者
 * 同时出现在一条请求里等于自证不一致，因此本插件永远不发 `X-Device-Token`——
 * 虚拟档位是互斥的，不能与真 token 叠加。
 *
 * @module workbuddy-connect/device-id
 */

import { createHash } from 'node:crypto'

/** 两个用途，与上游两个头一一对应，绝不混用（`X-Machine-ID` / `X-Session-ID`）。 */
export type WorkBuddyDeviceIdPurpose = 'machine' | 'session'

/** 派生结果的字符数：sha256 取前 18 字节 → 36 个十六进制字符，对齐官方 UUID 形状。 */
export const WORKBUDDY_DEVICE_ID_LENGTH = 36

/** 盐的字符数：32 字节随机 → 64 个十六进制字符。 */
export const WORKBUDDY_DEVICE_SALT_LENGTH = 64

/**
 * 命名空间，且带版本号。
 *
 * 不带命名空间，本插件的派生值可能与另一个工具在同一 uid 上撞成同值；不带版本
 * 号，将来改一次输入格式就会让所有账号**静默换设备**——那正是风控最想抓的
 * device hopping。要改格式，就改这里的 `v1`，并接受"这是一次有意的身份变更"。
 */
const DEVICE_ID_NAMESPACE = 'workbuddy-connect/device/v1'

/** 36 个**小写**十六进制字符，别的一律不认。 */
const DEVICE_ID_PATTERN = /^[0-9a-f]{36}$/u

/** 64 个**小写**十六进制字符。 */
const DEVICE_SALT_PATTERN = /^[0-9a-f]{64}$/u

/**
 * Derive one stable, account-scoped device identifier.
 *
 * `uid` 或盐为空串时返回空串：没有 uid 就没有"这台设备属于哪个账号"可言，
 * 调用方只需"发还是不发"，而"没有 uid"是正常状态，不是异常。
 */
export function deriveDeviceId(uid: string, purpose: WorkBuddyDeviceIdPurpose, salt: string): string {
  if (uid === '' || salt === '') return ''
  return createHash('sha256')
    // `\0` 分隔：uid 里出现冒号或下划线都不会让两个不同账号拼出同一个输入。
    .update(`${DEVICE_ID_NAMESPACE}\0${salt}\0${purpose}\0${uid}`, 'utf8')
    .digest('hex')
    .slice(0, WORKBUDDY_DEVICE_ID_LENGTH)
}

/** Whether `value` is exactly a derived device id (36 lowercase hex). */
export function isDeviceId(value: string): boolean {
  return DEVICE_ID_PATTERN.test(value)
}

/** Whether `value` is exactly a device salt (64 lowercase hex). */
export function isDeviceSalt(value: string): boolean {
  return DEVICE_SALT_PATTERN.test(value)
}
