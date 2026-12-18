import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deriveDeviceId, isDeviceId, isDeviceSalt, WORKBUDDY_DEVICE_ID_LENGTH } from '../src/device-id.ts'
import { deviceEnabled, deviceHeadersFor, loadDeviceSalt, setDeviceEnabled } from '../src/device.ts'
import { WorkBuddyUpstreamClient } from '../src/upstream.ts'

const SALT_A = 'a'.repeat(64)
const SALT_B = 'b'.repeat(64)

test('derive: deterministic per uid+salt+purpose, separated across all three axes', () => {
  const machine = deriveDeviceId('u-1', 'machine', SALT_A)
  const session = deriveDeviceId('u-1', 'session', SALT_A)
  // 恒定
  assert.equal(deriveDeviceId('u-1', 'machine', SALT_A), machine)
  // 用途分离：machine 与 session 永不同值
  assert.notEqual(machine, session)
  // 账号分离：不同 uid 不共享"设备"
  assert.notEqual(deriveDeviceId('u-2', 'machine', SALT_A), machine)
  // 盐分离：不同装机的同账号不同值
  assert.notEqual(deriveDeviceId('u-1', 'machine', SALT_B), machine)
  // 形状：36 位小写十六进制
  assert.equal(machine.length, WORKBUDDY_DEVICE_ID_LENGTH)
  assert.ok(isDeviceId(machine))
  // 没有 uid 就没有设备可言
  assert.equal(deriveDeviceId('', 'machine', SALT_A), '')
  assert.equal(deriveDeviceId('u-1', 'machine', ''), '')
})

test('validators: exact shapes only', () => {
  assert.ok(isDeviceSalt(SALT_A))
  assert.ok(!isDeviceSalt('a'.repeat(63)))
  assert.ok(!isDeviceSalt('A'.repeat(64)))
  assert.ok(!isDeviceId('z'.repeat(36)))
  assert.ok(!isDeviceId(machineWithHyphens()))
})

function machineWithHyphens(): string {
  return 'aaaaaaaa-bbbb-cccc-dddd-eeeeffffeeee'
}

test('device io: salt persists, switch flips, headers appear only when enabled', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb-device-'))
  const credential = {
    accessToken: 'at', refreshToken: 'rt', expiresAtMs: Date.now() + 60_000,
    domain: 'www.codebuddy.cn', uid: 'u-1', source: 'desktop' as const,
  }
  // 默认关闭：不发设备头
  assert.equal(await deviceEnabled(dir), false)
  assert.deepEqual(await deviceHeadersFor(dir, credential), {})
  // 打开后：两个头都在，且每次请求同值（账号级恒定）
  await setDeviceEnabled(dir, true)
  const headers = await deviceHeadersFor(dir, credential)
  assert.equal(headers['X-Machine-ID'], deriveDeviceId('u-1', 'machine', await loadDeviceSalt(dir)))
  assert.equal(headers['X-Session-ID'], deriveDeviceId('u-1', 'session', await loadDeviceSalt(dir)))
  assert.notEqual(headers['X-Machine-ID'], headers['X-Session-ID'])
  // 再读一遍：盐不变（不会每次重新生成）
  const saltAgain = await loadDeviceSalt(dir)
  assert.equal(await loadDeviceSalt(dir), saltAgain)
  assert.ok(isDeviceSalt(saltAgain))
  // 关闭后回到空
  await setDeviceEnabled(dir, false)
  assert.deepEqual(await deviceHeadersFor(dir, credential), {})
})

test('chat carries device pair only when the resolver provides one; refresh never does', async () => {
  const machine = deriveDeviceId('u-1', 'machine', SALT_A)
  const session = deriveDeviceId('u-1', 'session', SALT_A)
  const original = globalThis.fetch
  const calls: Array<{ url: string, init: RequestInit }> = []
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), init: init ?? {} })
    if (String(url).endsWith('/v2/chat/completions')) {
      return new Response('data: {}\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }
    return Response.json({ code: 0, data: { accessToken: 'renewed' } })
  }) as typeof fetch
  try {
    const credential = {
      accessToken: 'at', refreshToken: 'rt', expiresAtMs: Date.now() + 60_000,
      domain: 'www.codebuddy.cn', uid: 'u-1', source: 'desktop' as const,
    }
    const enabled = new WorkBuddyUpstreamClient({ device: async () => ({ 'X-Machine-ID': machine, 'X-Session-ID': session }) })
    await enabled.chatStream(credential, '{}')
    const chat = calls[0]
    const chatHeaders = new Headers(chat.init.headers as HeadersInit)
    assert.equal(chatHeaders.get('X-Machine-ID'), machine)
    assert.equal(chatHeaders.get('X-Session-ID'), session)
    await enabled.refreshToken(credential)
    // refresh 是"失败即掉登录"的一跳：字节永远不变，不带设备头
    const refreshHeaders = new Headers(calls[1].init.headers as HeadersInit)
    assert.equal(refreshHeaders.get('X-Machine-ID'), null)
    assert.equal(refreshHeaders.get('X-Session-ID'), null)
    // 未注入解析器（默认）：chat 也不带
    const plain = new WorkBuddyUpstreamClient()
    await plain.chatStream(credential, '{}')
    const plainHeaders = new Headers(calls[2].init.headers as HeadersInit)
    assert.equal(plainHeaders.get('X-Machine-ID'), null)
  } finally { globalThis.fetch = original }
})
