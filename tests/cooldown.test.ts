import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { checkCooldown, clearModelCooldown, cooldownKey, recordRateLimit } from '../src/cooldown.ts'

const now = 1_800_000_000_000

test('cooldownKey is stable, anonymous and 24 hex chars', () => {
  const key = cooldownKey('uid-secret')
  assert.match(key, /^[a-f0-9]{24}$/u)
  assert.equal(key, cooldownKey('uid-secret'))
  assert.notEqual(key, cooldownKey('uid-other'))
})

test('6004 records account resetAt and escalates model-wide pause across distinct accounts', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.test-cooldown-'))
  try {
    const base = { stateDir: dir, region: 'global', model: 'kimi-k3.2-flash', nowMs: now }
    assert.equal(await checkCooldown({ ...base, account: 'a' }), undefined)

    // First account: 5 min across-account pause, account reset 1 hour out.
    const first = await recordRateLimit({ ...base, account: 'a', resetAtMs: now + 3_600_000 })
    assert.equal(first, now + 5 * 60_000)
    assert.equal(await checkCooldown({ ...base, account: 'a' }), now + 3_600_000)
    assert.equal(await checkCooldown({ ...base, account: 'b' }), now + 5 * 60_000)

    // Second distinct account within 30 min escalates to 10 min.
    const second = await recordRateLimit({ ...base, account: 'b', resetAtMs: now + 3_600_000 })
    assert.equal(second, now + 10 * 60_000)
    assert.equal(await checkCooldown({ ...base, account: 'c' }), now + 10 * 60_000)

    // A different model is unaffected (6004 is account × model).
    assert.equal(await checkCooldown({ ...base, model: 'hy4.1-flash', account: 'a' }), undefined)

    // Success clears the model-wide pause but keeps each account's own reset.
    await clearModelCooldown({ ...base, nowMs: now + 1000 })
    assert.equal(await checkCooldown({ ...base, account: 'a' }), now + 3_600_000)
    assert.equal(await checkCooldown({ ...base, account: 'b' }), now + 3_600_000)
    assert.equal(await checkCooldown({ ...base, account: 'c' }), undefined)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('malformed sidecar documents are ignored rather than crashing the request', async () => {
  const dir = await mkdtemp(join(process.cwd(), '.test-cooldown-'))
  try {
    await writeFile(join(dir, 'cooldown-global.json'), '{"version":2,"models":{}}')
    assert.equal(await checkCooldown({ stateDir: dir, region: 'global', model: 'x', account: 'a' }), undefined)
    const until = await recordRateLimit({ stateDir: dir, region: 'global', model: 'x', account: 'a', nowMs: now })
    assert.equal(until, now + 5 * 60_000)
  } finally { await rm(dir, { recursive: true, force: true }) }
})
