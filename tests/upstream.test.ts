import test from 'node:test'
import assert from 'node:assert/strict'
import { WorkBuddyUpstreamClient, classifyUpstreamError, mergeModelRosters, parseCatalogDocument, dedupeByNameKeepingCheapest } from '../src/upstream.ts'

const credential = (domain: string, enterprise = false) => ({
  domain,
  accessToken: 'fixture',
  uid: 'u-1',
  ...(enterprise ? { enterpriseId: 'e-9' } : {}),
  expiresAtMs: 1,
  refreshToken: '',
  source: 'desktop' as const,
})

const catalogBody = (modelIds: readonly string[]) => ({
  code: 0,
  data: {
    models: modelIds.map(id => ({ id, maxInputTokens: 100, maxOutputTokens: 10 })),
    agents: [{ name: 'cli', models: modelIds }],
  },
})

interface CapturedCall {
  url: string
  init: RequestInit
  respondWith: () => Response
}

/** Swap global fetch for a scripted responder and record every call. */
function interceptFetch(respond: (call: { url: string; init: RequestInit }) => Response): {
  calls: CapturedCall[]
  restore: () => void
} {
  const calls: CapturedCall[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (url: any, init: any) => {
    const call: CapturedCall = {
      url: String(url),
      init: init ?? {},
      respondWith: () => respond({ url: String(url), init: init ?? {} }),
    }
    calls.push(call)
    return call.respondWith()
  }) as typeof fetch
  return { calls, restore: () => { globalThis.fetch = original } }
}

const headerOf = (init: RequestInit, name: string): string => {
  const headers = new Headers(init.headers as HeadersInit)
  return headers.get(name) ?? ''
}

test('CN model discovery reads /v3/config as the app and keeps the verified /console fallback last', async () => {
  const { calls, restore } = interceptFetch(({ url }) => Response.json(catalogBody(['test'])))
  try {
    const client = new WorkBuddyUpstreamClient()
    const models = await client.fetchModels(credential('www.codebuddy.cn', true))
    assert.deepEqual(calls.map(call => call.url), [
      'https://copilot.tencent.com/v3/config',
      'https://www.codebuddy.cn/console/enterprises/e-9/config/models',
    ])
    // app 渠道身份 + 账号身份头一起走
    assert.equal(headerOf(calls[0].init, 'User-Agent'), 'WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0')
    assert.equal(headerOf(calls[0].init, 'X-User-Id'), 'u-1')
    assert.equal(headerOf(calls[0].init, 'X-Enterprise-Id'), 'e-9')
    assert.equal(headerOf(calls[0].init, 'X-Tenant-Id'), 'e-9')
    assert.equal(headerOf(calls[0].init, 'X-Domain'), 'www.codebuddy.cn')
    assert.deepEqual(models.map(model => model.id), ['test'])
  } finally { restore() }
})

test('CN discovery degrades /v3/config -> /v2 -> /console, keeping the verified shape last', async () => {
  const { calls, restore } = interceptFetch(({ url }) => {
    if (String(url).endsWith('/v3/config')) return Response.json({ code: 403, msg: 'forbidden' })
    return Response.json(catalogBody(['legacy']))
  })
  try {
    const client = new WorkBuddyUpstreamClient()
    const models = await client.fetchModels(credential('www.codebuddy.cn'))
    assert.deepEqual(calls.map(call => call.url), [
      'https://copilot.tencent.com/v3/config',
      'https://copilot.tencent.com/v2/enterprises/personal/models',
    ])
    assert.deepEqual(models.map(model => model.id), ['legacy'])
  } finally { restore() }
})

test('CN discovery reaches the legacy /console document only when both modern paths fail', async () => {
  const { calls, restore } = interceptFetch(({ url }) => {
    if (!String(url).endsWith('/console/enterprises/personal/models')) {
      return Response.json({ code: 500, msg: 'boom' })
    }
    return Response.json(catalogBody(['console']))
  })
  try {
    const client = new WorkBuddyUpstreamClient()
    const models = await client.fetchModels(credential('www.codebuddy.cn'))
    assert.deepEqual(calls.map(call => call.url), [
      'https://copilot.tencent.com/v3/config',
      'https://copilot.tencent.com/v2/enterprises/personal/models',
      'https://copilot.tencent.com/console/enterprises/personal/models',
    ])
    assert.deepEqual(models.map(model => model.id), ['console'])
    // 最后一级是逐字节验证过的旧形状：CLIENT_UA、不带账号身份头
    const last = calls[2]
    assert.equal(headerOf(last.init, 'User-Agent'), 'CLI/2.63.2 CodeBuddy/2.63.2')
    assert.equal(headerOf(last.init, 'X-User-Id'), '')
  } finally { restore() }
})

