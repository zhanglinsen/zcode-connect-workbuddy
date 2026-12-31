/**
 * WorkBuddy (CodeBuddy / copilot.tencent.com) upstream client: chat streaming,
 * token refresh, model catalog, and credit balance. The wire behavior is
 * ported from Sliverkiss/workbuddy2api (MIT), whose Go implementation is
 * battle-tested against the real endpoint.
 *
 * @module dsh-workbuddy-connect/upstream
 */

import { randomUUID } from 'node:crypto'
import type { WorkBuddyCredential } from './auth.ts'
import { resolveCnGateway, WORKBUDDY_CN_BASE_ENV } from './cn-gateway.ts'
import type { WorkBuddyDeviceHeaders } from './device.ts'
import type { ProbeAttempt } from './probe.ts'
import { PROBE_MAX_TOKENS, PROBE_PROMPT } from './probe.ts'

/** WorkBuddy region selected by the credential's login domain. */
export type WorkBuddyRegion = 'cn' | 'global'

/** Upstream failure classes the shim maps onto distinct HTTP answers. */
export type UpstreamErrorKind =
  | 'hard_credit'
  | 'soft_rate'
  /** Model-scoped throttle (business code 14003): not an account failure. */
  | 'model_busy'
  | 'session_dead'
  /** Retired model id (business code 11102): a fact about the model. */
  | 'model_not_found'
  /** Account's plan does not include the model (business code 11158). */
  | 'model_tier'
  /** Upstream restricted THIS account for unusual activity (11140 + displayMsg phrase, dsh #127): credential-level, failover-worthy. */
  | 'account_restricted'
  /** Content refusal inside the same `11140` family (display text present, restriction phrase absent; dsh semantics): a body decision, failover cannot help. */
  | 'policy_reject'
  | 'not_found'
  /** HTML 401/403 from the gateway edge (openresty/APISIX), not a business verdict. */
  | 'gateway_auth'
  | 'server'
  | 'client'

/** One CLI-usable model as the upstream catalog describes it. */
export interface WorkBuddyUpstreamModel {
  id: string
  name: string
  contextWindow: number
  maxTokens: number
  /**
   * Upstream-declared image input capability. Missing or false upstream data
   * resolves to false, so an unknown model stays text-only: over-claiming
   * admits an image the provider then rejects after the message is durable.
   */
  supportsImages: boolean
  /**
   * Reasoning metadata the upstream catalog declares per model. The wire
   * effort values (`low`, `medium`, `high`, `xhigh`, `max`) map directly onto
   * pi-ai's thinking levels, and the supported set decides which levels the
   * DSH model selector offers.
   */
  reasoning?: WorkBuddyModelReasoning
  /**
   * Billing convenience metadata: the credits multiplier string the upstream
   * reports (e.g. `"x0.00"` for free) and promotional badges like
   * `badge:限时免费:#FF0000` or `badge:夜间折扣:#1E90FF`.
   *
   * The multiplier reaches the browser through the host LLM seam, which has no
   * locale service, so {@link normalizeCredits} trims it to a
   * language-neutral display form (`x0.79`) that reads the same in every UI
   * language. The raw upstream string (which may spell `x0.79 credits`) stays
   * on {@link WorkBuddyModelBilling.credits} for diagnostics.
   */
  billing?: WorkBuddyModelBilling
}

/** Reasoning metadata the upstream catalog declares for one model. */
export interface WorkBuddyModelReasoning {
  /** Whether the model does any reasoning at all (upstream `supportsReasoning`). */
  supports: boolean
  /** Whether the model can only think (upstream `onlyReasoning`). */
  onlyReasoning: boolean
  /** Selectable effort values; absent means the model has no explicit set. */
  supportedEfforts?: readonly WorkBuddyEffort[]
  /** Default effort the upstream uses when none is chosen. */
  defaultEffort?: WorkBuddyEffort
  /** Whether thinking can be switched off; false means it is always on. */
  canDisableThinking: boolean
}

/** The concrete effort spellings WorkBuddy exposes on the wire. */
export type WorkBuddyEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** Billing convenience metadata reported for one model. */
export interface WorkBuddyModelBilling {
  /** Credits multiplier, e.g. `"x0.00"` (free) or `"x0.79"`. */
  credits?: string
  /** Promotional tags, e.g. `"限时免费"`, `"夜间折扣"`. */
  badges?: readonly string[]
  /** Whether the model is currently free (`x0.00` credits). */
  free: boolean
}

/** One billing package and its remaining credit. */
export interface WorkBuddyCreditAccount {
  packageName: string
  remain: number
  size: number
  /** 包到期时刻（ms）；上游未给或无法解析时缺省。积分到期风险据此计算。 */
  endTimeMs?: number
  /** 月度资源包（容量类型 4）：按周期重置而非到期作废。 */
  monthly?: boolean
}

/** Aggregated credit answer for one credential. */
export interface WorkBuddyCredits {
  total: number
  accounts: readonly WorkBuddyCreditAccount[]
}

/** Today's check-in activity state (CN billing host only). */
export interface WorkBuddyCheckinStatus {
  active: boolean
  todayCheckedIn: boolean
  streakDays: number
  dailyCredit: number
  todayCredit: number
  isStreakDay: boolean
  nextStreakDay: number
  streakBonusDays: number
  streakBonusCredit: number
  claimButtonText?: string
}

/** The reward a successful daily check-in granted. */
export interface WorkBuddyCheckinClaim {
  credit: number
  streakDays: number
  isStreakDay: boolean
}

/** Token refresh answer; fields the upstream omits stay absent. */
export interface WorkBuddyRefreshOutcome {
  accessToken: string
  refreshToken?: string
  expiresInSec?: number
  /** Refresh-token lifetime in seconds, when the upstream reports `refreshExpiresIn`. */
  refreshExpiresInSec?: number
  domain?: string
}

/** Chat answer: either a live SSE response or a classified failure. */
export type WorkBuddyChatResult =
  | { ok: true; response: Response }
  | { ok: false; status: number; kind: UpstreamErrorKind; message: string }

const CN_CHAT_BASE = 'https://copilot.tencent.com'
const CN_BILLING_BASE = 'https://www.codebuddy.cn'
const GLOBAL_BASE = 'https://www.workbuddy.ai'

const CLIENT_UA = 'CLI/2.63.2 CodeBuddy/2.63.2'

/**
 * User-Agent channels the WorkBuddy clients use, one per upstream "listener".
 *
 * The upstream routes by `User-Agent`, not by token: `/v3/config` answers a
 * DIFFERENT product document per channel (measured upstream 2026-10/11), so the
 * channel a read uses decides WHICH roster comes back:
 *
 *   | channel          | User-Agent      | `/v3/config` answer               |
 *   |------------------|-----------------|-----------------------------------|
 *   | app product read | `PRODUCT_UA`    | app roster + promotions + tiers   |
 *   | desktop channel  | `APP_CHANNEL_UA`| desktop-only rows (`hy4free`, …)  |
 *   | CLI channel      | `CATALOG_CLI_UA`| CLI-only rows (`fast-model`, …)   |
 *
 * Chat keeps `CLIENT_UA` — that is the channel whose prices are settled and the
 * one this plugin's chat path has been verified on; only the catalog reads move
 * to the other channels.
 */
const PRODUCT_UA = 'WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0'
const APP_CHANNEL_UA = 'WorkBuddy/5.8.3'
const CATALOG_CLI_UA = 'CLI/2.63.2 CodeBuddy/2.63.2'

/**
 * WorkBuddy AI 5.13.x desktop client's `/v3/config` identity (dsh #528).
 * A single request with this UA returns the same `agents[cli].models` roster the
 * installed desktop app shows, instead of merging two older rosters.
 */
export const GLOBAL_DESKTOP_APP_VERSION = '5.13.4'
const GLOBAL_DESKTOP_CLI_VERSION = '2.185.0'
export const WORKBUDDY_GLOBAL_APP_VERSION_ENV = 'WORKBUDDY_GLOBAL_APP_VERSION'
export const WORKBUDDY_GLOBAL_CATALOG_UA_ENV = 'WORKBUDDY_GLOBAL_CATALOG_UA'

export function globalDesktopCatalogUA(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[WORKBUDDY_GLOBAL_CATALOG_UA_ENV]?.trim()
  if (override !== undefined && override !== '') return override
  const version = env[WORKBUDDY_GLOBAL_APP_VERSION_ENV]?.trim() || GLOBAL_DESKTOP_APP_VERSION
  return `WorkBuddy/${version} workbuddy-ai/${version} CLI/${GLOBAL_DESKTOP_CLI_VERSION}`
}

