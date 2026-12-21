import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { assignModelAliases, readModelAliasMap, resolveModelAlias, sanitizeModelAlias, writeModelAliasRegion } from '../src/model-aliases.ts'

test('sanitizeModelAlias keeps the display label but removes ZCode picker separators', () => {
  assert.equal(sanitizeModelAlias('Deepseek-V4.1-Flash · x0.00'), 'Deepseek-V4.1-Flash · x0.00')
  assert.equal(sanitizeModelAlias('  Model  A/x  $y  '), 'Model A／x ＄y')
  assert.equal(sanitizeModelAlias('   '), undefined)
  assert.equal(sanitizeModelAlias(undefined), undefined)
})

test('assignModelAliases uses unique labels and falls back to the real id', () => {
  const assigned = assignModelAliases([
    { id: 'hy3', label: 'Hy3 · x0.00' },
    { id: 'glm-5.3', label: 'GLM-5.3 · x0.69' },
    { id: 'dup-a', label: 'Same' },
    { id: 'dup-b', label: 'Same' },
    { id: 'clash', label: 'hy3' },
    { id: 'unnamed' },
  ])
  assert.equal(assigned.get('hy3'), 'Hy3 · x0.00')
  assert.equal(assigned.get('glm-5.3'), 'GLM-5.3 · x0.69')
  assert.equal(assigned.get('dup-a'), 'Same')
  assert.equal(assigned.get('dup-b'), 'dup-b')
  assert.equal(assigned.get('clash'), 'clash')
  assert.equal(assigned.get('unnamed'), 'unnamed')
})

test('alias table roundtrips per region without storing identity aliases', async () => {
  const root = await mkdtemp(join(process.cwd(), '.test-model-aliases-'))
  try {
    await writeModelAliasRegion(root, 'cn', new Map([['hy3', 'Hy3 · x0.00'], ['glm-5.3', 'glm-5.3']]))
    await writeModelAliasRegion(root, 'global', new Map([['gpt-6-sol', 'GPT-6-Sol · x1.33']]))
    assert.deepEqual(await readModelAliasMap(root, 'cn'), { 'Hy3 · x0.00': 'hy3' })
    assert.deepEqual(await readModelAliasMap(root, 'global'), { 'GPT-6-Sol · x1.33': 'gpt-6-sol' })
    const cn = await readModelAliasMap(root, 'cn')
    assert.equal(resolveModelAlias(cn, 'Hy3 · x0.00'), 'hy3')
    assert.equal(resolveModelAlias(cn, 'hy3'), 'hy3')
    assert.equal(resolveModelAlias(cn, 'unknown'), 'unknown')
  } finally { await rm(root, { recursive: true, force: true }) }
})
