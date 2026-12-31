import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { hostIsLoopback, originIsLoopback } from './loopback.ts'
import { prepareChatBody, normalizeCredits, WorkBuddyUpstreamClient, type WorkBuddyUpstreamModel, type WorkBuddyRegion } from './upstream.ts'
import { parseUpstreamResetAt } from './probe.ts'
import { checkCooldown, clearModelCooldown, recordRateLimit } from './cooldown.ts'
import { CompletionAccumulator, readSse } from './sse.ts'
import { packageVersion } from './version.ts'
import { shapeChatBody, shapeOptionsFromEnv, type ShapeOptions } from './shape.ts'
import { responsesToChat, chatToResponsesObject, isReasoningOnlyStop, ResponsesStreamEncoder, type FrameWriter } from './responses.ts'
import { readModelAliasMap, resolveModelAlias } from './model-aliases.ts'
import { defaultProviderConfigPath } from './zcode.ts'
import { extractCreditCharge, readCreditUsage, recordCreditCharge } from './credit-usage.ts'

export type Region = WorkBuddyRegion
export interface RegionStore {
  resolve(): Promise<any>
  current(): Promise<any>
  status(): Promise<any>
  /**
   * 换号钩子（可选，只有池化存储实现）：chat 被上游以账号级错误拒绝时，
   * 记录这次失败并返回下一个可用凭据；无号可换或非账号级错误返回 undefined。
   */
  rotate?(failed: unknown, kind: string, model?: string): Promise<unknown | undefined>
}
export interface BridgeOptions {
  token: string
  port?: number
  stores: Record<Region, RegionStore>
  client?: Pick<WorkBuddyUpstreamClient, 'fetchModels' | 'chatStream' | 'fetchCredits'>
  timeoutMs?: number
  /** Bridge home; when set, a rejected request body is kept here for offline triage. */
  stateDir?: string
  /** ZCode provider_config.json override for tests (default: defaultProviderConfigPath()). */
  providerConfigPath?: string
  /** 请求体整形参数；默认读 WORKBUDDY_SHAPE_* 环境变量。 */
  shape?: ShapeOptions
}
const errorStatus = {
  hard_credit: 402,
  soft_rate: 429,
  model_busy: 429,
  session_dead: 401,
  gateway_auth: 401,
  model_not_found: 502,
  model_tier: 400,
  account_restricted: 403,
  policy_reject: 403,
  not_found: 404,
  server: 502,
  client: 400,
}
const MAX_BODY = 64 * 1024 * 1024
/** Resends allowed after the upstream's advisory 11128 block. */
const RESEND_ATTEMPTS = 2
/** Base backoff for a resend; multiplied by the attempt number. */
const RESEND_DELAY_MS = 400
/** 池模式下账号级失败允许的最大换号次数（至少覆盖全部已发现账号）。 */
const FAILOVER_ATTEMPTS = 6
/** 换号之间的最小间隔，避免并发重放耗尽备用账号。 */
const FAILOVER_SPACING_MS = 2_000

/** 上游明确返回业务码 6004（账号×模型频率限制）。 */
function isConfirmed6004(result: { status: number; kind: string; message?: string }): boolean {
  return result.status === 429 && result.kind === 'soft_rate' && /"code"\s*:\s*6004\b/u.test(String(result.message ?? ''))
}

/** 账号稳定标识，只用于冷却键（经 cooldownKey 哈希，不进日志或磁盘明文）。 */
function accountIdOf(credential: any): string {
  return String(credential?.uid ?? credential?.domain ?? '')
}
/** 会触发换号的错误类别：账号的问题，不是请求的问题。 */
const SWITCHABLE_KINDS = new Set(['hard_credit', 'soft_rate', 'session_dead', 'server', 'account_restricted'])
/** Ceiling for the request body kept beside a rejection, in bytes. */
const CAPTURE_LIMIT = 8 * 1024 * 1024