/** Router ids are not real models; they resolve differently per request. */
const ROUTER_MODEL_IDS = new Set(['auto', 'default-model'])

/** Parse the raw credits string into a numeric multiplier, or Infinity when absent. */
function creditMultiplierOf(model: WorkBuddyUpstreamModel): number {
  const normalized = normalizeCredits(model.billing?.credits)
  if (normalized === undefined) return Number.POSITIVE_INFINITY
  const parsed = Number.parseFloat(normalized.replace(/^x?/iu, ''))
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY
}

/**
 * De-duplicate a roster by display name, keeping the cheapest variant plus —
 * when that cheapest is free (0x) — the cheapest finite positive-price paid
 * fallback alongside it (dsh #587 / #588). `keepIds` (dsh #564) wins over both:
 * every explicitly enabled variant in a name group survives in upstream order.
 *
 * A free-only row disappears from credit-backed continuation once its window
 * quota is exhausted (`deepseek-v4.1-flash` 0x hiding `deepseek-v4.1-flash-sg`
 * 0.03x). Keeping ONLY the cheapest finite positive tier adds at most one paid
 * fallback per free group without resurrecting stale higher-priced variants;
 * unknown/unparsable credits (Infinity) are not treated as a paid tier.
 */
export function dedupeByNameKeepingCheapest(
  models: readonly WorkBuddyUpstreamModel[],
  keepIds: readonly string[] = [],
): WorkBuddyUpstreamModel[] {
  const kept = new Set(keepIds)
  const groups = new Map<string, WorkBuddyUpstreamModel[]>()
  const order: string[] = []
  for (const model of models) {
    const group = groups.get(model.name)
    if (group === undefined) {
      groups.set(model.name, [model])
      order.push(model.name)
    } else {
      group.push(model)
    }
  }
  return order.flatMap(name => {
    const group = groups.get(name)!
    const enabled = group.filter(model => kept.has(model.id))
    if (enabled.length > 0) return enabled
    let cheapest = group[0]!
    for (const model of group.slice(1)) {
      if (creditMultiplierOf(model) < creditMultiplierOf(cheapest)) cheapest = model
    }
    const paidFallback = creditMultiplierOf(cheapest) === 0
      ? group
        .filter(model => {
          const price = creditMultiplierOf(model)
          return Number.isFinite(price) && price > 0
        })
        .reduce<WorkBuddyUpstreamModel | undefined>(
          (best, model) => best === undefined || creditMultiplierOf(model) < creditMultiplierOf(best) ? model : best,
          undefined,
        )
      : undefined
    return paidFallback === undefined ? [cheapest] : [cheapest, paidFallback]
  })
}

/** The app version inside `PRODUCT_UA`, for headers that need it alone. */
const APP_VERSION = PRODUCT_UA.match(/WorkBuddy\/([^\s]+)/u)?.[1] ?? '5.8.3'
/**
 * 归属头的产品名。`WorkBuddy` 而不是 `SaaS`：SaaS 是泛化标签，官方客户端从
 * 不会这样称呼自己；Name / Type / Product 同值是官方客户端的形状。
 */
const ATTRIBUTION_CLIENT_NAME = 'WorkBuddy'
/**
 * `X-Private-Data` 的 fail-closed 默认值（`true` = 这段对话不用于改进模型）。
 * 上游插件会读本机 WorkBuddy 的「体验优化计划」开关；本桥不读桌面设置文件，
 * 按代价不对称选保守侧：多发一次 true 只少一次数据使用机会，错发 false 不可撤回。
 */
const PRIVATE_DATA_DEFAULT = 'true'

/** The modern product-config document both gateways serve, per client channel. */
const CATALOG_CONFIG_PATH = '/v3/config'
/** Legacy personal-model directories, the pre-`/v3/config` shape (fallbacks). */
const LEGACY_V2_MODELS_PATH = '/v2/enterprises/personal/models'
const CN_CONSOLE_MODELS_PATH = '/console/enterprises/personal/models'

const JSON_TIMEOUT_MS = 30_000
const ERROR_BODY_LIMIT = 4096

/** Insufficient-credit markers, ASCII lowercase plus the original Chinese. */
const HARD_CREDIT_MARKERS: readonly string[] = [
  'insufficient credit', 'no credit', 'credit exhausted', 'credits exhausted',
  'out of credit', 'quota exceeded', 'quota exhaust', 'payment required',
  'credit not enough', 'not enough credit', 'credits not enough',
  '积分不足', '额度不足', '余额不足', '积分用完', '额度用尽', '没有积分',
]

/** Business code of the exhaustion refusal (14018): "Credits exhausted…". */
const CREDITS_EXHAUSTED_CODE = 14018
/** Model-scoped throttle (14003): the model is busy, not the account. */
const MODEL_BUSY_CODE = 14003
/** The `11140` family: content policy vs account restriction share the code; only displayMsg tells them apart. */
const ACCOUNT_RESTRICTED_CODE = 11140
/** The two measured spellings of the restriction verdict (dsh #127). */
const ACCOUNT_RESTRICTED_MARKERS: readonly string[] = [
  '账号存在异常行为',
  'restricted due to unusual activity',
]

/** NFKC, zero-width stripped, whitespace collapsed, lower-cased. */
function normalizeVerdictText(text: string): string {
  return text.normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/gu, '').replace(/\s+/gu, ' ').trim().toLowerCase()
}

/**
 * The restriction member of the `11140` family (dsh #127). Code-gated: only a
 * 11140 envelope may reach the phrase test, and the phrase is matched on the
 * DECODED displayMsg/displayTips/msg fields (an upstream that escapes non-ASCII
 * as backslash-u sequences must still match), whitespace-normalized. A 11140
 * without the phrase is an ordinary content refusal and stays `client` here.
 */
function isAccountRestrictedBody(body: string): boolean {
  if (!statesBusinessCode(body, ACCOUNT_RESTRICTED_CODE)) return false
  const localized = (value: unknown): string => {
    if (typeof value === 'string') return value
    if (typeof value === 'object' && value !== null) {
      const rec = value as Record<string, unknown>
      return ['zh', 'en', 'zh-hant'].map(k => (typeof rec[k] === 'string' ? rec[k] as string : '')).join(' ')
    }
    return ''
  }
  let haystack: string
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>
    haystack = [localized(parsed['displayMsg']), localized(parsed['displayTips']), typeof parsed['msg'] === 'string' ? parsed['msg'] : ''].join(' ')
  } catch {
    haystack = body
  }
  haystack = normalizeVerdictText(haystack)
  return ACCOUNT_RESTRICTED_MARKERS.some(marker => haystack.includes(normalizeVerdictText(marker)))
}

/** Decoded displayMsg/displayTips (whitespace-normalized); the raw body on parse failure. */
function decodedVerdictHaystack(body: string): string {
  const localized = (value: unknown): string => {
    if (typeof value === 'string') return value
    if (typeof value === 'object' && value !== null) {
      const rec = value as Record<string, unknown>
      return ['zh', 'en', 'zh-hant'].map(k => (typeof rec[k] === 'string' ? rec[k] as string : '')).join(' ')
    }
    return ''
  }
  let displayText: string
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>
    displayText = [localized(parsed['displayMsg']), localized(parsed['displayTips'])].join(' ')
  } catch {
    return normalizeVerdictText(body)
  }
  return normalizeVerdictText(displayText)
}

/** Decoded displayMsg/displayTips/msg (whitespace-normalized); used for phrase matching, as dsh does. */
function decodedPhraseHaystack(body: string): string {
  const localized = (value: unknown): string => {
    if (typeof value === 'string') return value
    if (typeof value === 'object' && value !== null) {
      const rec = value as Record<string, unknown>
      return ['zh', 'en', 'zh-hant'].map(k => (typeof rec[k] === 'string' ? rec[k] as string : '')).join(' ')
    }
    return ''
  }
  let haystack: string
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>
    haystack = [localized(parsed['displayMsg']), localized(parsed['displayTips']), typeof parsed['msg'] === 'string' ? parsed['msg'] : ''].join(' ')
  } catch {
    haystack = body
  }
  return normalizeVerdictText(haystack)
}

/**
 * The content-policy member of the `11140` family (dsh #127): a human-facing
 * display sentence present, restriction phrase absent. `msg` does NOT count
 * toward "has display text" — every 11140 carries `msg: "request illegal"`, so
 * a 11140 whose displayMsg/displayTips decode to nothing is an anomalous
 * envelope and stays `client` (dsh logs a dedicated warning for that shape;
 * this bridge already logs the full upstream body on every rejection).
 */
