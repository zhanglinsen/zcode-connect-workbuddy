/**
 * Read-only view of the sibling `dsh-connect-workbuddy` plugin's credential
 * vault (`$DSH_HOME/workbuddy-vault/<region>/*.json`, default `~/.dsh`).
 *
 * The dsh plugin keeps one file per account and refreshes its own plugin-owned
 * entries on a schedule. The ZCode bridge only READS these files as a fallback
 * when the WorkBuddy desktop app is signed out, and never refreshes them: a
 * refresh rotates the refresh token and would sign the dsh plugin out (and
 * vice versa).
 */

import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { regionOf, type WorkBuddyCredential, type WorkBuddyRegion } from './auth.ts'

export interface DshVaultAccount {
  /** Stable account id (the vault file stem). */
  id: string
  credential: WorkBuddyCredential
  /** `owner` recorded by dsh: 'plugin' | 'import' | 'desktop', when present. */
  owner?: string
}

export interface DshHomeOptions {
  home?: string
  env?: NodeJS.ProcessEnv
}

/** dsh's home: `$DSH_HOME` when set, else `~/.dsh` (same precedence as dsh). */
export function dshHome(options: DshHomeOptions = {}): string {
  const env = options.env ?? process.env
  const fromEnv = env['DSH_HOME']?.trim()
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv
  return join(options.home ?? homedir(), '.dsh')
}

/** Vault directory for one region inside dsh's home. */
export function dshVaultDir(region: WorkBuddyRegion, options: DshHomeOptions = {}): string {
  return join(dshHome(options), 'workbuddy-vault', region)
}

/** Pool fact file dsh writes beside the vault (`<dsh home>/.workbuddy-pool.<region>.json`). */
export function dshPoolMetaPath(region: WorkBuddyRegion, options: DshHomeOptions = {}): string {
  return join(dshHome(options), `.workbuddy-pool.${region}.json`)
}

/** Vault timestamps are seconds (the desktop document shape); accept ms too. */
function vaultExpiryToMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0
  return value > 1e12 ? value : value * 1000
}

/**
 * Parse one vault document (`{version:1, auth:{...}, account:{...}}`).
 * Returns undefined for other versions or documents without a token/domain.
 */
export function parseDshVaultDocument(text: string): { credential: WorkBuddyCredential, owner?: string } | undefined {
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return undefined }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const document = parsed as Record<string, unknown>
  if (document['version'] !== 1) return undefined
  const auth = document['auth']
  if (typeof auth !== 'object' || auth === null || Array.isArray(auth)) return undefined
  const authRecord = auth as Record<string, unknown>
  const account = typeof document['account'] === 'object' && document['account'] !== null
    ? document['account'] as Record<string, unknown> : {}
  const accessToken = typeof authRecord['accessToken'] === 'string' ? authRecord['accessToken'] : ''
  const domain = typeof authRecord['domain'] === 'string' ? authRecord['domain'] : ''
  if (accessToken === '' || domain === '') return undefined
  const uid = typeof account['uid'] === 'string' ? account['uid'] : ''
  const enterpriseId = typeof account['enterpriseId'] === 'string' && account['enterpriseId'] !== ''
    ? account['enterpriseId'] : undefined
  const nickname = typeof account['nickname'] === 'string' && account['nickname'] !== ''
    ? account['nickname'] : undefined
  const refreshExpiresAtMs = vaultExpiryToMs(authRecord['refreshExpiresAt'])
  const credential: WorkBuddyCredential = {
    accessToken,
    refreshToken: typeof authRecord['refreshToken'] === 'string' ? authRecord['refreshToken'] : '',
    expiresAtMs: vaultExpiryToMs(authRecord['expiresAt']),
    ...(refreshExpiresAtMs > 0 ? { refreshExpiresAtMs } : {}),
    domain,
    uid,
    ...(enterpriseId === undefined ? {} : { enterpriseId }),
    ...(nickname === undefined ? {} : { nickname }),
    source: 'dsh-vault',
  }
  const owner = typeof document['owner'] === 'string' && document['owner'] !== '' ? document['owner'] : undefined
  return { credential, ...(owner === undefined ? {} : { owner }) }
}