/**
 * Whether an upstream rejection is the advisory "send it again" block rather
 * than a verdict on the body. Measured 2026-11-12: `code: 11128`, message
 * "Illegal API invocation from an unapproved channel", `displayMsg` asking the
 * caller to resend. The same code also covers the `developer`-role rejection,
 * which never reaches here (it is rewritten in `prepareChatBody`).
 */
function isAdvisoryBlock(result: { status: number; message?: string }): boolean {
  if (result.status !== 400) return false
  const message = String(result.message ?? '')
  return /"code"\s*:\s*11128\b/u.test(message) || /send it again|重新发送|重新傳送/u.test(message)
}

/**
 * Keep the last rejected request beside the bridge state so a payload-specific
 * block can be bisected offline. Never surfaced over HTTP, and skipped when the
 * caller supplies no state directory (tests, embedding).
 */
async function captureRejectedRequest(stateDir: string | undefined, record: Record<string, unknown>): Promise<void> {
  try {
    if (stateDir === undefined) return
    const serialized = JSON.stringify(record)
    await mkdir(stateDir, { recursive: true })
    await writeFile(join(stateDir, 'last-rejected-request.json'), serialized.length > CAPTURE_LIMIT ? serialized.slice(0, CAPTURE_LIMIT) : serialized, 'utf8')
  } catch {
    // Diagnosis is best-effort; a rejection must still reach the client.
  }
}

/** The one wire protocol this bridge serves, in ZCode's `api.type` spelling. */
export const PROTOCOL = 'openai-responses'

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

/** Responses error types, aligned with the OpenAI SDK's mapping. */
function responsesErrorType(status: number): string {
  if (status === 401) return 'authentication_error'
  if (status === 403) return 'permission_error'
  if (status === 404) return 'not_found_error'
  if (status === 429) return 'rate_limit_error'
  if (status >= 500) return 'server_error'
  return 'invalid_request_error'
}

function fail(res: ServerResponse, status: number, code: string, message: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers })
  res.end(JSON.stringify({ error: { message, type: responsesErrorType(status), code } }))
}

/**
 * Headers for a `soft_rate` 429 (business code 6004), mirrored from upstream
 * `dsh-workbuddy-connect` shim: `x-should-retry: false` stops client retry
 * loops, and `Retry-After` comes from the reset sentence in the upstream body
 * (the gateway sends no header of its own). No time is invented: an
 * unparsable message sends no Retry-After.
 */
function softRateHeaders(message: string, nowMs = Date.now()): Record<string, string> {
  const headers: Record<string, string> = { 'x-should-retry': 'false' }
  const resetAtMs = parseUpstreamResetAt(message)
  if (resetAtMs !== undefined && resetAtMs > nowMs) {
    headers['retry-after'] = String(Math.max(1, Math.ceil((resetAtMs - nowMs) / 1000)))
  }
  return headers
}

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY) throw Object.assign(new Error('Request body exceeds 64 MiB'), { status: 413 })
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw Object.assign(new Error('Invalid JSON request'), { status: 400 }) }
}
function modelRow(region: Region, model: WorkBuddyUpstreamModel) {
  const credits = normalizeCredits(model.billing?.credits)
  return {
    id: model.id, object: 'model', created: 0, owned_by: `workbuddy-${region}`,
    name: `${model.name}${credits ? ` · ${credits}` : ''}`,
    context_length: model.contextWindow, context_window: model.contextWindow,
    max_output_tokens: model.maxTokens,
    input_modalities: model.supportsImages ? ['text', 'image'] : ['text'],
    output_modalities: ['text'], supports_vision: model.supportsImages,
    reasoning: model.reasoning, billing: model.billing,
  }
}