function isContentPolicyBody(body: string): boolean {
  if (!statesBusinessCode(body, ACCOUNT_RESTRICTED_CODE)) return false
  if (decodedVerdictHaystack(body) === '') return false
  return !ACCOUNT_RESTRICTED_MARKERS.some(marker => decodedPhraseHaystack(body).includes(normalizeVerdictText(marker)))
}
/** Retired model id (11102): a fact about the model, not the account. */
const MODEL_NOT_FOUND_CODE = 11102
/** Account's plan does not include this model (11158): model entitlement, not a credential failure. */
const MODEL_TIER_CODE = 11158

/** The concrete effort spellings WorkBuddy exposes on the wire. */
const EFFORT_VALUES: readonly WorkBuddyEffort[] = ['low', 'medium', 'high', 'xhigh', 'max']

/** Promotional badge keys the upstream tags carry, minus their color suffix. */
const BADGE_PREFIX = 'badge:'

/** Parse the upstream `reasoning` object into {@link WorkBuddyModelReasoning}. */
function resolveUpstreamReasoning(wrapped: Record<string, unknown>): { reasoning: WorkBuddyModelReasoning } {
  const supports = wrapped['supportsReasoning'] === true
  const onlyReasoning = wrapped['onlyReasoning'] === true
  const rawReasoning = wrapped['reasoning']
  let supportedEfforts: WorkBuddyEffort[] | undefined
  let defaultEffort: WorkBuddyEffort | undefined
  let canDisableThinking = true
  if (typeof rawReasoning === 'object' && rawReasoning !== null && !Array.isArray(rawReasoning)) {
    const reasoning = rawReasoning as Record<string, unknown>
    const rawEfforts = reasoning['supportedEfforts']
    if (Array.isArray(rawEfforts)) {
      const efforts = rawEfforts.filter((value): value is WorkBuddyEffort =>
        typeof value === 'string' && (EFFORT_VALUES as readonly string[]).includes(value))
      if (efforts.length > 0) supportedEfforts = efforts
    }
    if (typeof reasoning['defaultEffort'] === 'string'
      && (EFFORT_VALUES as readonly string[]).includes(reasoning['defaultEffort'] as string)) {
      defaultEffort = reasoning['defaultEffort'] as WorkBuddyEffort
    } else if (typeof reasoning['effort'] === 'string'
      && (EFFORT_VALUES as readonly string[]).includes(reasoning['effort'] as string)) {
      defaultEffort = reasoning['effort'] as WorkBuddyEffort
    }
    // Only an explicit `canDisableThinking: true` offers "thinking off"; older
    // rows omit the field and several of them reject `off` on the wire, so the
    // conservative default is "cannot be disabled".
    canDisableThinking = reasoning['canDisableThinking'] === true
  }
  return {
    reasoning: {
      supports,
      onlyReasoning,
      ...supportedEfforts === undefined ? {} : { supportedEfforts },
      ...defaultEffort === undefined ? {} : { defaultEffort },
      canDisableThinking,
    },
  }
}

/**
 * Reduce an upstream credits string to its language-neutral display form.
 *
 * The host LLM seam carries this text to the browser, and the host has no
 * locale service — whatever string is produced here is shown verbatim in every
 * UI language. The upstream is inconsistent in a way that matters: some catalog
 * rows report a bare multiplier (`x0.79`) and others append a unit word
 * (`x0.79 credits`), and the unit word would pin the display to English.
 * Dropping a trailing `credits` (case-insensitive, singular or plural) yields
 * the one spelling that reads identically in every language.
 *
 * @param credits - raw upstream credits string, e.g. `"x0.79 credits"`.
 * @returns the bare multiplier, or undefined when nothing displayable remains.
 */
export function normalizeCredits(credits: string | undefined): string | undefined {
  if (credits === undefined) return undefined
  const trimmed = credits.trim()
  if (trimmed === '') return undefined
  // A string that is only the unit word (`credits`) carries no multiplier.
  if (/^credits?$/iu.test(trimmed)) return undefined
  const bare = trimmed.replace(/\s+credits?$/iu, '').trim()
  return bare === '' ? undefined : bare
}

/** Parse the upstream `tags` / `credits` fields into billing metadata. */
function resolveUpstreamBilling(wrapped: Record<string, unknown>): { billing: WorkBuddyModelBilling } {
  const rawCredits = wrapped['credits']
  const credits = typeof rawCredits === 'string' && rawCredits.trim() !== '' ? rawCredits.trim() : undefined
  const badges: string[] = []
  const rawTags = wrapped['tags']
  if (Array.isArray(rawTags)) {
    for (const tag of rawTags) {
      if (typeof tag !== 'string') continue
      const lowered = tag.toLowerCase()
      if (!lowered.startsWith(BADGE_PREFIX)) continue
      const label = tag.slice(BADGE_PREFIX.length).split(':')[0] ?? tag.slice(BADGE_PREFIX.length)
      if (label !== '') badges.push(label)
    }
  }
  // A `x0.00` multiplier means the model is currently free. Test the
  // normalized multiplier, not the raw string: the upstream spells some rows
  // `x0.00 credits`, and the trailing unit word would otherwise defeat the
  // comparison and report a free model as paid.
  const normalized = normalizeCredits(credits)
  const free = normalized !== undefined && /^x?0\.0+$/u.test(normalized)
  return {
    billing: {
      ...credits === undefined ? {} : { credits },
      ...badges.length === 0 ? {} : { badges },
      free,
    },
  }
}

/** Session-invalidation markers that mean "sign in again in the WorkBuddy app". */
const SESSION_DEAD_MARKERS: readonly string[] = ['Offline user session not found', '12153']

/**
 * The business code a failure envelope states, or undefined when it names none.
 *
 * Reads JSON when possible (accepting `code`, `error.data.code`,
 * `error.code`, `data.code`, number or numeric string) and falls back to a
 * quoted-key text scan anchored on the digits — a hex request id cannot
 * promote an unrelated body.
 */
function businessCodeOf(body: string): number | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(body) as unknown
  } catch {
    const match = /"code"\s*:\s*"?(\d{4,6}(?!\d))/u.exec(body)
    return match?.[1] === undefined ? undefined : Number(match[1])
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const raw = parsed as Record<string, unknown>
  const asCode = (value: unknown): number | undefined => {
    if (typeof value === 'number' && Number.isInteger(value)) return value
    if (typeof value === 'string' && /^\d{4,6}$/u.test(value.trim())) return Number(value.trim())
    return undefined
  }
  const direct = asCode(raw['code'])
  if (direct !== undefined) return direct
  const error = raw['error']
  if (typeof error === 'object' && error !== null) {
    const data = (error as Record<string, unknown>)['data']
    if (typeof data === 'object' && data !== null) {
      const nested = asCode((data as Record<string, unknown>)['code'])
      if (nested !== undefined) return nested
    }
    const errorCode = asCode((error as Record<string, unknown>)['code'])
    if (errorCode !== undefined) return errorCode
  }
  const data = raw['data']
  if (typeof data === 'object' && data !== null) return asCode((data as Record<string, unknown>)['code'])
  return undefined
}

/** Whether a failure body states this business code, in any spelling. */
function statesBusinessCode(body: string, code: number): boolean {
  const stated = businessCodeOf(body)
  if (stated !== undefined) return stated === code
  return body.toLowerCase().includes(`"code":${code}`)
}

/**
 * Gateway (openresty/APISIX) edge rejection, detected from its HTML error page.
 *
 * The business APIs answer JSON; the gateway answers an HTML error page before
 * the request is routed. WHAT that rejection means is NOT decidable from the
 * body alone: an APISIX 401 has been measured on a token that answered 200 on
 * other routes, and an anonymous request gets the byte-identical page. The
 * only conclusive revocation signal is a business JSON body carrying `12153` /
 * `Offline user session not found`, or a 401/403 on the REFRESH hop.
 */
export function isGatewayAuthRejection(status: number, text: string): boolean {
  if (status !== 401 && status !== 403) return false
  const lower = text.toLowerCase()
  return lower.includes('openresty') || lower.includes('apisix') || lower.includes('authorization required')
}