/** Read every account document of one region from the vault (dotfiles skipped). */
export async function readDshVaultAccounts(
  region: WorkBuddyRegion,
  options: DshHomeOptions & { dir?: string } = {},
): Promise<DshVaultAccount[]> {
  const dir = options.dir ?? dshVaultDir(region, options)
  let names: string[]
  try { names = await readdir(dir) } catch { return [] }
  const accounts: DshVaultAccount[] = []
  for (const name of names.sort()) {
    if (name.startsWith('.') || !name.endsWith('.json')) continue
    let text: string
    try { text = await readFile(join(dir, name), 'utf8') } catch { continue }
    const parsed = parseDshVaultDocument(text)
    if (parsed === undefined) continue
    if (regionOf(parsed.credential.domain) !== region) continue
    accounts.push({
      id: name.slice(0, -'.json'.length),
      credential: parsed.credential,
      ...(parsed.owner === undefined ? {} : { owner: parsed.owner }),
    })
  }
  return accounts
}

/** What dsh's pool fact file tells us about which account is currently preferred. */
export interface DshPoolMeta {
  rotationAccountId?: string
  creditsById: Record<string, number>
}

function poolMetaPathForVaultDir(vaultDir: string, region: WorkBuddyRegion): string {
  return join(dirname(dirname(vaultDir)), `.workbuddy-pool.${region}.json`)
}

/** Read dsh's pool metadata (rotation + last known credits); absent file reads as empty. */
export async function readDshPoolMeta(
  region: WorkBuddyRegion,
  options: DshHomeOptions & { vaultDir?: string } = {},
): Promise<DshPoolMeta> {
  const path = options.vaultDir === undefined
    ? dshPoolMetaPath(region, options)
    : poolMetaPathForVaultDir(options.vaultDir, region)
  let parsed: unknown
  try { parsed = JSON.parse(await readFile(path, 'utf8')) } catch { return { creditsById: {} } }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { creditsById: {} }
  const record = parsed as Record<string, unknown>
  const rotation = record['rotation']
  const rotationAccountId = typeof rotation === 'object' && rotation !== null
    && typeof (rotation as Record<string, unknown>)['accountId'] === 'string'
    ? (rotation as Record<string, unknown>)['accountId'] as string
    : undefined
  const creditsById: Record<string, number> = {}
  const credits = record['credits']
  if (typeof credits === 'object' && credits !== null && !Array.isArray(credits)) {
    for (const [id, entry] of Object.entries(credits as Record<string, unknown>)) {
      if (typeof entry !== 'object' || entry === null) continue
      const snapshot = (entry as Record<string, unknown>)['credits']
      if (typeof snapshot !== 'object' || snapshot === null) continue
      const total = (snapshot as Record<string, unknown>)['total']
      if (typeof total === 'number' && Number.isFinite(total)) creditsById[id] = total
    }
  }
  return {
    ...(rotationAccountId === undefined || rotationAccountId === '' ? {} : { rotationAccountId }),
    creditsById,
  }
}

/**
 * Order vault accounts for use: usable before expired, dsh's current rotation
 * account first, then more credits, later expiry, and the id as tie-breaker.
 */
export function rankDshVaultAccounts(
  accounts: readonly DshVaultAccount[],
  meta: DshPoolMeta,
  nowMs: number = Date.now(),
): DshVaultAccount[] {
  const rows = accounts.map(account => ({
    account,
    usable: account.credential.expiresAtMs > nowMs + 30_000,
    rotation: meta.rotationAccountId === account.id,
    credits: meta.creditsById[account.id] ?? 0,
    expiresAtMs: account.credential.expiresAtMs,
  }))
  rows.sort((left, right) => {
    if (left.usable !== right.usable) return left.usable ? -1 : 1
    if (left.rotation !== right.rotation) return left.rotation ? -1 : 1
    if (left.credits !== right.credits) return right.credits - left.credits
    if (left.expiresAtMs !== right.expiresAtMs) return right.expiresAtMs - left.expiresAtMs
    return left.account.id < right.account.id ? -1 : left.account.id > right.account.id ? 1 : 0
  })
  return rows.map(row => row.account)
}
