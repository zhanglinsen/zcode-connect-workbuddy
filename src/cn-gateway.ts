/**
 * CN gateway host override, ported from upstream `dsh-workbuddy-connect`
 * (`src/cn-gateway.ts`) in the 5.43.0 sync.
 *
 * The CN chat gateway has always been the hard-coded `copilot.tencent.com`.
 * Some networks filter one brand host on the TLS SNI while the WorkBuddy
 * desktop app still works through its failover host (`wb.tencentbuddy.com`).
 * `WORKBUDDY_CN_BASE` lets such a user point this bridge at another measured
 * CN host — strictly from a closed allowlist, because the value feeds
 * `Authorization: Bearer <token>` on every CN request.
 */

/** The CN chat gateway the bridge has always used. */
export const CN_GATEWAY_DEFAULT = 'https://copilot.tencent.com'

/** Environment override, read at request time. */
export const WORKBUDDY_CN_BASE_ENV = 'WORKBUDDY_CN_BASE'

/**
 * Hosts an override may name, as registrable domains. A closed set is the
 * security boundary: adding a host here is a deliberate act backed by a
 * measurement showing it answers the CN routes.
 */
const ALLOWED_CN_DOMAINS = [
  'copilot.tencent.com',
  'tencentbuddy.com',
  'workbuddy.cn',
  'codebuddy.cn',
] as const

/**
 * Whether `hostname` belongs to one of the CN brands above.
 *
 * Matched on the registrable domain (`host === domain` or `host.endsWith('.' +
 * domain)`), so `wb.tencentbuddy.com` qualifies while a lookalike such as
 * `tencentbuddy.com.evil.example` does not.
 */
export function isKnownCnHost(hostname: string): boolean {
  const lowered = hostname.trim().toLowerCase()
  if (lowered === '') return false
  return ALLOWED_CN_DOMAINS.some(domain => lowered === domain || lowered.endsWith(`.${domain}`))
}

/** Why a configured value was rejected, for the caller to word. */
export type CnGatewayRejection =
  /** Not parseable as an absolute http(s) URL. */
  | 'malformed'
  /** Parsed, but the scheme is not https. */
  | 'insecure'
  /** A well-formed https URL whose host is not one of this module's domains. */
  | 'unknown-host'

export type CnGatewayResolution =
  | {
    ok: true
    /** Base URL with no trailing slash, e.g. `https://wb.tencentbuddy.com`. */
    base: string
    /** The host that was accepted, for display. */
    host: string
    /** Whether this came from the override rather than the default. */
    overridden: boolean
  }
  | { ok: false; reason: CnGatewayRejection; /** The raw value, echoed for the message. */ value: string }

/**
 * Resolve the CN gateway base from an optional user-supplied value.
 *
 * An ABSENT or blank value yields the default with `overridden: false`. A
 * non-blank value must pass every check or the caller gets `ok: false` and is
 * expected to say so rather than silently falling back.
 */
export function resolveCnGateway(value: string | undefined | null): CnGatewayResolution {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw === '') {
    return { ok: true, base: CN_GATEWAY_DEFAULT, host: 'copilot.tencent.com', overridden: false }
  }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return { ok: false, reason: 'malformed', value: raw }
  }
  // https only: a plaintext base would put a Bearer token on the wire in clear text.
  if (parsed.protocol !== 'https:') return { ok: false, reason: 'insecure', value: raw }
  if (!isKnownCnHost(parsed.hostname)) return { ok: false, reason: 'unknown-host', value: raw }
  // Path, query and hash are dropped: every CN route is appended to this base.
  return { ok: true, base: `https://${parsed.hostname.toLowerCase()}`, host: parsed.hostname.toLowerCase(), overridden: true }
}