/** Classify an upstream failure from its HTTP status and body excerpt. */
export function classifyUpstreamError(status: number, body: string): UpstreamErrorKind {
  if (status === 402) return 'hard_credit'
  const lower = body.toLowerCase()
  for (const marker of HARD_CREDIT_MARKERS) {
    if (lower.includes(marker.toLowerCase()) || body.includes(marker)) return 'hard_credit'
  }
  // The code path, in addition to the markers: the live 14018 body spells
  // "Credits exhausted.", a wording change must not silently downgrade
  // "go top up" into "wait a bit". Checked before model_busy so a body
  // carrying both resolves to the actionable wallet answer.
  if (statesBusinessCode(body, CREDITS_EXHAUSTED_CODE)) return 'hard_credit'
  for (const marker of SESSION_DEAD_MARKERS) {
    if (body.includes(marker)) return 'session_dead'
  }
  // Model-scoped throttle (14003) and retired model id (11102) are facts about
  // the MODEL, not the account: checked before the plain status branches so a
  // 429/400 carrying them is not filed as soft_rate/client.
  // The account-restriction member of the 11140 family splits BEFORE the plain
  // 4xx fallback (dsh #127): a restricted credential is an ACCOUNT problem, and
  // switching accounts is the only useful next move. Without this the bridge
  // filed it as `client` and the restricted account kept taking every turn.
  if (isAccountRestrictedBody(body)) return 'account_restricted'
  if (isContentPolicyBody(body)) return 'policy_reject'
  if (statesBusinessCode(body, MODEL_BUSY_CODE)) return 'model_busy'
  if (statesBusinessCode(body, MODEL_NOT_FOUND_CODE)) return 'model_not_found'
  if (statesBusinessCode(body, MODEL_TIER_CODE)) return 'model_tier'
  if (status === 429) return 'soft_rate'
  if (status === 404) return 'not_found'
  // Before the generic 4xx branch: a gateway HTML page must not be reported
  // as "the request parameters were wrong".
  if (isGatewayAuthRejection(status, body)) return 'gateway_auth'
  if (status >= 500) return 'server'
  if (status >= 400) return 'client'
  return 'client'
}

/** Region for a login domain; an empty domain means CN (matching upstream tooling). */
export function regionOf(domain: string): WorkBuddyRegion {
  const lowered = domain.trim().toLowerCase()
  if (lowered === 'workbuddy.ai' || lowered.endsWith('.workbuddy.ai')) return 'global'
  if (lowered === 'codebuddy.ai' || lowered.endsWith('.codebuddy.ai')) return 'global'
  return 'cn'
}

/**
 * Gateway for a global credential. International tokens are NOT interchangeable
 * across brand domains: a token issued at `codebuddy.ai` is rejected by the
 * `workbuddy.ai` gateway (and vice versa), so the base follows the credential's
 * own domain. Anything unrecognised falls back to `workbuddy.ai`.
 */
export function globalBase(domain: string): string {
  const lowered = domain.trim().toLowerCase()
  if (lowered === 'codebuddy.ai' || lowered.endsWith('.codebuddy.ai')) return 'https://www.codebuddy.ai'
  return GLOBAL_BASE
}

/** CN base for this request: `WORKBUDDY_CN_BASE` when valid, else the region default. */
function cnBaseOr(fallback: string): string {
  const value = process.env[WORKBUDDY_CN_BASE_ENV]
  if (typeof value !== 'string' || value.trim() === '') return fallback
  const resolved = resolveCnGateway(value)
  return resolved.ok ? resolved.base : fallback
}

function chatBase(credential: WorkBuddyCredential): string {
  return regionOf(credential.domain) === 'global' ? globalBase(credential.domain) : cnBaseOr(CN_CHAT_BASE)
}

function billingBase(credential: WorkBuddyCredential): string {
  return regionOf(credential.domain) === 'global' ? globalBase(credential.domain) : cnBaseOr(CN_BILLING_BASE)
}

function originReferer(credential: WorkBuddyCredential): string {
  return regionOf(credential.domain) === 'global' ? globalBase(credential.domain) : CN_BILLING_BASE
}

/** Language the signed-in account's region speaks, for the Accept-Language header. */
function acceptLanguageOf(credential: WorkBuddyCredential): string {
  return regionOf(credential.domain) === 'global' ? 'en-US' : 'zh-CN'
}

/**
 * Account identity headers for the catalog reads.
 *
 * `/v3/config` answers PER ACCOUNT, and the account is named by the request:
 * the official client stamps `X-User-Id` + `X-Enterprise-Id` + `X-Tenant-Id`
 * (+ `X-Domain`) on the config read too, so an enterprise account is answered
 * as the signed-in member. Reading the directory with a bearer token alone is a
 * DIFFERENT question — the gateway then answers the personal roster, which
 * lists none of the enterprise-only rows.
 *
 * The headers travel TOGETHER or not at all: an enterprise id without a user id
 * is measured upstream to yield a `cli` agent with NO models, i.e. an empty
 * roster — worse than sending neither. The gate therefore lives on `uid`, not
 * on each field separately.
 */
export function catalogIdentityHeaders(credential: WorkBuddyCredential): Record<string, string> {
  const hasUser = credential.uid !== ''
  return {
    ...hasUser ? { 'X-User-Id': credential.uid } : {},
    ...hasUser && credential.enterpriseId !== undefined && credential.enterpriseId !== ''
      ? { 'X-Enterprise-Id': credential.enterpriseId, 'X-Tenant-Id': credential.enterpriseId }
      : {},
    ...credential.domain === '' ? {} : { 'X-Domain': credential.domain },
  }
}

/** Headers every upstream request shares. */
function commonHeaders(credential: WorkBuddyCredential): Record<string, string> {
  return {
    'Accept': 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    'Origin': originReferer(credential),
    'Referer': `${originReferer(credential)}/`,
    'User-Agent': CLIENT_UA,
  }
}

/** Chat request headers, including the X-No-* conventions the official CLI uses. */
function chatHeaders(credential: WorkBuddyCredential, device: WorkBuddyDeviceHeaders = {}): Record<string, string> {
  const conversationRequestId = randomUUID()
  const headers: Record<string, string> = {
    ...commonHeaders(credential),
    'Content-Type': 'application/json',
    // 安全红线：chat 请求绝不携带 refresh token。
    ...credential.uid === '' ? { 'X-No-User-Id': '1' } : { 'X-User-Id': credential.uid },
    ...credential.enterpriseId === undefined || credential.enterpriseId === ''
      ? { 'X-No-Enterprise-Id': '1' }
      : { 'X-Enterprise-Id': credential.enterpriseId },
    ...credential.domain === '' ? { 'X-No-Department-Info': '1' } : { 'X-Domain': credential.domain },
    // 归属头（上游 5.43 的 balanced 档，P1 身份统一）：Name / Type / Product 同值
    // `WorkBuddy`，补 X-Agent-Purpose 与 X-IDE-Version。官方客户端不会一边说
    // 自己是 WorkBuddy、一边说自己是 CLI（旧版 X-Product: SaaS + 混搭 IDE 头）。
    'X-Agent-Purpose': 'conversation',
    'X-IDE-Name': ATTRIBUTION_CLIENT_NAME,
    'X-IDE-Type': ATTRIBUTION_CLIENT_NAME,
    'X-IDE-Version': APP_VERSION,
    'X-Product': ATTRIBUTION_CLIENT_NAME,
    // 会话身份：X-Conversation-ID / -Request-ID / -Message-ID 每请求现生成；
    // X-Root-Request-ID 与 -Request-ID 同值（同一事实的第二个名字，后台聚合读这族）。
    'X-Conversation-ID': randomUUID(),
    'X-Conversation-Request-ID': conversationRequestId,
    'X-Root-Request-ID': conversationRequestId,
    'X-Conversation-Message-ID': randomUUID(),
    // 隐私声明头：官方客户端每轮对话都带，`true` = 这段对话不用于改进模型。
    // 默认 fail-closed 发 `true`；只随 chat 家族与 billing 发，refresh/目录读取不带。
    'X-Private-Data': PRIVATE_DATA_DEFAULT,
  }
  // 风控闸门头：官方客户端的 chat 请求都带（上游实测，来源 B 的 D1/D5）。
  // 刻意不放进 `commonHeaders`——refresh 也用它，而 refresh 是整条链路里唯一
  // "失败就等于掉登录"的一跳，它的字节不跟随 chat 的对齐变化。
  headers['X-CodeBuddy-Request'] = '1'
  headers['Accept-Language'] = acceptLanguageOf(credential)
  // 设备标识对（虚拟派生档）：只进 chat / billing 两族；refresh 与目录读取不加。
  Object.assign(headers, device)
  return headers
}

/** Refresh-endpoint headers; X-Refresh-Token appears here and nowhere else. */
function refreshHeaders(credential: WorkBuddyCredential): Record<string, string> {
  const headers: Record<string, string> = {
    ...commonHeaders(credential),
    'X-Refresh-Token': credential.refreshToken,
    'X-Auth-Refresh-Source': 'workbuddy',
  }
  if (credential.enterpriseId !== undefined && credential.enterpriseId !== '') {
    headers['X-Enterprise-Id'] = credential.enterpriseId
  }
  return headers
}