test('global discovery reads /v3/config per client channel and merges the two rosters', async () => {
  const { calls, restore } = interceptFetch(({ init }) => {
    const ua = headerOf(init, 'User-Agent')
    return Response.json(catalogBody(ua === 'WorkBuddy/5.8.3' ? ['app-only'] : ['cli-only']))
  })
  try {
    const client = new WorkBuddyUpstreamClient({ globalCatalogMode: 'legacy' })
    const models = await client.fetchModels(credential('www.workbuddy.ai'))
    assert.deepEqual(calls.map(call => call.url), [
      'https://www.workbuddy.ai/v3/config',
      'https://www.workbuddy.ai/v3/config',
    ])
    // 先 CLI 渠道后 app 渠道；app 渠道带 X-Product/X-Requested-With
    assert.equal(headerOf(calls[0].init, 'User-Agent'), 'CLI/2.63.2 CodeBuddy/2.63.2')
    assert.equal(headerOf(calls[1].init, 'User-Agent'), 'WorkBuddy/5.8.3')
    assert.equal(headerOf(calls[1].init, 'X-Product'), 'SaaS')
    assert.equal(headerOf(calls[1].init, 'X-Requested-With'), 'XMLHttpRequest')
    // CLI 名册在前（结算价格以它为准），app 独有的行追加在后
    assert.deepEqual(models.map(model => model.id), ['cli-only', 'app-only'])
  } finally { restore() }
})

test('global discovery degrades to the surviving channel and finally to the legacy /v2 directory', async () => {
  const { calls, restore } = interceptFetch(({ url, init }) => {
    // CLI 渠道被网关拒 → app 渠道单独成册，不落到 legacy
    if (String(url).endsWith('/v3/config') && headerOf(init, 'User-Agent') === 'CLI/2.63.2 CodeBuddy/2.63.2') {
      return new Response('gateway error', { status: 502 })
    }
    return Response.json(catalogBody(['app-only']))
  })
  try {
    const client = new WorkBuddyUpstreamClient({ globalCatalogMode: 'legacy' })
    const models = await client.fetchModels(credential('www.workbuddy.ai'))
    assert.deepEqual(models.map(model => model.id), ['app-only'])
    assert.equal(calls.length, 2)
  } finally { restore() }

  const second = interceptFetch(({ url }) => {
    if (String(url).endsWith('/v2/enterprises/personal/models')) return Response.json(catalogBody(['legacy']))
    return new Response('down', { status: 502 })
  })
  try {
    const client = new WorkBuddyUpstreamClient({ globalCatalogMode: 'legacy' })
    const models = await client.fetchModels(credential('www.workbuddy.ai'))
    assert.deepEqual(second.calls.map(call => call.url), [
      'https://www.workbuddy.ai/v3/config',
      'https://www.workbuddy.ai/v3/config',
      'https://www.workbuddy.ai/v2/enterprises/personal/models',
    ])
    assert.deepEqual(models.map(model => model.id), ['legacy'])
  } finally { second.restore() }
})

test('mergeModelRosters keeps primary rows and appends secondary-only rows', () => {
  const primary = [model('a', 'x0.10'), model('b', 'x0.03')]
  const secondary = [model('b', 'x0.99'), model('c', 'x0.11')]
  const merged = mergeModelRosters(primary, secondary)
  assert.deepEqual(merged.map(m => m.id), ['a', 'b', 'c'])
  // 价格冲突时以 primary（CLI 渠道）为准
  assert.equal(merged.find(m => m.id === 'b')?.billing.credits, 'x0.03')
})

test('parseCatalogDocument skips disabled rows and requires a cli agent', () => {
  const parsed = parseCatalogDocument({
    models: [
      { id: 'on', maxInputTokens: 10, maxOutputTokens: 5 },
      { id: 'off', maxInputTokens: 10, maxOutputTokens: 5, disabled: true },
    ],
    agents: [{ name: 'cli', models: ['on', 'off', 'ghost'] }],
  })
  assert.deepEqual(parsed.map(m => m.id), ['on'])
  assert.throws(() => parseCatalogDocument({ models: [], agents: [{ name: 'app', models: ['x'] }] }),
    /lists no cli agent models/)
})

