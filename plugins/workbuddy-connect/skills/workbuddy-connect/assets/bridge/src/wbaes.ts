/**
 * Decrypt WorkBuddy desktop `{$wbEncrypted:1, envelope}` credential fields.
 *
 * WorkBuddy 5.6.2+ stores auth tokens as AES-256-GCM envelopes instead of
 * plain strings. The at-rest key lives inside the app's own Electron runtime
 * (a `workbuddy_storage` linked binding), so the only supported way to get it
 * is to spawn the app binary once with `-e` and read the helper's stdout.
 *
 * This module is a local addition: upstream `opencodex-workbuddy-connect`
 * expects a plain `accessToken` string and reports `signed-out` otherwise.
 *
 * Nothing is written by this module; it only reads the desktop auth file and
 * spawns the app binary read-only. No token is persisted or logged.
 */

import { createDecipheriv, createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
// `access` 在这里是 await 的：必须取 promises 版。node:fs 的回调版被 await 时
// 会同步抛 ERR_INVALID_ARG_TYPE（"cb" must be function），让 protectorKeyFor
// 静默跳过所有候选、解封永远失败且不留任何痕迹（v2.4.0 引入的真实事故）。
import { access, constants } from 'node:fs/promises'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'

/** The helper script: runs inside WorkBuddy's Electron as plain Node. */
const HELPER_SCRIPT =
  'process.stdout.write(String(process._linkedBinding("electron_browser_workbuddy_storage").loggerGet()))'

const HELPER_TIMEOUT_MS = 15_000

/** Matches the app's `buildAuthenticatedContextAad` for field envelopes. */
function buildAuthenticatedContextAad(keyId: string, suite: number): Buffer {
  const prefix = Buffer.from('WB-AAD\0', 'ascii')
  const lengthPrefixed = (value: string): Buffer => {
    const bytes = Buffer.from(value, 'utf8')
    const header = Buffer.allocUnsafe(4)
    header.writeUInt32BE(bytes.length)
    return Buffer.concat([header, bytes])
  }
  const suiteBytes = Buffer.allocUnsafe(4)
  suiteBytes.writeUInt32BE(suite)
  return Buffer.concat([
    prefix,
    Buffer.from([1]),
    lengthPrefixed('WBEV1'),
    lengthPrefixed('sym-v1'),
    suiteBytes,
    lengthPrefixed(keyId),
    Buffer.from([2]),
    Buffer.from([0]),
    Buffer.from([0]),
  ])
}

/** Derive the protector key the same way the app does. */
function deriveProtectorKey(secret: string): Buffer {
  return createHash('sha256').update(secret, 'utf8').digest()
}

function keyIdOf(key: Buffer): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16)
}

interface ParsedEnvelope {
  readonly suite: number
  readonly keyId: string
  readonly nonce: Buffer
  readonly authTag: Buffer
  readonly ciphertext: Buffer
}

function parseEnvelope(wrapped: unknown): ParsedEnvelope | undefined {
  if (typeof wrapped !== 'object' || wrapped === null) return undefined
  const record = wrapped as Record<string, unknown>
  if (record['$wbEncrypted'] !== 1 || typeof record['envelope'] !== 'string') return undefined
  let parts: Record<string, unknown>
  try {
    parts = JSON.parse(Buffer.from(record['envelope'], 'base64').toString('utf8')) as Record<string, unknown>
  } catch {
    return undefined
  }
  if (typeof parts['keyId'] !== 'string' || !/^[0-9a-f]{16}$/u.test(parts['keyId'])) return undefined
  if (typeof parts['nonce'] !== 'string' || typeof parts['authTag'] !== 'string'
    || typeof parts['ciphertext'] !== 'string') return undefined
  const suite = typeof parts['suite'] === 'number' ? parts['suite'] : 1
  return {
    suite,
    keyId: parts['keyId'],
    nonce: Buffer.from(parts['nonce'], 'base64'),
    authTag: Buffer.from(parts['authTag'], 'base64'),
    ciphertext: Buffer.from(parts['ciphertext'], 'base64'),
  }
}

function openField(key: Buffer, envelope: ParsedEnvelope): string | undefined {
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, envelope.nonce, { authTagLength: 16 })
    decipher.setAAD(buildAuthenticatedContextAad(envelope.keyId, envelope.suite))
    decipher.setAuthTag(envelope.authTag)
    return Buffer.concat([decipher.update(envelope.ciphertext), decipher.final()]).toString('utf8')
  } catch {
    return undefined
  }
}

/** Filesystem seams so platform discovery is testable on any host. */
export interface HelperDiscoveryProbe {
  readonly exists?: (path: string) => boolean
  readonly readFile?: (path: string) => string | undefined
  readonly readDir?: (path: string) => readonly string[]
}

export interface HelperDiscoveryOptions extends HelperDiscoveryProbe {
  platform?: NodeJS.Platform
  home?: string
  env?: NodeJS.ProcessEnv
}