/** Billing request headers. */
function billingHeaders(credential: WorkBuddyCredential, device: WorkBuddyDeviceHeaders = {}): Record<string, string> {
  const headers: Record<string, string> = {
    'Authorization': `Bearer ${credential.accessToken}`,
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    // 一个 token 在同一分钟里发出两种客户端（chat 声称 CLI、billing 裸奔）会被
    // 静态规则挑出来，而 billing 恰好是签到这类写操作所在的域。补齐的四类各有
    // 参照：UA 用单段 app 形态（billing 域官方不带 CLI 段）、Origin/Referer/
    // X-Requested-With 是官方全路径公共头、X-CodeBuddy-Request + Accept-Language
    // 是官方 billing 域单独注入的闸门头。
    'User-Agent': APP_CHANNEL_UA,
    'X-Requested-With': 'XMLHttpRequest',
    'X-CodeBuddy-Request': '1',
    'Accept-Language': acceptLanguageOf(credential),
    'Origin': originReferer(credential),
    'Referer': `${originReferer(credential)}/`,
  }
  if (credential.uid !== '') headers['X-User-Id'] = credential.uid
  if (credential.enterpriseId !== undefined && credential.enterpriseId !== '') {
    headers['X-Enterprise-Id'] = credential.enterpriseId
    headers['X-Tenant-Id'] = credential.enterpriseId
  }
  if (credential.domain !== '') headers['X-Domain'] = credential.domain
  // 归属头与 chat 同源（上游 5.43 balanced 档）：同一个客户端这个说法要在两条路径上都成立。
  headers['X-Agent-Purpose'] = 'conversation'
  headers['X-IDE-Name'] = ATTRIBUTION_CLIENT_NAME
  headers['X-IDE-Type'] = ATTRIBUTION_CLIENT_NAME
  headers['X-IDE-Version'] = APP_VERSION
  headers['X-Product'] = ATTRIBUTION_CLIENT_NAME
  // 设备标识对与 chat 同源：同一个客户端这个说法要在两条路径上都成立。
  Object.assign(headers, device)
  return headers
}

/** Parse a billing timestamp (`YYYY-MM-DD HH:mm:ss`, ISO, or epoch) into ms; undefined when absent/unparsable. */
function parseBillingTime(value: unknown): number | undefined {
  if (typeof value === 'number' && value > 0) return value > 1e12 ? value : value * 1000
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value.trim().replace(' ', 'T'))
    if (!Number.isNaN(parsed)) return parsed
  }
  return undefined
}

/**
 * Normalize an OpenAI chat-completions body for the WorkBuddy upstream:
 * force `stream: true` (the upstream rejects non-streaming), flatten
 * `tool_choice` (the upstream's field is a string; object forms return 400),
 * and rewrite `developer` messages as `system`.
 *
 * The `developer` rewrite is load-bearing: pi-ai emits the system prompt as
 * `role: "developer"` (the OpenAI convention it adopted), but the WorkBuddy
 * upstream rejects that role with HTTP 400 code 11128 ("Illegal API
 * invocation from an unapproved channel"). Rewriting to `system` is the
 * compatible spelling the upstream accepts.
 */
export function prepareChatBody(source: string): string {
  let body: unknown
  try {
    body = JSON.parse(source)
  } catch {
    return source
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return source
  const obj = body as Record<string, unknown>
  obj['stream'] = true
  normalizeDeveloperRole(obj)
  normalizeToolChoice(obj)
  return JSON.stringify(obj)
}

/** Rewrite `role: "developer"` messages to `role: "system"` (upstream rejects developer). */
function normalizeDeveloperRole(obj: Record<string, unknown>): void {
  const messages = obj['messages']
  if (!Array.isArray(messages)) return
  for (const message of messages) {
    if (typeof message !== 'object' || message === null || Array.isArray(message)) continue
    const wrapped = message as Record<string, unknown>
    if (wrapped['role'] === 'developer') wrapped['role'] = 'system'
  }
}

/** Rewrite OpenAI `tool_choice` spellings into the upstream's string form. */
function normalizeToolChoice(obj: Record<string, unknown>): void {
  const suppress = (): void => {
    delete obj['tools']
    delete obj['functions']
  }
  const present = 'tool_choice' in obj
  if (!present) return
  const choice: unknown = obj['tool_choice']
  if (typeof choice === 'string') {
    if (choice.trim().toLowerCase() === 'none') {
      delete obj['tool_choice']
      suppress()
    }
    return
  }
  if (typeof choice === 'object' && choice !== null && !Array.isArray(choice)) {
    const wrapped = choice as Record<string, unknown>
    const type = typeof wrapped['type'] === 'string' ? wrapped['type'].trim().toLowerCase() : ''
    if (type === 'none') {
      delete obj['tool_choice']
      suppress()
    } else if (type === 'auto' || type === 'required') {
      obj['tool_choice'] = type
    } else if (type === 'function') {
      const fn = typeof wrapped['function'] === 'object' && wrapped['function'] !== null
        ? (wrapped['function'] as Record<string, unknown>)
        : undefined
      let name = typeof fn?.['name'] === 'string' ? fn['name'] : ''
      if (name === '' && typeof wrapped['name'] === 'string') name = wrapped['name']
      name = name.trim()
      obj['tool_choice'] = name !== '' ? name : 'auto'
    } else {
      delete obj['tool_choice']
    }
    return
  }
  delete obj['tool_choice']
}

/** One JSON-envelope response from the upstream, already unwrapped. */
interface Envelope {
  code: number
  msg: string
  data: unknown
}

async function readEnvelope(response: Response): Promise<Envelope> {
  const text = await response.text()
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    // Gateway (openresty/APISIX) edge refusal arrives as an HTML page, not a
    // business envelope. Classify it as `gateway_auth` instead of a generic
    // "non-JSON" throw so callers can tell an edge refusal from a parameter
    // or protocol problem (and never read it as a credential revocation).
    if (isGatewayAuthRejection(response.status, text)) {
      throw new Error(`workbuddy upstream gateway_auth (http ${response.status}): refused at the edge before the business API`)
    }
    throw new Error(`workbuddy upstream returned non-JSON (http ${response.status}): ${text.slice(0, 160)}`)
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(`workbuddy upstream returned an unexpected document (http ${response.status})`)
  }
  const document = parsed as Record<string, unknown>
  const envelope: Envelope = {
    code: typeof document['code'] === 'number' ? document['code'] : 0,
    msg: typeof document['msg'] === 'string' ? document['msg'] : '',
    data: 'data' in document ? document['data'] : undefined,
  }
  return envelope
}

/** Fail an envelope whose business code is non-zero, classified like HTTP errors. */
function envelopeError(status: number, envelope: Envelope): Error {
  const kind = classifyUpstreamError(status, envelope.msg)
  return new Error(`workbuddy upstream ${kind} (http ${status}): ${envelope.msg.slice(0, 160)}`)
}

/**
 * Upstream HTTP client. One instance serves the whole plugin; requests take
 * the credential explicitly so token refreshes apply on the next call.
 */
/**
 * Parse a catalog document into the plugin's model rows, `cli` agent only.
 *
 * Both the modern `/v3/config` document and the legacy personal-model endpoints
 * publish the same `{ models, agents }` shape, so one parser serves every read
 * path; only the `User-Agent` (and thus which roster the gateway answers with)
 * differs between them. Throws when the document lists no `cli` agent models or
 * resolves to nothing usable — a caller that wants fail-soft behavior catches
 * it and degrades to the next read, never to an empty region.
 */
/**
 * Parse one raw model row into `WorkBuddyUpstreamModel`, or `undefined` when
 * disabled / missing a positive context or output limit.
 */
export function parseUpstreamModel(value: unknown): WorkBuddyUpstreamModel | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const wrapped = value as Record<string, unknown>
  const id = typeof wrapped['id'] === 'string' ? wrapped['id'] : ''
  if (id === '' || wrapped['disabled'] === true) return undefined
  const input = typeof wrapped['maxInputTokens'] === 'number' ? wrapped['maxInputTokens'] : 0
  const output = typeof wrapped['maxOutputTokens'] === 'number' ? wrapped['maxOutputTokens'] : 0
  if (input <= 0 || output <= 0) return undefined
  return {
    id,
    name: typeof wrapped['name'] === 'string' && wrapped['name'] !== '' ? wrapped['name'] : id,
    contextWindow: input,
    maxTokens: output,
    supportsImages: wrapped['supportsImages'] === true && wrapped['disabledMultimodal'] !== true,
    ...resolveUpstreamReasoning(wrapped),
    ...resolveUpstreamBilling(wrapped),
  }
}

