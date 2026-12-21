/**
 * ZCode 模型选择器的“显示名 alias”映射。
 *
 * ZCode 的模型下拉框标签**就是 modelId 本身**（personalModelIds / modelRule.modelId），
 * 没有独立的展示名字段。为了让下拉框显示 WorkBuddy 的名字与积分倍率
 * （如 `Deepseek-V4.1-Flash · x0.00`），install 时把这条展示文本登记成 modelId，
 * 同时在本模块的 `model-aliases.json` 里记录 alias → 真实 modelId。
 *
 * 桥在 `/responses` 入口按映射表把 alias 还原成真实 ID 再转发上游：上游业务请求
 * 永远只看到真实 ID。旧会话/自动化里直接保存的真实 ID 依然可用（不在表里就原样放行）。
 *
 * 别名约束来自 ZCode 的选择器解析：它按 `/` 和 `$` 切分 `provider/model$level`，
 * 因此别名里不能出现这两个字符（换成全角形式）。
 */

import { join } from 'node:path'
import { readJsonFile, writeJsonAtomic } from './storage.ts'

export type ModelAliasRegion = 'cn' | 'global'

export interface ModelAliasDocument {
  version: 1
  regions: Partial<Record<ModelAliasRegion, Record<string, string>>>
}

export interface AliasCandidate {
  id: string
  /** Display label from the bridge catalog (`name`, already `模型名 · x倍率`). */
  label?: string
}

export const MODEL_ALIAS_FILE = 'model-aliases.json'

/**
 * Make one display label safe to use as a ZCode modelId: trim, collapse runs of
 * whitespace, drop control characters, and replace the two characters ZCode's
 * picker parser splits on (`/` and `$`). Returns undefined when nothing usable
 * remains.
 */
export function sanitizeModelAlias(label: string | undefined): string | undefined {
  if (label === undefined) return undefined
  const cleaned = label
    .replace(/[\u0000-\u001f\u007f]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/\//gu, '／')
    .replace(/\$/gu, '＄')
  return cleaned === '' ? undefined : cleaned
}

/**
 * Assign one alias per model: the sanitized label when it is unique and cannot
 * be confused with another model's real id, otherwise the model's own id.
 * Returns `id → alias`.
 */
export function assignModelAliases(models: readonly AliasCandidate[]): Map<string, string> {
  const realIds = new Set(models.map(model => model.id))
  const used = new Set<string>()
  const assigned = new Map<string, string>()
  for (const model of models) {
    const candidate = sanitizeModelAlias(model.label)
    const alias = candidate !== undefined && candidate !== model.id && !realIds.has(candidate) && !used.has(candidate)
      ? candidate
      : model.id
    used.add(alias)
    assigned.set(model.id, alias)
  }
  return assigned
}

export function modelAliasPath(stateDir: string): string {
  return join(stateDir, MODEL_ALIAS_FILE)
}

/** Alias → real id table for one region; empty when absent or malformed. */
export async function readModelAliasMap(stateDir: string, region: ModelAliasRegion): Promise<Record<string, string>> {
  const value = await readJsonFile(modelAliasPath(stateDir))
  if (typeof value !== 'object' || value === null) return {}
  const regions = (value as ModelAliasDocument).regions
  if (typeof regions !== 'object' || regions === null) return {}
  const table = regions[region]
  if (typeof table !== 'object' || table === null) return {}
  const result: Record<string, string> = {}
  for (const [alias, id] of Object.entries(table)) {
    if (typeof id === 'string' && id !== '') result[alias] = id
  }
  return result
}

/** Replace one region's alias table, preserving the other region's entries. */
export async function writeModelAliasRegion(
  stateDir: string,
  region: ModelAliasRegion,
  aliases: ReadonlyMap<string, string>,
): Promise<void> {
  const value = await readJsonFile(modelAliasPath(stateDir))
  const doc: ModelAliasDocument = typeof value === 'object' && value !== null && (value as ModelAliasDocument).version === 1
    ? value as ModelAliasDocument
    : { version: 1, regions: {} }
  const regions = typeof doc.regions === 'object' && doc.regions !== null ? doc.regions : {}
  // Only aliases that actually differ from the real id need an entry: a request
  // for an unlisted id passes through unchanged.
  const table: Record<string, string> = {}
  for (const [id, alias] of aliases) if (alias !== id) table[alias] = id
  regions[region] = table
  await writeJsonAtomic(modelAliasPath(stateDir), { version: 1, regions })
}

/** Resolve a requested model name: an alias maps to its real id, anything else passes through. */
export function resolveModelAlias(aliases: Readonly<Record<string, string>>, requested: string): string {
  return aliases[requested] ?? requested
}
