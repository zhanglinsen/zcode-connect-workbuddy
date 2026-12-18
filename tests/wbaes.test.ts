import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { helperCandidates } from '../src/wbaes.ts'

interface FakeTree {
  files: Record<string, string>
  dirs: Record<string, string[]>
}

function probe(tree: FakeTree) {
  return {
    exists: (p: string) => Object.prototype.hasOwnProperty.call(tree.files, p),
    readFile: (p: string) => tree.files[p],
    readDir: (p: string) => tree.dirs[p] ?? [],
  }
}

test('env override is always first and never dropped', () => {
  const out = helperCandidates({
    platform: 'linux',
    env: { WORKBUDDY_ELECTRON_PATH: '/opt/custom/WorkBuddy' },
  })
  assert.equal(out[0], '/opt/custom/WorkBuddy')
})

test('macOS discovers the real binary from a bundle Info.plist (not the app name)', () => {
  const bundle = '/Applications/WorkBuddy.app'
  const real = `${bundle}/Contents/MacOS/Electron`
  const tree: FakeTree = {
    files: {
      [`${bundle}/Contents/Info.plist`]: '<plist><dict>'
        + '<key>CFBundleIdentifier</key><string>com.tencent.workbuddy.mac</string>'
        + '<key>CFBundleExecutable</key><string>Electron</string>'
        + '</dict></plist>',
      [real]: 'x',
    },
    dirs: {},
  }
  const out = helperCandidates({ platform: 'darwin', home: '/Users/u', env: {}, ...probe(tree) })
  assert.ok(out.includes(real), `expected ${real} in ${JSON.stringify(out)}`)
})

test('macOS skips a bundle whose CFBundleIdentifier is not WorkBuddy', () => {
  const bundle = '/Applications/WorkBuddy.app'
  const tree: FakeTree = {
    files: {
      [`${bundle}/Contents/Info.plist`]: '<plist><dict>'
        + '<key>CFBundleIdentifier</key><string>com.example.other</string>'
        + '<key>CFBundleExecutable</key><string>Electron</string>'
        + '</dict></plist>',
      [`${bundle}/Contents/MacOS/Electron`]: 'x',
    },
    dirs: {},
  }
  const out = helperCandidates({ platform: 'darwin', home: '/Users/u', env: {}, ...probe(tree) })
  assert.deepEqual(out, [])
})

test('Windows 5.12.x stub resolves to the real versioned Electron build', () => {
  const root = 'C:\\Users\\u\\AppData\\Local\\Programs\\WorkBuddy'
  const real = `${root}\\versions\\5.12.3\\WorkBuddy-app.exe`
  const tree: FakeTree = {
    files: {
      [`${root}\\WorkBuddy.exe`]: 'stub',
      [`${root}\\activation.record`]: 'WB-ACTIVATION-1\n3\nhealthy\n5.12.3\n-\n0\n',
      [real]: 'real',
    },
    dirs: {},
  }
  const out = helperCandidates({
    platform: 'win32',
    home: 'C:\\Users\\u',
    env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
    ...probe(tree),
  })
  assert.ok(out.includes(real), `expected ${real} in ${JSON.stringify(out)}`)
  assert.ok(!out.includes(`${root}\\WorkBuddy.exe`), 'stub must be replaced by the real build')
})

test('Windows layout JSON resolves a stub when activation.record is absent', () => {
  const root = 'C:\\Users\\u\\AppData\\Local\\Programs\\WorkBuddy'
  const real = `${root}\\versions\\5.12.20\\WorkBuddy-app.exe`
  const tree: FakeTree = {
    files: {
      [`${root}\\WorkBuddy.exe`]: 'stub',
      [`${root}\\versions\\5.12.20\\.versioned-layout-complete.json`]: JSON.stringify({
        version: '5.12.20',
        executable: 'C:\\Program Files\\WorkBuddy\\WorkBuddy-app.exe',
      }),
      [real]: 'real',
    },
    dirs: { [`${root}\\versions`]: ['.5.12.3.stub', '5.12.20'] },
  }
  const out = helperCandidates({
    platform: 'win32',
    home: 'C:\\Users\\u',
    env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
    ...probe(tree),
  })
  assert.ok(out.includes(real), `expected ${real} in ${JSON.stringify(out)}`)
})

test('wbaes awaits the promises flavor of access (the callback flavor breaks helper discovery)', async () => {
  // v2.4.0 真实事故：access 从 node:fs（回调版）导入后被 await，同步抛
  // ERR_INVALID_ARG_TYPE，protectorKeyFor 静默跳过所有候选、解封永远失败。
  // 源码级守卫：access 不允许再从回调版模块导入。
  const source = await readFile(new URL('../src/wbaes.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /import \{[^}]*\baccess\b[^}]*\bfrom 'node:fs'/u)
  assert.match(source, /\baccess\b[^]*?from 'node:fs\/promises'/u)
})