/** Environment override pointing at the WorkBuddy executable. */
export const WORKBUDDY_ELECTRON_PATH_ENV = 'WORKBUDDY_ELECTRON_PATH'

/**
 * Known names of the Real Electron binary inside a Windows versioned install.
 * The install root's `WorkBuddy.exe` is only a .NET bootstrapper (stub) in
 * 5.12.x; the real build lives in `versions\<ver>\WorkBuddy-app.exe` and is the
 * only one whose `loggerGet()` native binding answers.
 */
const VERSIONED_EXE_NAMES = ['WorkBuddy-app.exe', 'WorkBuddy.exe', 'WorkBuddyAI.exe'] as const

/** macOS bundle names (domestic first, then international). */
const MACOS_BUNDLE_NAMES = ['WorkBuddy.app', 'WorkBuddy AI.app'] as const

/** Bundle-identifier prefixes that confirm a discovered bundle is WorkBuddy. */
const MACOS_BUNDLE_ID_PREFIXES = ['com.tencent.workbuddy', 'com.workbuddy'] as const

function defaultExists(path: string): boolean {
  try { return existsSync(path) } catch { return false }
}

function defaultReadFile(path: string): string | undefined {
  try { return readFileSync(path, 'utf8') } catch { return undefined }
}

function defaultReadDir(path: string): string[] {
  try { return readdirSync(path) } catch { return [] }
}

/** Resolve a Windows candidate that may be the 5.12.x stub to the real Electron build. */
function resolveWindowsExecutable(
  executable: string,
  exists: (path: string) => boolean,
  readFile: (path: string) => string | undefined,
  readDir: (path: string) => readonly string[],
): string {
  const install = win32.dirname(executable)
  // A real Electron build sits next to app.asar; anything else is the stub.
  if (exists(win32.join(install, 'resources', 'app.asar'))) return executable
  const versionsDir = win32.join(install, 'versions')
  const names = VERSIONED_EXE_NAMES.map(n => n.toLowerCase())
  // Route 1: activation.record line 4 is the healthy version.
  const record = readFile(win32.join(install, 'activation.record'))
  if (record !== undefined) {
    const version = record.split(/\r?\n/u)[3]?.trim()
    if (version !== undefined && /^\d[\w.\-+]*$/u.test(version)) {
      for (const name of VERSIONED_EXE_NAMES) {
        const candidate = win32.join(versionsDir, version, name)
        if (exists(candidate)) return candidate
      }
    }
  }
  // Route 2: versions\*\.versioned-layout-complete.json carries { version, executable }.
  for (const entry of readDir(versionsDir)) {
    if (entry.startsWith('.')) continue
    const layout = readFile(win32.join(versionsDir, entry, '.versioned-layout-complete.json'))
    if (layout === undefined) continue
    try {
      const parsed = JSON.parse(layout) as { version?: unknown; executable?: unknown }
      if (typeof parsed.version !== 'string' || typeof parsed.executable !== 'string') continue
      const base = win32.basename(parsed.executable)
      if (!names.includes(base.toLowerCase())) continue
      const candidate = win32.join(versionsDir, parsed.version, base)
      if (exists(candidate)) return candidate
    } catch {
      // Malformed layout file: skip, another route may still answer.
    }
  }
  return executable
}

/** Executable inside a macOS app bundle, confirmed by CFBundleIdentifier. */
function macosBundleExecutable(
  bundle: string,
  readFile: (path: string) => string | undefined,
): string | undefined {
  const plist = readFile(posix.join(bundle, 'Contents', 'Info.plist'))
  if (plist === undefined) return undefined
  const identifier = /<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>([^<]*)<\/string>/u.exec(plist)?.[1]?.trim().toLowerCase()
  if (identifier === undefined || identifier === '') return undefined
  if (!MACOS_BUNDLE_ID_PREFIXES.some(prefix => identifier === prefix || identifier.startsWith(`${prefix}.`))) return undefined
  const executable = /<key>\s*CFBundleExecutable\s*<\/key>\s*<string>([^<]*)<\/string>/u.exec(plist)?.[1]?.trim()
  if (executable === undefined || executable === '' || /[\\/]/u.test(executable)) return undefined
  return posix.join(bundle, 'Contents', 'MacOS', executable)
}

/**
 * Candidate app binaries able to run the helper, most specific first.
 *
 * `WORKBUDDY_ELECTRON_PATH` always comes first and is never overridden by
 * discovery. Platform defaults cover Windows (including the 5.12.x versioned
 * layout) and macOS (app bundles, confirming the bundle identity before it is
 * ever executed). Linux only has the env override: no verified default layout.
 */
