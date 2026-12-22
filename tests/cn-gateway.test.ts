import assert from 'node:assert/strict'
import test from 'node:test'
import { CN_GATEWAY_DEFAULT, isKnownCnHost, resolveCnGateway } from '../src/cn-gateway.ts'
import { parseUpstreamResetAt } from '../src/probe.ts'

test('cn gateway: allowlisted hosts resolve over https; lookalikes are refused', () => {
  assert.equal(resolveCnGateway(undefined).ok, true)
  const blank = resolveCnGateway('   ')
  assert.equal(blank.ok && blank.base, CN_GATEWAY_DEFAULT)
  const ok = resolveCnGateway('https://wb.tencentbuddy.com/ignored/path?x=1')
  assert.equal(ok.ok && ok.base, 'https://wb.tencentbuddy.com')
  assert.equal(ok.ok && ok.overridden, true)
  assert.equal(isKnownCnHost('www.workbuddy.cn'), true)
  assert.equal(isKnownCnHost('tencentbuddy.com.evil.example'), false)
  const lookalike = resolveCnGateway('https://tencentbuddy.com.evil.example')
  assert.equal(lookalike.ok || lookalike.reason, 'unknown-host')
  const insecure = resolveCnGateway('http://copilot.tencent.com')
  assert.equal(insecure.ok || insecure.reason, 'insecure')
  const malformed = resolveCnGateway('not a url')
  assert.equal(malformed.ok || malformed.reason, 'malformed')
})

test('reset-time parser honours the stated UTC offset for both gateway spellings', () => {
  const zh = parseUpstreamResetAt('您的使用量已超出频率限制，将在 2026-09-30 02:30:30 UTC+8 重置，您也可以切换其他模型继续使用。')
  assert.equal(zh, Date.UTC(2026, 8, 29, 18, 30, 30))
  const en = parseUpstreamResetAt("usage exceeds frequency limit, but don't worry, your usage will reset at 2026-10-16 11:34:04 UTC+8, alternatively")
  assert.equal(en, Date.UTC(2026, 9, 16, 3, 34, 4))
  assert.equal(parseUpstreamResetAt('no time here'), undefined)
  // calendar overflow is rejected, not normalized
  assert.equal(parseUpstreamResetAt('将在 2026-13-40 02:30:30 UTC+8 重置'), undefined)
})