export function createBridge(options: BridgeOptions) {
  if (options.token.length < 24) throw new Error('Bridge token must contain at least 24 characters')
  const client = options.client ?? new WorkBuddyUpstreamClient()
  const shapeOptions = options.shape ?? shapeOptionsFromEnv()
  const shapeStats = { requests: 0, images: 0, duplicated: 0, shaped: 0, dropped: 0, bytesIn: 0, bytesOut: 0 }
  const modelsCache = new Map<Region, { identity: string; at: number; models: readonly WorkBuddyUpstreamModel[] }>()
  const loads = new Map<string, Promise<readonly WorkBuddyUpstreamModel[]>>()
  const providerConfigPath = options.providerConfigPath ?? defaultProviderConfigPath()

  /**
   * Models the user explicitly registered in ZCode (`personalModelIds`, with
   * aliases mapped back to real ids) become `keepIds` so same-name free/paid
   * variants are not silently collapsed into one (dsh #564). Best-effort:
   * missing/unreadable config yields [] and keeps the desktop cheapest default.
   */
  async function keepIdsFor(region: Region, enabledIds?: readonly string[]): Promise<string[]> {
    if (enabledIds !== undefined) return [...enabledIds]
    try {
      const raw = JSON.parse(await readFile(providerConfigPath, 'utf8'))
      const rules = raw?.config?.providerConfigRules?.providerRules
      if (!Array.isArray(rules)) return []
      const aliases = options.stateDir === undefined ? {} : await readModelAliasMap(options.stateDir, region).catch(() => ({}))
      for (const rule of rules) {
        if (!rule || rule.providerId !== `workbuddy-${region}`) continue
        const ids = rule.config.personalModelIds
        if (Array.isArray(ids)) return ids.filter((id: unknown): id is string => typeof id === 'string').map(id => resolveModelAlias(aliases, id))
      }
      return []
    } catch {
      return []
    }
  }

  async function models(region: Region, credential: any, enabledIds?: readonly string[]) {
    const identity = `${credential.domain}:${credential.uid}:${credential.enterpriseId ?? ''}`
    const cached = modelsCache.get(region)
    if (enabledIds === undefined && cached?.identity === identity && Date.now() - cached.at < 5 * 60_000) return cached.models
    const keepIds = await keepIdsFor(region, enabledIds)
    const key = `${region}:${identity}:${[...keepIds].sort().join(',')}`
    let pending = loads.get(key)
    if (!pending) {
      pending = client.fetchModels(credential, { keepIds }).then(found => {
        modelsCache.set(region, { identity, at: Date.now(), models: found })
        return found
      }).finally(() => loads.delete(key))
      loads.set(key, pending)
    }
    return pending
  }
  /**
   * Both credential spellings are accepted: OpenAI-style clients send
   * `Authorization: Bearer`, some clients only send `x-api-key`. Comparing
   * length first keeps `timingSafeEqual` from throwing on a mismatched input.
   */
  function authorized(headers: IncomingMessage['headers']): boolean {
    const expected = Buffer.from(`Bearer ${options.token}`)
    const candidates: string[] = []
    if (typeof headers.authorization === 'string') candidates.push(headers.authorization)
    if (typeof headers['x-api-key'] === 'string') candidates.push(`Bearer ${headers['x-api-key']}`)
    if (Array.isArray(headers['x-api-key'])) {
      for (const key of headers['x-api-key']) candidates.push(`Bearer ${key}`)
    }
    return candidates.some(candidate => {
      const actual = Buffer.from(candidate)
      return actual.length === expected.length && timingSafeEqual(actual, expected)
    })
  }
  const server = createServer((req, res) => { void handle(req, res) })
  server.requestTimeout = 120_000
  server.headersTimeout = 30_000
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const controller = new AbortController()
    const abort = () => { if (!res.writableFinished) controller.abort() }
    res.on('close', abort)
    const timeout = setTimeout(() => controller.abort(new Error('WorkBuddy request timed out')), options.timeoutMs ?? 5 * 60_000)
    timeout.unref()
    let encoder: ResponsesStreamEncoder | undefined
    try {
      if (!hostIsLoopback(req.headers.host) || !originIsLoopback(req.headers.origin)) {
        fail(res, 403, 'origin_not_allowed', 'Only localhost requests are accepted'); return
      }
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname.replace(/\/$/, '')
      if (!authorized(req.headers)) {
        fail(res, 401, 'unauthorized', 'Missing or invalid bridge API key'); return
      }
      if (req.method === 'GET' && path === '/healthz') {
        json(res, 200, { ok: true, service: 'workbuddy-connect', version: packageVersion() }); return
      }
      if (req.method === 'GET' && path === '/status') {
        const regions = Object.fromEntries(await Promise.all((['cn', 'global'] as const).map(async region => {
          const status = await options.stores[region].status()
          const creditUsage = options.stateDir === undefined ? undefined : await readCreditUsage(options.stateDir, region)
          return [region, { state: status.state, domain: status.domain, expiresAtMs: status.expiresAtMs, ...(status.pool === undefined ? {} : { pool: status.pool }), ...(creditUsage === undefined ? {} : { creditUsage }) }]
        })))
        json(res, 200, {
          regions,
          protocol: PROTOCOL,
          shape: {
            ...shapeStats,
            maxBytes: shapeOptions.maxBytes,
            maxImages: shapeOptions.maxImages,
            imageMaxDim: shapeOptions.imageMaxDim,
            shrinker: shapeOptions.ffmpeg === undefined ? 'none' : 'ffmpeg',
          },
        }); return
      }
      const match = /^\/(cn|global)\/v1\/(models|responses|credits)$/.exec(path)
      if (match === null) { fail(res, 404, 'not_found', 'Unknown bridge route'); return }
      const region = match[1] as Region
      const route = match[2]
      let credential: any
      try { credential = await options.stores[region].resolve() }
      catch { fail(res, 401, 'not_signed_in', `Sign in to WorkBuddy ${region} desktop again, then retry`); return }
      if (req.method === 'GET' && route === 'models') {
        json(res, 200, { object: 'list', data: (await models(region, credential)).map(m => modelRow(region, m)) }); return
      }
      if (req.method === 'GET' && route === 'credits') {
        const balance = await client.fetchCredits(credential)
        const creditUsage = options.stateDir === undefined ? undefined : await readCreditUsage(options.stateDir, region)
        const poolStore = options.stores[region] as unknown as { poolCreditsSummary?: () => Promise<unknown> }
        const pool = typeof poolStore.poolCreditsSummary === 'function' ? await poolStore.poolCreditsSummary().catch(() => undefined) : undefined
        json(res, 200, { ...balance, ...(creditUsage === undefined ? {} : { creditUsage }), ...(pool === undefined ? {} : { pool }) }); return
      }
      if (req.method !== 'POST' || route !== 'responses') {
        fail(res, 405, 'method_not_allowed', 'Unsupported HTTP method'); return
      }
      if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
        fail(res, 415, 'unsupported_media_type', 'Content-Type must be application/json'); return
      }
      const body = await readJson(req)
      if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.model !== 'string') {
        fail(res, 400, 'invalid_request', 'A model is required'); return
      }
      // The rest of this handler speaks chat completions: the Responses request
      // is rewritten once, and the upstream stream is re-encoded on the way out.
      const chat: Record<string, any> = responsesToChat(body)
      if (!Array.isArray(chat['messages']) || chat['messages'].length === 0) {
        fail(res, 400, 'invalid_request', 'A non-empty input is required'); return
      }
      // ZCode's picker labels are the modelIds install registered as display
      // aliases (`模型名 · x倍率`). Map them back to the real upstream id here;
      // an unlisted id (old sessions, direct API use) passes through untouched.
      const requestedModel = body.model
      const aliases = options.stateDir === undefined ? {} : await readModelAliasMap(options.stateDir, region).catch(() => ({}))
      const realModelId = resolveModelAlias(aliases, requestedModel)
      chat['model'] = realModelId
      const catalog = await models(region, credential)
      const model = catalog.find(m => m.id === realModelId)
      if (!model) {
        fail(res, 404, 'model_not_found', 'Model is not available in this WorkBuddy region'); return
      }
      const hasImage = chat['messages'].some((m: any) => Array.isArray(m?.content) && m.content.some((p: any) => p?.type === 'image_url'))
      if (hasImage && !model.supportsImages) {
        fail(res, 400, 'unsupported_image', 'This model does not support image input'); return
      }
      const stream = body.stream === true
      // Global WorkBuddy rejects a user-first conversation with code 11128.
      // Developer messages become system in responsesToChat / prepareChatBody.
      if (region === 'global' && !['system', 'developer'].includes(chat['messages'][0]?.role)) {
        chat['messages'].unshift({ role: 'system', content: 'You are a helpful coding assistant.' })
      }
      if (chat['max_completion_tokens'] !== undefined) {
        chat['max_tokens'] ??= chat['max_completion_tokens']
        delete chat['max_completion_tokens']
      }
      delete chat['stream_options']
      // Only forward efforts declared by this account's live catalog. An
      // unknown client default must not break an otherwise supported model.
      if (chat['reasoning_effort'] && !model.reasoning?.supportedEfforts?.includes(chat['reasoning_effort'])) delete chat['reasoning_effort']
      chat['max_tokens'] = Math.min(chat['max_tokens'] ?? model.maxTokens, model.maxTokens)
      // 图片去重 / 缩图 / 超预算丢最旧的图；其余字段原样转发。
      const shaped = await shapeChatBody(chat, shapeOptions)
      if (shaped.images > 0) {
        shapeStats.requests += 1
        shapeStats.images += shaped.images
        shapeStats.duplicated += shaped.duplicated
        shapeStats.shaped += shaped.shaped
        shapeStats.dropped += shaped.dropped
        shapeStats.bytesIn += shaped.bytesIn
        shapeStats.bytesOut += shaped.bytesOut
      }
      if (shaped.overBudget) {
        fail(res, 413, 'request_too_large', `Request is ${shaped.bytesOut} bytes after local image shaping, over this bridge's ${shapeOptions.maxBytes}-byte budget; send fewer images or raise WORKBUDDY_SHAPE_MAX_BYTES`); return
      }
      const prepared = prepareChatBody(JSON.stringify(chat))
      // Cross-account 6004 cascade guard:
      //  - a MODEL-wide pause (after a confirmed 6004 on this model) blocks the
      //    request locally without replaying it against other accounts;
      //  - an ACCOUNT-specific reset time (6004 is account × model) does NOT
      //    block the model: exclude that account and rotate to the next usable
      //    pool member before sending.
      let result: Awaited<ReturnType<WorkBuddyUpstreamClient['chatStream']>> | undefined
      if (options.stateDir !== undefined) {
        const modelPausedUntil = await checkCooldown({ stateDir: options.stateDir, region, model: realModelId })
        if (modelPausedUntil !== undefined) {
          fail(res, 429, 'soft_rate', `WorkBuddy ${region} paused ${realModelId} until ${new Date(modelPausedUntil).toISOString()} (6004 cascade guard)`, {
            'x-should-retry': 'false',
            'retry-after': String(Math.max(1, Math.ceil((modelPausedUntil - Date.now()) / 1000))),
          })
          return
        }
        let rotated = 0
        for (;;) {
          const accountResetUntil = await checkCooldown({ stateDir: options.stateDir, region, model: realModelId, account: accountIdOf(credential) })
          if (accountResetUntil === undefined) break
          const next = rotated >= FAILOVER_ATTEMPTS
            ? undefined
            : await options.stores[region].rotate?.(credential, 'soft_rate', realModelId)
          if (next === undefined || next === credential) {
            fail(res, 429, 'soft_rate', `WorkBuddy ${region} account is rate-limited for ${realModelId} until ${new Date(accountResetUntil).toISOString()}`, {
              'x-should-retry': 'false',
              'retry-after': String(Math.max(1, Math.ceil((accountResetUntil - Date.now()) / 1000))),
            })
            return
          }
          credential = next
          rotated += 1
          if (controller.signal.aborted) return
        }
      }
      const openUpstream = async (): Promise<Extract<Awaited<ReturnType<typeof client.chatStream>>, { ok: true }> | undefined> => {
        let current: any = await client.chatStream(credential, prepared, controller.signal)
        // The upstream sometimes answers 11128 ("Request blocked. Please send it
        // again") for a request it would accept a moment later: resend as instructed.
        for (let resend = 0; !current.ok && resend < RESEND_ATTEMPTS && isAdvisoryBlock(current); resend++) {
          await new Promise(resolve => setTimeout(resolve, RESEND_DELAY_MS * (resend + 1)))
          if (controller.signal.aborted) break
          current = await client.chatStream(credential, prepared, controller.signal)
        }
        // 账号级失败（429/402/401/502）换下一个池内账号重试；确认 6004 记冷却并停止换号。
        for (let failover = 0; !current.ok && failover < FAILOVER_ATTEMPTS; failover++) {
          if (!SWITCHABLE_KINDS.has(current.kind) || controller.signal.aborted) break
          if (isConfirmed6004(current)) {
            if (options.stateDir !== undefined) {
              await recordRateLimit({
                stateDir: options.stateDir, region, model: realModelId,
                account: accountIdOf(credential),
                resetAtMs: parseUpstreamResetAt(String(current.message ?? '')),
              })
            }
            break
          }
          const next = await options.stores[region].rotate?.(credential, current.kind, realModelId)
          if (next === undefined || next === credential) break
          if (failover > 0) await new Promise(resolve => setTimeout(resolve, FAILOVER_SPACING_MS))
          if (controller.signal.aborted) break
          credential = next
          current = await client.chatStream(credential, prepared, controller.signal)
        }
        if (current.ok) {
          result = current
          if (options.stateDir !== undefined) {
            await clearModelCooldown({ stateDir: options.stateDir, region, model: realModelId })
          }
          return current
        }
        result = current
        // The client keeps the vendor-neutral message; operator detail goes to stderr.
        const detail = String(current.message ?? '').replace(/\s+/gu, ' ').trim().slice(0, 300)
        console.error(`workbuddy-connect: upstream rejected ${region}/${realModelId} (${current.kind}, HTTP ${current.status}): ${detail}`)
        await captureRejectedRequest(options.stateDir, {
          at: new Date().toISOString(), region, model: realModelId,
          kind: current.kind, status: current.status, upstream: detail, chat,
        })
        return undefined
      }
      const drainUpstream = async (body: ReadableStream<Uint8Array>, onChunk?: (chunk: any) => Promise<void>) => {
        const accumulator = new CompletionAccumulator()
        let sawDone = false
        let finished = false
        for await (const payload of readSse(body, controller.signal)) {
          if (payload === '[DONE]') { sawDone = true; break }
          let chunk: any
          try { chunk = JSON.parse(payload) } catch { throw new Error('Malformed upstream stream') }
          if (chunk.error) throw new Error('Upstream stream reported an error')
          if (chunk.choices?.some((choice: any) => choice.finish_reason)) finished = true
          accumulator.add(chunk)
          if (onChunk !== undefined) await onChunk(chunk)
        }
        if (!sawDone || !finished) throw new Error('Upstream stream ended before completion')
        return accumulator.result()
      }

      let completion: any
      if (!stream) {
        // Non-streaming: buffer upstream first so a reasoning-only `stop` (dsh #574)
        // can be resent once inside the bridge and still reported as an HTTP error
        // (retryable) instead of a 200 empty turn.
        for (let attempt = 0; attempt < 2; attempt++) {
          const opened = await openUpstream()
          if (opened === undefined) {
            const r = result as Exclude<Awaited<ReturnType<typeof client.chatStream>>, { ok: true }>
            fail(
              res,
              errorStatus[r.kind],
              r.kind,
              `WorkBuddy ${region} rejected the request (${r.kind}, HTTP ${r.status})`,
              r.kind === 'soft_rate' ? softRateHeaders(String(r.message ?? '')) : {},
            )
            return
          }
          if (!opened.response.body || !opened.response.headers.get('content-type')?.includes('text/event-stream')) {
            await opened.response.body?.cancel()
            fail(res, 502, 'upstream_protocol', 'WorkBuddy returned an unexpected response format'); return
          }
          completion = await drainUpstream(opened.response.body)
          if (!isReasoningOnlyStop(completion)) break
          console.error(`workbuddy-connect: reasoning-only stop for ${region}/${realModelId} (attempt ${attempt + 1}); ${attempt === 0 ? 'resending once' : 'reporting empty response'}`)
        }
        if (isReasoningOnlyStop(completion)) {
          fail(res, 502, 'empty_response', `WorkBuddy ${region} returned an empty response (reasoning only); retry the request`)
          return
        }
        if (options.stateDir !== undefined) {
          await recordCreditCharge(options.stateDir, region, extractCreditCharge(completion.usage), realModelId)
        }
        json(res, 200, chatToResponsesObject(completion, model.id))
      } else {
        const opened = await openUpstream()
        if (opened === undefined) {
          const r = result as Exclude<Awaited<ReturnType<typeof client.chatStream>>, { ok: true }>
          fail(
            res,
            errorStatus[r.kind],
            r.kind,
            `WorkBuddy ${region} rejected the request (${r.kind}, HTTP ${r.status})`,
            r.kind === 'soft_rate' ? softRateHeaders(String(r.message ?? '')) : {},
          )
          return
        }
        if (!opened.response.body || !opened.response.headers.get('content-type')?.includes('text/event-stream')) {
          await opened.response.body?.cancel()
          fail(res, 502, 'upstream_protocol', 'WorkBuddy returned an unexpected response format'); return
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' })
        res.flushHeaders()
        const sink: FrameWriter = async frame => {
          if (!res.write(frame)) await once(res, 'drain', { signal: controller.signal })
        }
        encoder = new ResponsesStreamEncoder(sink, model.id)
        await encoder.start()
        completion = await drainUpstream(opened.response.body, chunk => encoder!.push(chunk))
        if (isReasoningOnlyStop(completion)) {
          console.error(`workbuddy-connect: reasoning-only stop in stream for ${region}/${realModelId}; reporting failed stream`)
          await encoder.fail('WorkBuddy returned an empty response (reasoning only); retry the request')
        } else {
          await encoder.finish()
        }
        if (!isReasoningOnlyStop(completion) && options.stateDir !== undefined) {
          await recordCreditCharge(options.stateDir, region, extractCreditCharge(completion.usage), realModelId)
        }
        res.end()
      }
    } catch (error: any) {
      if (res.destroyed) return
      if (!res.headersSent) {
        fail(res, error.status ?? 502, 'bridge_error', error.status ? error.message : 'WorkBuddy request failed; retry or check the desktop login and network')
      } else if (encoder !== undefined) {
        await encoder.fail('WorkBuddy stream interrupted; retry the request')
        res.end()
      } else {
        res.end()
      }
    } finally {
      clearTimeout(timeout)
      res.off('close', abort)
    }
  }
  return {
    server,
    async listen() {
      server.listen(options.port ?? 10108, '127.0.0.1')
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Could not resolve bridge listener')
      return `http://127.0.0.1:${address.port}`
    },
    async close() {
      const done = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      server.closeAllConnections()
      await done
    },
  }
}