export function helperCandidates(options: HelperDiscoveryOptions = {}): string[] {
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()
  const env = options.env ?? process.env
  const exists = options.exists ?? defaultExists
  const readFile = options.readFile ?? defaultReadFile
  const readDir = options.readDir ?? defaultReadDir
  const out: string[] = []
  const explicit = env[WORKBUDDY_ELECTRON_PATH_ENV]?.trim()
  if (explicit !== undefined && explicit !== '') out.push(explicit)

  if (platform === 'win32') {
    const local = env['LOCALAPPDATA']?.trim() || win32.join(home, 'AppData', 'Local')
    const programFiles = env['ProgramFiles']?.trim() || 'C:\\Program Files'
    const programFilesX86 = env['ProgramFiles(x86)']?.trim()
    const bases = [local, programFiles, programFilesX86].filter((v): v is string => v !== undefined && v !== '')
    const subdirectories = [['Programs', 'WorkBuddy'], ['Programs', 'WorkBuddy AI'], ['WorkBuddy'], ['WorkBuddy AI']]
    const names = ['WorkBuddy.exe', 'WorkBuddyAI.exe']
    for (const base of bases) {
      for (const sub of subdirectories) {
        for (const name of names) {
          const candidate = win32.join(base, ...sub, name)
          if (!exists(candidate)) continue
          const resolved = resolveWindowsExecutable(candidate, exists, readFile, readDir)
          if (!out.includes(resolved)) out.push(resolved)
        }
      }
    }
  } else if (platform === 'darwin') {
    const applications = ['/Applications', posix.join(home, 'Applications')]
    const bundles: string[] = []
    for (const dir of applications) {
      for (const name of MACOS_BUNDLE_NAMES) bundles.push(posix.join(dir, name))
    }
    // The app may be filed one level below an applications directory.
    for (const dir of applications) {
      for (const entry of readDir(dir)) {
        for (const name of MACOS_BUNDLE_NAMES) bundles.push(posix.join(dir, entry, name))
      }
    }
    for (const bundle of bundles) {
      const executable = macosBundleExecutable(bundle, readFile)
      if (executable !== undefined && exists(executable)) out.push(executable)
    }
  }
  return [...new Set(out)]
}

async function spawnHelper(binary: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value: string | undefined): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    // Under a scheduled task the child may never start or never exit, and
    // execFile's own timeout only covers a running process. Race it against
    // a wall clock so a hung spawn cannot block a bridge request forever.
    const timer = setTimeout(() => finish(undefined), HELPER_TIMEOUT_MS)
    timer.unref?.()
    execFile(
      binary,
      ['-e', HELPER_SCRIPT],
      {
        timeout: HELPER_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        // Without this the Electron binary boots its own GUI instead of acting
        // as a plain Node host, and never prints the helper payload.
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      },
      (error, stdout) => {
        if (error !== null || typeof stdout !== 'string' || stdout === '') {
          finish(undefined)
          return
        }
        finish(stdout)
      },
    )
  })
}

async function protectorKeyFor(requested: readonly string[]): Promise<Buffer | undefined> {
  if (requested.length === 0) return undefined
  for (const binary of helperCandidates()) {
    try {
      await access(binary, constants.X_OK)
    } catch {
      continue
    }
    const stdout = await spawnHelper(binary)
    if (stdout === undefined) continue
    let payload: Record<string, unknown>
    try {
      payload = JSON.parse(stdout) as Record<string, unknown>
    } catch {
      continue
    }
    if (payload['version'] !== 1 || typeof payload['atRestSecretKey'] !== 'string') continue
    const key = deriveProtectorKey(payload['atRestSecretKey'])
    if (!requested.includes(keyIdOf(key))) continue
    return key
  }
  return undefined
}

/**
 * Replace every `{$wbEncrypted:1, ...}` string field in `document` with its
 * plaintext, in place. Fields already holding strings are left untouched, so
 * older WorkBuddy builds keep working unchanged.
 *
 * Returns `false` when something was still wrapped after the attempt.
 */
export async function unwrapEncryptedFields(document: Record<string, unknown>): Promise<boolean> {
  const wrapped: Array<{ holder: Record<string, unknown>, field: string, envelope: ParsedEnvelope }> = []
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item)
      return
    }
    if (typeof value !== 'object' || value === null) return
    const holder = value as Record<string, unknown>
    for (const field of Object.keys(holder)) {
      const current = holder[field]
      if (typeof current === 'object' && current !== null) {
        const envelope = parseEnvelope(current)
        if (envelope !== undefined) {
          wrapped.push({ holder, field, envelope })
          continue
        }
        walk(current)
      }
    }
  }
  walk(document)
  if (wrapped.length === 0) return true

  const key = await protectorKeyFor([...new Set(wrapped.map((entry) => entry.envelope.keyId))])
  if (key === undefined) return false

  for (const entry of wrapped) {
    const plaintext = openField(key, entry.envelope)
    if (plaintext === undefined) return false
    entry.holder[entry.field] = plaintext
  }
  return true
}