export function parseCatalogDocument(data: Record<string, unknown>, strictCliRoster = false): readonly WorkBuddyUpstreamModel[] {
  const rawModels = Array.isArray(data['models']) ? data['models'] : []
  const agents = Array.isArray(data['agents']) ? data['agents'] : []
  let cliIds: readonly string[] | undefined
  for (const agent of agents) {
    if (typeof agent === 'object' && agent !== null) {
      const wrapped = agent as Record<string, unknown>
      if (wrapped['name'] === 'cli' && Array.isArray(wrapped['models'])) {
        cliIds = wrapped['models'].filter((id): id is string => typeof id === 'string')
        break
      }
    }
  }
  if (cliIds === undefined || cliIds.length === 0) {
    throw new Error('workbuddy model catalog lists no cli agent models')
  }
  const byId = new Map<string, WorkBuddyUpstreamModel>()
  for (const row of rawModels) {
    const model = parseUpstreamModel(row)
    if (model !== undefined) byId.set(model.id, model)
  }
  const models = cliIds
    .map(id => byId.get(id))
    .filter((model): model is WorkBuddyUpstreamModel => model !== undefined)
  if (models.length === 0) throw new Error('workbuddy model catalog resolved to an empty list')
  return models
}

/**
 * Merge two rosters read through DIFFERENT client channels of the same
 * endpoint: `primary` wins on id collisions (its prices are the settled ones —
 * the plugin chats as the CLI agent), rows only `secondary` carries are
 * appended so desktop-only models keep working.
 */
export function mergeModelRosters(
  primary: readonly WorkBuddyUpstreamModel[],
  secondary: readonly WorkBuddyUpstreamModel[],
): WorkBuddyUpstreamModel[] {
  const seen = new Set(primary.map(model => model.id))
  const merged = [...primary]
  for (const model of secondary) {
    if (seen.has(model.id)) continue
    seen.add(model.id)
    merged.push(model)
  }
  return merged
}

export class WorkBuddyUpstreamClient {
  private readonly deviceResolver: ((credential: WorkBuddyCredential) => Promise<WorkBuddyDeviceHeaders>) | undefined
  /** Global catalog mode: `desktop` (5.13.4 UA, default) or `legacy` (two-channel merge). */
  readonly globalCatalogMode: 'desktop' | 'legacy'

  /**
   * `device` 注入设备头解析（默认不注入 = 永不发设备头）。桥在 serve 时把
   * `deviceHeadersFor(stateDir, credential)` 传进来；测试传自己的桩。
   */
  constructor(options: { device?: (credential: WorkBuddyCredential) => Promise<WorkBuddyDeviceHeaders>, globalCatalogMode?: 'desktop' | 'legacy' } = {}) {
    this.deviceResolver = options.device
    const envMode = process.env['WORKBUDDY_GLOBAL_CATALOG_MODE']?.trim().toLowerCase()
    this.globalCatalogMode = options.globalCatalogMode ?? (envMode === 'legacy' ? 'legacy' : 'desktop')
  }

  private async devicePair(credential: WorkBuddyCredential): Promise<WorkBuddyDeviceHeaders> {
    if (this.deviceResolver === undefined) return {}
    try { return await this.deviceResolver(credential) } catch { return {} }
  }

  /** POST the chat endpoint; a successful answer is the raw SSE response. */
  async chatStream(
    credential: WorkBuddyCredential,
    bodyJson: string,
    signal?: AbortSignal,
  ): Promise<WorkBuddyChatResult> {
    const device = await this.devicePair(credential)
    let response: Response
    try {
      response = await fetch(`${chatBase(credential)}/v2/chat/completions`, {
        method: 'POST',
        headers: { ...chatHeaders(credential, device), 'Authorization': `Bearer ${credential.accessToken}` },
        body: bodyJson,
        ...signal === undefined ? {} : { signal },
      })
    } catch (error: unknown) {
      return { ok: false, status: 0, kind: 'server', message: `transport error: ${String(error)}` }
    }
    if (response.ok) return { ok: true, response }
    const text = (await response.text()).slice(0, ERROR_BODY_LIMIT)
    return {
      ok: false,
      status: response.status,
      kind: classifyUpstreamError(response.status, text),
      message: text,
    }
  }