test('chat carries the gate headers while refresh stays on the verified legacy shape', async () => {
  const { calls, restore } = interceptFetch(({ url }) => {
    if (String(url).endsWith('/v2/chat/completions')) {
      return new Response('data: {}\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }
    return Response.json({ code: 0, data: { accessToken: 'renewed' } })
  })
  try {
    const client = new WorkBuddyUpstreamClient()
    await client.chatStream(credential('www.codebuddy.cn'), '{}')
    // chat 路径补上官方客户端的闸门头（按区切语言）
    assert.equal(headerOf(calls[0].init, 'X-CodeBuddy-Request'), '1')
    assert.equal(headerOf(calls[0].init, 'Accept-Language'), 'zh-CN')
    // 会话身份三连每次现生成、互不相同（国际网关的第二道闸，上游 issue #66）
    const conversationId = headerOf(calls[0].init, 'X-Conversation-ID')
    assert.notEqual(conversationId, '')
    assert.notEqual(headerOf(calls[0].init, 'X-Conversation-Request-ID'), '')
    assert.notEqual(headerOf(calls[0].init, 'X-Conversation-Message-ID'), '')
    assert.notEqual(conversationId, headerOf(calls[0].init, 'X-Conversation-Request-ID'))
    await client.refreshToken(credential('www.codebuddy.cn'))
    // refresh 是"失败即掉登录"的一跳：字节不跟随 chat 对齐，不带闸门头
    const refresh = calls[1]
    assert.equal(headerOf(refresh.init, 'X-CodeBuddy-Request'), '')
    assert.equal(headerOf(refresh.init, 'Accept-Language'), '')
    assert.equal(headerOf(refresh.init, 'X-Auth-Refresh-Source'), 'workbuddy')
  } finally { restore() }
})

test('billing headers identify the same client as chat and match the region language', async () => {
  const { calls, restore } = interceptFetch(() => Response.json({ code: 0, data: {} }))
  try {
    const client = new WorkBuddyUpstreamClient()
    await client.fetchCredits({ ...credential('www.codebuddy.cn'), enterpriseId: undefined })
    const headers = calls[0].init.headers as HeadersInit
    const h = new Headers(headers)
    // UA 用单段 app 形态（billing 域官方不带 CLI 段），与 chat 的 CLIENT_UA 同人不同声道
    assert.equal(h.get('User-Agent'), 'WorkBuddy/5.8.3')
    assert.equal(h.get('X-CodeBuddy-Request'), '1')
    assert.equal(h.get('Accept-Language'), 'zh-CN')
    assert.equal(h.get('Origin'), 'https://www.codebuddy.cn')
    assert.equal(h.get('X-Requested-With'), 'XMLHttpRequest')
  } finally { restore() }
})

function model(id: string, credits: string) {
  return {
    id,
    name: id,
    contextWindow: 100,
    maxTokens: 10,
    supportsImages: false,
    reasoning: { supports: false, onlyReasoning: false, canDisableThinking: true },
    billing: { credits, badges: [] as string[] },
  }
}

test('classifyUpstreamError reads business codes and gateway edge pages', () => {
  // 14018 "Credits exhausted" is hard_credit even without a marker match
  assert.equal(classifyUpstreamError(429, JSON.stringify({ error: { data: { code: 14018, msg: 'done' } } })), 'hard_credit')
  // 14003 model-scoped throttle is model_busy, not soft_rate
  assert.equal(classifyUpstreamError(429, JSON.stringify({ code: 14003, msg: 'too many requests' })), 'model_busy')
  // 11102 retired model id is model_not_found
  assert.equal(classifyUpstreamError(400, JSON.stringify({ code: 11102, msg: 'service info not found' })), 'model_not_found')
  // 11158 account plan does not include this model (not a credential failure)
  assert.equal(classifyUpstreamError(400, JSON.stringify({ code: 11158, msg: 'model not included in plan' })), 'model_tier')
  // 12153 session dead
  assert.equal(classifyUpstreamError(401, JSON.stringify({ code: 12153, msg: 'x' })), 'session_dead')
  // APISIX/openresty HTML 401 is gateway_auth, not client
  assert.equal(classifyUpstreamError(401, '<html><head><title>401 Authorization Required</title></head><body>openresty</body></html>'), 'gateway_auth')
  // plain 400 stays client
  assert.equal(classifyUpstreamError(400, JSON.stringify({ code: 40001, msg: 'bad field' })), 'client')
})

test('chat sends attribution, root-request and private-data headers; refresh sends none of them', async () => {
  const { calls, restore } = interceptFetch(({ url }) => {
    if (String(url).endsWith('/v2/chat/completions')) {
      return new Response('data: {}\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }
    return Response.json({ code: 0, data: { accessToken: 'renewed' } })
  })
  try {
    const client = new WorkBuddyUpstreamClient()
    await client.chatStream(credential('www.codebuddy.cn'), '{}')
    const chat = new Headers(calls[0].init.headers as HeadersInit)
    assert.equal(chat.get('X-Product'), 'WorkBuddy')
    assert.equal(chat.get('X-IDE-Name'), 'WorkBuddy')
    assert.equal(chat.get('X-IDE-Type'), 'WorkBuddy')
    assert.equal(chat.get('X-Agent-Purpose'), 'conversation')
    assert.equal(chat.get('X-IDE-Version'), '5.8.3')
    assert.equal(chat.get('X-Private-Data'), 'true')
    assert.equal(chat.get('X-Root-Request-ID'), chat.get('X-Conversation-Request-ID'))
    await client.refreshToken(credential('www.codebuddy.cn'))
    const refresh = new Headers(calls[1].init.headers as HeadersInit)
    assert.equal(refresh.get('X-Private-Data'), null)
    assert.equal(refresh.get('X-Root-Request-ID'), null)
    assert.equal(refresh.get('X-Product'), null)
  } finally { restore() }
})

test('WORKBUDDY_CN_BASE redirects CN requests to an allowlisted host only', async () => {
  const { calls, restore } = interceptFetch(() => Response.json(catalogBody(['host'])))
  const previous = process.env['WORKBUDDY_CN_BASE']
  try {
    process.env['WORKBUDDY_CN_BASE'] = 'https://wb.tencentbuddy.com'
    const client = new WorkBuddyUpstreamClient()
    await client.fetchModels(credential('www.codebuddy.cn'))
    assert.equal(calls[0].url, 'https://wb.tencentbuddy.com/v3/config')
    process.env['WORKBUDDY_CN_BASE'] = 'https://wb.tencentbuddy.com.evil.example'
    await client.fetchModels(credential('www.codebuddy.cn'))
    assert.equal(calls[1].url, 'https://copilot.tencent.com/v3/config')
    // Origin/Referer stay on the billing host: they describe the web app, not the socket.
    assert.equal(headerOf(calls[0].init, 'Origin'), 'https://www.codebuddy.cn')
  } finally {
    if (previous === undefined) delete process.env['WORKBUDDY_CN_BASE']
    else process.env['WORKBUDDY_CN_BASE'] = previous
    restore()
  }
})

test('fetchCredits keeps credit-unit packages, prefers precise values and keeps monthly resources', async () => {
  const billing = {
    code: 0,
    data: {
      Response: {
        Data: {
          Accounts: [
            { PackageName: 'gift', CapacityUnit: 'credits', CapacityType: 1, CycleCapacitySize: 25, CycleCapacityRemain: 24, CycleCapacityRemainPrecise: '24.61', ExpiredTime: '2099-01-01 00:00:00' },
            { PackageName: 'bonus', CapacityUnit: 'credit', CapacityType: 1, CapacitySize: 10, CapacityRemain: 10, ExpiredTime: '2099-01-01 00:00:00' },
            { PackageName: 'points', CapacityUnit: 'point', CapacityType: 1, CapacitySize: 15000, CapacityRemain: 15000, ExpiredTime: '2099-01-01 00:00:00' },
            { PackageName: 'expired-gift', CapacityUnit: 'credits', CapacityType: 1, CapacitySize: 5, CapacityRemain: 5, ExpiredTime: '2000-01-01 00:00:00' },
            { PackageName: 'monthly', CapacityUnit: 'credits', CapacityType: 4, CycleCapacitySize: 100, CycleCapacityRemain: 80, CycleEndTime: '2099-02-01 00:00:00' },
          ],
        },
      },
    },
  }
  const { calls, restore } = interceptFetch(() => Response.json(billing))
  try {
    const client = new WorkBuddyUpstreamClient()
    const credits = await client.fetchCredits({ ...credential('www.codebuddy.cn'), enterpriseId: undefined })
    assert.equal(credits.accounts.length, 3)
    assert.equal(credits.total, 24.61 + 10 + 80)
    const gift = credits.accounts.find(row => row.packageName === 'gift')
    assert.equal(gift?.remain, 24.61)
    assert.ok(gift?.endTimeMs !== undefined)
    const monthly = credits.accounts.find(row => row.packageName === 'monthly')
    assert.equal(monthly?.monthly, true)
    assert.equal(monthly?.endTimeMs, undefined)
    assert.equal(calls[0].url, 'https://www.codebuddy.cn/v2/billing/meter/get-user-resource')
  } finally { restore() }
})

test('enterprise accounts read the enterprise credit endpoint', async () => {
  const { calls, restore } = interceptFetch(() => Response.json({ code: 0, data: { credit: 30, limitNum: 200, cycleResetTime: '2026-12-01 00:00:00' } }))
  try {
    const client = new WorkBuddyUpstreamClient()
    const credits = await client.fetchCredits(credential('www.codebuddy.cn', true))
    assert.equal(calls[0].url, 'https://www.codebuddy.cn/billing/meter/get-enterprise-user-usage')
    assert.equal(credits.total, 170)
    assert.equal(credits.accounts[0]?.monthly, true)
  } finally { restore() }
})

test('global codebuddy.ai credentials use the codebuddy.ai gateway', async () => {
  const { calls, restore } = interceptFetch(() => Response.json(catalogBody(['x'])))
  try {
    const client = new WorkBuddyUpstreamClient()
    await client.fetchModels(credential('www.codebuddy.ai'))
    assert.ok(calls.every(call => call.url.startsWith('https://www.codebuddy.ai/')))
  } finally { restore() }
})

test('global desktop catalog mode selects 5.13.4 UA, dedupes by name and overlays CLI prices', async () => {
  const desktop = {
    code: 0,
    data: {
      models: [
        { id: 'hy4.1-flash', name: 'Hy4.1 flash', credits: 'x0.00', maxInputTokens: 960000, maxOutputTokens: 64000 },
        { id: 'hy4.1-flash-paid', name: 'Hy4.1 flash', credits: 'x0.03', maxInputTokens: 960000, maxOutputTokens: 64000 },
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', credits: 'x0.11', maxInputTokens: 1000000, maxOutputTokens: 128000 },
        { id: 'default-model', name: 'Auto', credits: '', maxInputTokens: 176000, maxOutputTokens: 24000 },
      ],
      agents: [{ name: 'cli', models: ['hy4.1-flash', 'hy4.1-flash-paid', 'deepseek-v4.1-flash', 'default-model'] }],
    },
  }
  const cli = {
    code: 0,
    data: {
      models: [
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', credits: 'x0.00', maxInputTokens: 1000000, maxOutputTokens: 128000 },
      ],
      agents: [{ name: 'cli', models: ['deepseek-v4.1-flash'] }],
    },
  }
  const { calls, restore } = interceptFetch(({ init }) => {
    const ua = headerOf(init, 'User-Agent')
    return Response.json(ua.startsWith('WorkBuddy/5.13.4') ? desktop : cli)
  })
  try {
    const client = new WorkBuddyUpstreamClient()
    const models = await client.fetchModels(credential('www.workbuddy.ai'))
    assert.equal(headerOf(calls[0].init, 'User-Agent'), 'WorkBuddy/5.13.4 workbuddy-ai/5.13.4 CLI/2.185.0')
    // Deduped by display name (free + cheapest paid fallback, dsh #587), router excluded.
    assert.deepEqual(models.map(m => m.id), ['hy4.1-flash', 'hy4.1-flash-paid', 'deepseek-v4.1-flash'])
    assert.equal(models[0]?.billing?.credits, 'x0.00')
    assert.equal(models[2]?.billing?.credits, 'x0.00')
  } finally { restore() }
})

test('CN enterprise custom models merge best-effort by id and never break the main roster', async () => {
  const entPayload = {
    code: 0,
    data: {
      models: [
        { id: 'custom:proj-x', name: 'Proj X', credits: 'x1.00', maxInputTokens: 200000, maxOutputTokens: 32000, supportsImages: true },
        { id: 'dup-id', name: 'Personal Row', maxInputTokens: 200000, maxOutputTokens: 32000 },
        { id: 'disabled-row', disabled: true, maxInputTokens: 200000, maxOutputTokens: 32000 },
      ],
    },
  }
  // 1) normal merge + dedupe by id
  const first = interceptFetch(({ url }) => {
    if (url.includes('/console/enterprises/e-9/config/models')) return Response.json(entPayload)
    const body = catalogBody(['dup-id'])
    ;(body.data.models[0] as any).name = 'Catalog Row'
    return Response.json(body)
  })
  try {
    const models = await new WorkBuddyUpstreamClient().fetchModels(credential('www.codebuddy.cn', true))
    assert.deepEqual(models.map(m => m.id), ['dup-id', 'custom:proj-x'])
    assert.equal(models[0]?.name, 'Catalog Row')
    assert.equal(models[1]?.supportsImages, true)
    assert.equal(headerOf(first.calls[1].init, 'X-Enterprise-Id'), 'e-9')
  } finally { first.restore() }

  // 2) failure / non-zero envelope on enterprise endpoint leaves main roster intact
  for (const failure of [() => new Response('err', { status: 500 }), () => Response.json({ code: 1234, msg: 'no' }), () => { throw new Error('net down') }]) {
    const s = interceptFetch(({ url }) => {
      if (url.includes('/console/enterprises/e-9/config/models')) return failure()
      return Response.json(catalogBody(['base']))
    })
    try {
      const models = await new WorkBuddyUpstreamClient().fetchModels(credential('www.codebuddy.cn', true))
      assert.deepEqual(models.map(m => m.id), ['base'])
    } finally { s.restore() }
  }

  // 3) global never calls the enterprise console endpoint
  const g = interceptFetch(() => Response.json({
    code: 0,
    data: {
      models: [{ id: 'g1', name: 'G1', maxInputTokens: 100, maxOutputTokens: 10 }],
      agents: [{ name: 'cli', models: ['g1'] }],
    },
  }))
  try {
    await new WorkBuddyUpstreamClient().fetchModels(credential('www.workbuddy.ai', true))
    assert.ok(g.calls.every(call => !call.url.includes('/config/models') || call.url.endsWith('/v3/config')))
    assert.ok(g.calls.every(call => !call.url.includes('/console/enterprises/e-9/')))
  } finally { g.restore() }
})

test('CN enterprise custom models still merge when /v3/config falls back to legacy', async () => {
  const { restore } = interceptFetch(({ url }) => {
    if (url.includes('/console/enterprises/e-9/config/models')) {
      return Response.json({ code: 0, data: [{ id: 'custom:fallback', name: 'Custom F', maxInputTokens: 100, maxOutputTokens: 10 }] })
    }
    if (String(url).endsWith('/v3/config')) return Response.json({ code: 403, msg: 'forbidden' })
    return Response.json(catalogBody(['legacy']))
  })
  try {
    const models = await new WorkBuddyUpstreamClient().fetchModels(credential('www.codebuddy.cn', true))
    assert.deepEqual(models.map(m => m.id), ['legacy', 'custom:fallback'])
  } finally { restore() }
})

test('dedupeByNameKeepingCheapest keeps all explicitly enabled variants and folds the rest (dsh #564)', () => {
  const rows = [
    { id: 'free', name: 'Same', billing: { credits: 'x0.00' } },
    { id: 'paid', name: 'Same', billing: { credits: 'x0.03' } },
    { id: 'other-a', name: 'Other', billing: { credits: 'x0.10' } },
    { id: 'other-b', name: 'Other', billing: { credits: 'x0.50' } },
  ] as any
  assert.deepEqual(dedupeByNameKeepingCheapest(rows).map((m: any) => m.id), ['free', 'paid', 'other-a'])
  assert.deepEqual(dedupeByNameKeepingCheapest(rows, ['paid']).map((m: any) => m.id), ['paid', 'other-a'])
  assert.deepEqual(dedupeByNameKeepingCheapest(rows, ['paid', 'free']).map((m: any) => m.id), ['free', 'paid', 'other-a'])
})

test('global catalog passes keepIds to dedupeByNameKeepingCheapest so paid twin survives', async () => {
  const desktop = {
    code: 0,
    data: {
      models: [
        { id: 'hy4.1-flash', name: 'Hy4.1 flash', credits: 'x0.00', maxInputTokens: 960000, maxOutputTokens: 64000 },
        { id: 'hy4.1-flash-paid', name: 'Hy4.1 flash', credits: 'x0.03', maxInputTokens: 960000, maxOutputTokens: 64000 },
      ],
      agents: [{ name: 'cli', models: ['hy4.1-flash', 'hy4.1-flash-paid'] }],
    },
  }
  const { restore } = interceptFetch(() => Response.json(desktop))
  try {
    const client = new WorkBuddyUpstreamClient()
    const models = await client.fetchModels(credential('www.workbuddy.ai'), { keepIds: ['hy4.1-flash-paid'] })
    assert.deepEqual(models.map(m => m.id), ['hy4.1-flash-paid'])
  } finally { restore() }
})

test('CN catalog folds same-name variants with cheapest finite paid fallback and keepIds override (dsh #588)', async () => {
  const cnBody = {
    code: 0,
    data: {
      models: [
        { id: 'hy4.1-flash', name: 'Hy4.1 flash', credits: 'x0.00', maxInputTokens: 960000, maxOutputTokens: 64000 },
        { id: 'hy4.1-flash-paid', name: 'Hy4.1 flash', credits: 'x0.03', maxInputTokens: 960000, maxOutputTokens: 64000 },
        { id: 'hy4.1-flash-vip', name: 'Hy4.1 flash', credits: 'x0.50', maxInputTokens: 960000, maxOutputTokens: 64000 },
        { id: 'unknown-a', name: 'Unknown Group', maxInputTokens: 1000, maxOutputTokens: 100 },
        { id: 'unknown-b', name: 'Unknown Group', maxInputTokens: 1000, maxOutputTokens: 100 },
      ],
      agents: [{ name: 'cli', models: ['hy4.1-flash', 'hy4.1-flash-paid', 'hy4.1-flash-vip', 'unknown-a', 'unknown-b'] }],
    },
  }
  const { restore } = interceptFetch(() => Response.json(cnBody))
  try {
    const client = new WorkBuddyUpstreamClient()
    const folded = await client.fetchModels(credential('www.codebuddy.cn'))
    assert.deepEqual(folded.map(m => m.id), ['hy4.1-flash', 'hy4.1-flash-paid', 'unknown-a'])
    const kept = await client.fetchModels(credential('www.codebuddy.cn'), { keepIds: ['hy4.1-flash-vip'] })
    assert.deepEqual(kept.map(m => m.id), ['hy4.1-flash-vip', 'unknown-a'])
  } finally { restore() }
})

const restrictedBody = JSON.stringify({
  code: 11140, msg: 'request illegal', requestId: 'r1', retry_policy: { retry: false },
  displayMsg: { en: 'Your account has been restricted due to unusual activity', zh: '账号存在异常行为，已被限制使用' },
  displayTips: { en: 'We detected unusual activity on your account.' },
})

test('11140 with restriction displayMsg classifies account_restricted; content refusal split per dsh (v2.25.0)', () => {
  assert.equal(classifyUpstreamError(403, restrictedBody), 'account_restricted')
  // \uXXXX-escaped non-ASCII must still match after JSON.parse decoding.
  const escaped = JSON.stringify({ code: 11140, msg: 'request illegal', displayMsg: { zh: '账号存在异常行为，已被限制使用' } })
  assert.equal(classifyUpstreamError(403, escaped), 'account_restricted')
  // The content-policy member of the same family: 11140 with display text but no restriction phrase (dsh: policy_reject).
  const content = JSON.stringify({ code: 11140, msg: 'request illegal', displayMsg: { zh: '您的请求包含违规内容' } })
  assert.equal(classifyUpstreamError(403, content), 'policy_reject')
  // The restriction phrase OUTSIDE a 11140 envelope must not bench an account.
  const wrongCode = JSON.stringify({ code: 500, msg: '账号存在异常行为' })
  assert.equal(classifyUpstreamError(500, wrongCode), 'server')
})

test('11140 content refusal is policy_reject; bare 11140 envelope stays client (dsh parity)', () => {
  const content = JSON.stringify({ code: 11140, msg: 'request illegal', displayMsg: { zh: '您的请求包含违规内容' } })
  assert.equal(classifyUpstreamError(403, content), 'policy_reject')
  const bare = JSON.stringify({ code: 11140, msg: 'request illegal' })
  assert.equal(classifyUpstreamError(403, bare), 'client')
})