  /** POST the token-refresh endpoint; the caller merges the outcome. */
  async refreshToken(credential: WorkBuddyCredential): Promise<WorkBuddyRefreshOutcome> {
    const response = await fetch(`${chatBase(credential)}/v2/plugin/auth/token/refresh`, {
      method: 'POST',
      headers: refreshHeaders(credential),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    const data = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    const accessToken = typeof data['accessToken'] === 'string' ? data['accessToken'] : ''
    if (accessToken === '') throw new Error('workbuddy token refresh returned no accessToken; sign in again in the WorkBuddy app')
    const outcome: WorkBuddyRefreshOutcome = { accessToken }
    if (typeof data['refreshToken'] === 'string' && data['refreshToken'] !== '') outcome.refreshToken = data['refreshToken']
    if (typeof data['expiresIn'] === 'number' && data['expiresIn'] > 0) outcome.expiresInSec = data['expiresIn']
    if (typeof data['refreshExpiresIn'] === 'number' && data['refreshExpiresIn'] > 0) outcome.refreshExpiresInSec = data['refreshExpiresIn']
    if (typeof data['domain'] === 'string' && data['domain'] !== '') outcome.domain = data['domain']
    return outcome
  }

  /** GET the personal model catalog and keep the `cli` agent's models only. */
  async fetchModels(
    credential: WorkBuddyCredential,
    options: { keepIds?: readonly string[] } = {},
  ): Promise<readonly WorkBuddyUpstreamModel[]> {
    const keepIds = options.keepIds ?? []
    if (regionOf(credential.domain) === 'global') {
      if (this.globalCatalogMode === 'legacy') {
        // Legacy rollback: two-channel merge of the CLI and app rosters.
        let cliRoster: readonly WorkBuddyUpstreamModel[] | undefined
        let appRoster: readonly WorkBuddyUpstreamModel[] | undefined
        try { cliRoster = await this.readCatalog(credential, CATALOG_CONFIG_PATH, CATALOG_CLI_UA, 'global') } catch { cliRoster = undefined }
        try { appRoster = await this.readCatalog(credential, CATALOG_CONFIG_PATH, APP_CHANNEL_UA, 'global') } catch { appRoster = undefined }
        if (cliRoster !== undefined && appRoster !== undefined) return mergeModelRosters(cliRoster, appRoster)
        if (cliRoster !== undefined) return cliRoster
        if (appRoster !== undefined) return appRoster
        return await this.readLegacyModels(credential, LEGACY_V2_MODELS_PATH)
      }
      // dsh #528: the desktop document (5.13.4 UA) selects the ROSTER with a
      // strict `agents[cli].models`, de-duplicated by display name (cheapest
      // variant wins). The legacy CLI document is read as a best-effort PRICE
      // overlay so settled multipliers stay accurate. On desktop failure we
      // degrade to the legacy two-channel merge rather than emptying the region.
      const readChannel = async (userAgent: string, strict = false): Promise<readonly WorkBuddyUpstreamModel[]> => {
        const response = await fetch(`${chatBase(credential)}${CATALOG_CONFIG_PATH}`, {
          headers: {
            'Authorization': `Bearer ${credential.accessToken}`,
            'Accept': 'application/json',
            ...catalogIdentityHeaders(credential),
            'X-Product': 'SaaS',
            'X-Requested-With': 'XMLHttpRequest',
            'Connection': 'close',
            'User-Agent': userAgent,
          },
          signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
        })
        const envelope = await readEnvelope(response)
        if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
        const data = typeof envelope.data === 'object' && envelope.data !== null
          ? envelope.data as Record<string, unknown>
          : {}
        return parseCatalogDocument(data, strict)
      }
      let desktopRoster: readonly WorkBuddyUpstreamModel[]
      try {
        desktopRoster = await readChannel(globalDesktopCatalogUA(), true)
      } catch {
        let cliRoster: readonly WorkBuddyUpstreamModel[] | undefined
        let appRoster: readonly WorkBuddyUpstreamModel[] | undefined
        try { cliRoster = await readChannel(CATALOG_CLI_UA) } catch { cliRoster = undefined }
        try { appRoster = await readChannel(APP_CHANNEL_UA) } catch { appRoster = undefined }
        if (cliRoster !== undefined && appRoster !== undefined) return mergeModelRosters(cliRoster, appRoster)
        if (cliRoster !== undefined) return cliRoster
        if (appRoster !== undefined) return appRoster
        return await this.readLegacyModels(credential, LEGACY_V2_MODELS_PATH)
      }
      let priced = desktopRoster
      try {
        const cliPriced = await readChannel(CATALOG_CLI_UA)
        const cliPrices = new Map(cliPriced.map(model => [model.id, model.billing?.credits]))
        priced = desktopRoster.map(model => {
          const cliPrice = cliPrices.get(model.id)
          return cliPrice === undefined ? model : { ...model, billing: { ...model.billing, credits: cliPrice, free: normalizeCredits(cliPrice) !== undefined && /^x?0\.0+$/u.test(normalizeCredits(cliPrice)!) } }
        })
      } catch {
        // Best-effort price overlay: keep desktop document credits.
      }
      return dedupeByNameKeepingCheapest(priced.filter(model => !ROUTER_MODEL_IDS.has(model.id)), keepIds)
    }
    // 国内区：先以 app 身份读 /v3/config（官方客户端自己消费的文档，名册最全），
    // 逐步降级到 /v2、再降级到 /console——最后一级是本插件一直实测在跑的旧形状。
    // 每条成功路径都 best-effort 合并企业自定义模型（dsh #578）：`custom:*` 只由
    // 企业作用域 `/console/enterprises/<enterpriseId>/config/models` 发布。
    const attempts: readonly Array<() => Promise<readonly WorkBuddyUpstreamModel[]>> = [
      () => this.readCatalog(credential, CATALOG_CONFIG_PATH, PRODUCT_UA, 'cn').then(rows => dedupeByNameKeepingCheapest(rows, keepIds)),
      () => this.readCatalog(credential, LEGACY_V2_MODELS_PATH, PRODUCT_UA, 'cn').then(rows => dedupeByNameKeepingCheapest(rows, keepIds)),
      () => this.readLegacyModels(credential, CN_CONSOLE_MODELS_PATH).then(rows => dedupeByNameKeepingCheapest(rows, keepIds)),
    ]
    let lastError: unknown = new Error('workbuddy model catalog unavailable')
    for (const attempt of attempts) {
      try {
        const roster = await attempt()
        return await this.withEnterpriseCustomModels(credential, roster)
      } catch (error: unknown) {
        lastError = error
      }
    }
    throw lastError
  }

  /**
   * Merge enterprise-scoped custom models into a CN roster by id (dsh #578).
   * Best-effort: missing enterpriseId, non-2xx, non-zero envelope or malformed
   * payload all resolve to the unmodified roster.
   */
  private async withEnterpriseCustomModels(
    credential: WorkBuddyCredential,
    roster: readonly WorkBuddyUpstreamModel[],
  ): Promise<readonly WorkBuddyUpstreamModel[]> {
    const enterpriseId = typeof credential.enterpriseId === 'string' ? credential.enterpriseId : ''
    if (enterpriseId === '') return roster
    try {
      const origin = originReferer(credential)
      const response = await fetch(
        `${billingBase(credential)}/console/enterprises/${encodeURIComponent(enterpriseId)}/config/models`,
        {
          headers: {
            'Authorization': `Bearer ${credential.accessToken}`,
            'Accept': 'application/json, text/plain, */*',
            'Origin': origin,
            'Referer': `${origin}/`,
            'User-Agent': PRODUCT_UA,
            'X-Requested-With': 'XMLHttpRequest',
            ...catalogIdentityHeaders(credential),
          },
          signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
        },
      )
      if (!response.ok) return roster
      const envelope = await readEnvelope(response)
      if (envelope.code !== 0) return roster
      const payload = envelope.data
      const entries = Array.isArray(payload)
        ? payload
        : typeof payload === 'object' && payload !== null && Array.isArray((payload as Record<string, unknown>)['models'])
          ? (payload as Record<string, unknown>)['models'] as unknown[]
          : []
      const merged = [...roster]
      const known = new Set(roster.map(model => model.id))
      for (const entry of entries) {
        const model = parseUpstreamModel(entry)
        if (model === undefined || known.has(model.id)) continue
        known.add(model.id)
        merged.push(model)
      }
      return merged
    } catch {
      return roster
    }
  }

  /**
   * Read one catalog document as a named client channel. The header shape
   * follows what the official client sends per region on `/v3/config`: the CN
   * gateway sees Origin/Referer + `PRODUCT_UA`, the global gateway sees
   * `X-Product`/`X-Requested-With` + the per-channel UA. Account identity
   * headers ride along on both — `/v3/config` answers PER ACCOUNT, and an
   * enterprise credential read with a bearer token alone is answered the
   * personal roster instead of the member roster.
   */
  private async readCatalog(
    credential: WorkBuddyCredential,
    path: string,
    userAgent: string,
    variant: 'cn' | 'global',
  ): Promise<readonly WorkBuddyUpstreamModel[]> {
    const headers = variant === 'global'
      ? {
        'Authorization': `Bearer ${credential.accessToken}`,
        'Accept': 'application/json',
        ...catalogIdentityHeaders(credential),
        'X-Product': 'SaaS',
        'X-Requested-With': 'XMLHttpRequest',
        'Connection': 'close',
        'User-Agent': userAgent,
      }
      : {
        'Authorization': `Bearer ${credential.accessToken}`,
        'Accept': 'application/json',
        'Origin': originReferer(credential),
        'Referer': `${originReferer(credential)}/`,
        'User-Agent': userAgent,
        ...catalogIdentityHeaders(credential),
      }
    const response = await fetch(`${chatBase(credential)}${path}`, {
      headers,
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    const data = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    return parseCatalogDocument(data)
  }

  /**
   * Read the legacy personal-model directory — the exact byte shape this
   * plugin has shipped and verified on both regions (bearer + Origin/Referer +
   * `CLIENT_UA`, no identity headers). It is the last-resort fallback when the
   * modern `/v3/config` reads are refused, so it deliberately stays unchanged.
   */
  private async readLegacyModels(credential: WorkBuddyCredential, path: string): Promise<readonly WorkBuddyUpstreamModel[]> {
    const response = await fetch(`${chatBase(credential)}${path}`, {
      headers: {
        'Authorization': `Bearer ${credential.accessToken}`,
        'Accept': 'application/json',
        'Origin': originReferer(credential),
        'Referer': `${originReferer(credential)}/`,
        'User-Agent': CLIENT_UA,
      },
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    const data = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    return parseCatalogDocument(data)
  }

  /**
   * Enterprise accounts read a different endpoint: the personal endpoint
   * answers 200 with an empty list for an enterprise member. The enterprise
   * table is `/billing/meter/get-enterprise-user-usage` (no `/v2` prefix) and
   * returns `{credit, limitNum, cycleResetTime}`: what REMAINS is
   * `limitNum - credit`.
   */
  private async fetchEnterpriseCredits(credential: WorkBuddyCredential): Promise<WorkBuddyCredits | undefined> {
    const response = await fetch(`${billingBase(credential)}/billing/meter/get-enterprise-user-usage`, {
      method: 'POST',
      headers: billingHeaders(credential, await this.devicePair(credential)),
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    const wrapper = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    const inner = typeof wrapper['Data'] === 'object' && wrapper['Data'] !== null
      ? wrapper['Data'] as Record<string, unknown>
      : wrapper
    const limit = typeof inner['limitNum'] === 'number' && Number.isFinite(inner['limitNum']) ? inner['limitNum'] : undefined
    const used = typeof inner['credit'] === 'number' && Number.isFinite(inner['credit']) ? inner['credit'] : undefined
    if (limit === undefined || used === undefined) return undefined
    const remain = Math.max(0, limit - used)
    return {
      total: remain,
      accounts: [{
        packageName: '企业积分',
        remain,
        size: limit,
        monthly: true,
      }],
    }
  }

  /**
   * POST the billing endpoint for the remaining credit, one row per package.
   *
   * Mirrors upstream 5.40.2/5.40.3/5.42.0 (issues #427/#441/#58):
   *  - only credit-unit packages are model credits (`CapacityUnit` `credits` /
   *    `credit`, `SubProductCode` containing `resource_points` excluded);
   *  - `*Precise` string fields carry the fraction the integer fields drop;
   *  - `CapacityType 4` is a monthly resource (cycle end = refresh point, no
   *    expiry), everything else is a one-off gift; exhausted/expired gifts are
   *    dropped.
   */
  async fetchCredits(credential: WorkBuddyCredential): Promise<WorkBuddyCredits> {
    if (credential.enterpriseId !== undefined && credential.enterpriseId !== '') {
      const enterprise = await this.fetchEnterpriseCredits(credential)
      if (enterprise !== undefined) return enterprise
      throw new Error('workbuddy upstream enterprise credit: no readable balance in the response')
    }
    const now = new Date()
    const format = (date: Date): string => [
      date.getFullYear().toString().padStart(4, '0'),
      (date.getMonth() + 1).toString().padStart(2, '0'),
      date.getDate().toString().padStart(2, '0'),
    ].join('-') + ' ' + [
      date.getHours().toString().padStart(2, '0'),
      date.getMinutes().toString().padStart(2, '0'),
      date.getSeconds().toString().padStart(2, '0'),
    ].join(':')
    const response = await fetch(`${billingBase(credential)}/v2/billing/meter/get-user-resource`, {
      method: 'POST',
      headers: billingHeaders(credential, await this.devicePair(credential)),
      body: JSON.stringify({
        PageNumber: 1,
        PageSize: 100,
        ProductCode: 'p_tcaca',
        Status: [0, 3],
        PackageEndTimeRangeBegin: format(now),
        PackageEndTimeRangeEnd: format(new Date(now.getTime() + 365 * 101 * 24 * 3600 * 1000)),
      }),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    const responseWrapper = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    const data = typeof responseWrapper['Response'] === 'object' && responseWrapper['Response'] !== null
      ? responseWrapper['Response'] as Record<string, unknown>
      : {}
    const inner = typeof data['Data'] === 'object' && data['Data'] !== null
      ? data['Data'] as Record<string, unknown>
      : {}
    const rawAccounts = Array.isArray(inner['Accounts']) ? inner['Accounts'] : []
    const accounts: WorkBuddyCreditAccount[] = []
    let total = 0
    const nowMs = Date.now()
    for (const raw of rawAccounts) {
      if (typeof raw !== 'object' || raw === null) continue
      const account = raw as Record<string, unknown>
      const unitRaw = account['CapacityUnit']
      const hasUnit = typeof unitRaw === 'string' && unitRaw.trim() !== ''
      const unit = hasUnit ? (unitRaw as string).trim().toLowerCase() : ''
      const isCreditsUnit = unit === 'credits' || unit === 'credit'
      const subProductRaw = account['SubProductCode']
      const isResourcePointsSubProduct = typeof subProductRaw === 'string'
        && subProductRaw.trim().toLowerCase().includes('resource_points')
      if (hasUnit ? !isCreditsUnit : isResourcePointsSubProduct) continue
      const numberField = (key: string): number => (typeof account[key] === 'number' ? account[key] as number : 0)
      const preciseField = (key: string): number => {
        const rawPrecise = account[`${key}Precise`]
        if (typeof rawPrecise === 'string' && rawPrecise !== '') {
          const parsed = Number.parseFloat(rawPrecise)
          if (Number.isFinite(parsed)) return parsed
        }
        if (typeof rawPrecise === 'number' && Number.isFinite(rawPrecise)) return rawPrecise
        return numberField(key)
      }
      const monthly = numberField('CapacityType') === 4
      const size = preciseField('CycleCapacitySize') || preciseField('CapacitySize')
      const hasCycle = account['CycleCapacityRemain'] !== undefined || account['CycleCapacityRemainPrecise'] !== undefined
      const remainRaw = hasCycle ? preciseField('CycleCapacityRemain') : preciseField('CapacityRemain')
      const remain = remainRaw < 0 ? 0 : remainRaw
      const cycleEndMs = parseBillingTime(account['CycleEndTime'])
      const expiresAtMs = monthly
        ? undefined
        : parseBillingTime(account['ExpiredTime']) ?? cycleEndMs ?? parseBillingTime(account['EndTime'])
      // Drop one-off gifts that are exhausted or already expired; monthly
      // resources are always kept (they reset every cycle).
      if (!monthly && (remain <= 0 || (expiresAtMs !== undefined && expiresAtMs <= nowMs))) continue
      total += remain
      accounts.push({
        packageName: typeof account['PackageName'] === 'string' ? account['PackageName'] : '(unnamed)',
        remain,
        size,
        ...(expiresAtMs === undefined ? {} : { endTimeMs: expiresAtMs }),
        ...(monthly ? { monthly: true } : {}),
      })
    }
    return { total, accounts }
  }

  /** Query today's check-in status without changing account state (both regions). */
  async fetchCheckinStatus(credential: WorkBuddyCredential): Promise<WorkBuddyCheckinStatus> {
    const response = await fetch(`${billingBase(credential)}/v2/billing/meter/checkin-activity-status`, {
      method: 'POST',
      headers: billingHeaders(credential, await this.devicePair(credential)),
      body: '{}',
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    const data = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    const numberField = (key: string): number => typeof data[key] === 'number' ? data[key] as number : 0
    return {
      active: data['active'] === true,
      todayCheckedIn: data['today_checked_in'] === true,
      streakDays: numberField('streak_days'),
      dailyCredit: numberField('daily_credit'),
      todayCredit: numberField('today_credit'),
      isStreakDay: data['is_streak_day'] === true,
      nextStreakDay: numberField('next_streak_day'),
      streakBonusDays: numberField('streak_bonus_days'),
      streakBonusCredit: numberField('streak_bonus_credit'),
      ...typeof data['claim_button_text'] === 'string' && data['claim_button_text'] !== ''
        ? { claimButtonText: data['claim_button_text'] }
        : {},
    }
  }

  /** Claim today's check-in reward. A WRITE against the billing host: explicit caller only. */
  async claimDailyCheckin(credential: WorkBuddyCredential): Promise<WorkBuddyCheckinClaim> {
    const response = await fetch(`${billingBase(credential)}/v2/billing/meter/daily-checkin`, {
      method: 'POST',
      headers: billingHeaders(credential, await this.devicePair(credential)),
      body: '{}',
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS),
    })
    const envelope = await readEnvelope(response)
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope)
    const data = typeof envelope.data === 'object' && envelope.data !== null
      ? envelope.data as Record<string, unknown>
      : {}
    const numberField = (key: string): number => typeof data[key] === 'number' ? data[key] as number : 0
    return {
      credit: numberField('credit'),
      streakDays: numberField('streak_days'),
      isStreakDay: data['is_streak_day'] === true,
    }
  }

  /**
   * One probe request: a real streaming chat call carrying the effort under
   * test.
   *
   * Shares `chatHeaders` with the normal chat path on purpose — the plan
   * forbids probing through anything but the plugin's own credential handling,
   * so a result describes what a real message would experience.
   *
   * The caller aborts as soon as a parseable event arrives; the body is never
   * assembled into an answer. `reasoning_effort` is omitted entirely (rather
   * than sent empty) when `effort` is undefined, so the baseline case is a
   * genuinely bare request.
   */
  async probeEffort(
    credential: WorkBuddyCredential,
    model: string,
    effort: string | undefined,
    signal: AbortSignal,
  ): Promise<ProbeAttempt> {
    const payload: Record<string, unknown> = {
      model,
      stream: true,
      messages: [{ role: 'user', content: PROBE_PROMPT }],
      max_tokens: PROBE_MAX_TOKENS,
    }
    if (effort !== undefined) payload['reasoning_effort'] = effort

    const device = await this.devicePair(credential)
    let response: Response
    try {
      response = await fetch(`${chatBase(credential)}/v2/chat/completions`, {
        method: 'POST',
        headers: { ...chatHeaders(credential, device), 'Authorization': `Bearer ${credential.accessToken}` },
        body: JSON.stringify(payload),
        signal,
      })
    } catch (error: unknown) {
      return { status: 0, streamed: false, detail: `transport error: ${String(error)}` }
    }

    if (!response.ok) {
      const text = (await response.text()).slice(0, ERROR_BODY_LIMIT)
      return { status: response.status, streamed: false, ...errorCodeOf(text) }
    }

    // Read until the first parseable event, then hang up: the probe wants the
    // acceptance signal, not a completion.
    const streamed = await readFirstEvent(response)
    return { status: response.status, streamed }
  }
}

/** Pull `extError.code` out of an upstream error body, if it is shaped that way. */
function errorCodeOf(text: string): { errorCode?: string; detail?: string } {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const wrapped = parsed as Record<string, unknown>
      const extError = wrapped['extError']
      if (typeof extError === 'object' && extError !== null && !Array.isArray(extError)) {
        const code = (extError as Record<string, unknown>)['code']
        if (typeof code === 'string') return { errorCode: code, detail: code }
      }
    }
  } catch {
    // Not JSON: fall through to a plain detail line.
  }
  return { detail: text.slice(0, 200) }
}

/**
 * Consume just enough of a streaming response to know it really streams.
 *
 * Returns true on the first chunk containing a data line. Cancels the body
 * afterwards; a stream that ends or errors before that counts as not streamed,
 * because an empty 200 is not evidence the effort was accepted.
 */
async function readFirstEvent(response: Response): Promise<boolean> {
  const body = response.body
  if (body === null) return false
  const reader = body.getReader()
  const decoder = new TextDecoder()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return false
      const text = decoder.decode(value, { stream: true })
      if (text.includes('data:')) return true
    }
  } catch {
    return false
  } finally {
    await reader.cancel().catch(() => {})
  }
}
