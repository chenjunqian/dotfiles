/**
 * Renders the custom footer against a fake session and checks that the cost is
 * CNY (no `$`) while the rest of pi's footer layout is preserved.
 *
 * Requires `@earendil-works/pi-tui` to be resolvable (it is inside pi). When it
 * is not, the test is skipped so `npm test` still passes on a bare checkout.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { parsePricingHtml } from '../src/deepseek.ts'

let CnyFooter
try {
  ;({ CnyFooter } = await import('../src/footer.ts'))
} catch {
  CnyFooter = undefined
}

const skip = CnyFooter ? false : 'pi-tui not resolvable in this environment'

const table = parsePricingHtml(readFileSync(new URL('./fixture-pricing-zh.html', import.meta.url), 'utf8'))

const plainTheme = {
  fg: (_color, text) => text,
  bold: (text) => text,
}

function makeCtx(entries, model = 'deepseek-flash') {
  return {
    model: { id: model, provider: 'deepseek', contextWindow: 1_000_000, reasoning: true },
    thinkingLevel: 'high',
    getContextUsage: () => ({ percent: 8.1, contextWindow: 1_000_000 }),
    sessionManager: {
      getEntries: () => entries,
      getSessionId: () => 'sess-1',
      getLeafId: () => 'leaf-1',
      getSessionName: () => 'Install plugin',
      getCwd: () => `${process.env.HOME}/Develop`,
    },
  }
}

const footerData = {
  getGitBranch: () => 'main',
  getExtensionStatuses: () => new Map(),
  getAvailableProviderCount: () => 2,
}

const offpeakEntries = [
  {
    type: 'message',
    timestamp: '2026-12-07T22:00:00Z',
    message: {
      role: 'assistant',
      model: 'deepseek-flash',
      usage: { input: 1000, cacheRead: 10000, cacheWrite: 0, output: 100 },
    },
  },
]

test('footer shows the CNY cost instead of the USD one', { skip }, () => {
  const footer = new CnyFooter({
    getCtx: () => makeCtx(offpeakEntries),
    footerData,
    tui: { requestRender() {} },
    theme: plainTheme,
    pricing: () => ({ table, config: { holidays: [], refreshHours: 24, autoCompact: true } }),
  })
  const lines = footer.render(120)
  assert.equal(lines.length, 2)
  assert.match(lines[0], /~\/Develop \(main\) • Install plugin/)
  // Same token stats as pi prints, then the yuan figure, then context usage.
  assert.match(lines[1], /↑1\.0k ↓100 R10k CH90\.9% ¥0\.0016 8\.1%\/1\.0M \(auto\)/)
  assert.doesNotMatch(lines[1], /\$/)
  assert.match(lines[1], /deepseek-flash • high$/)
})

test('footer falls back to a dim ¥0 when nothing is priced', { skip }, () => {
  const footer = new CnyFooter({
    getCtx: () => makeCtx([], 'deepseek-flash'),
    footerData,
    tui: { requestRender() {} },
    theme: plainTheme,
    pricing: () => ({ table, config: { holidays: [], refreshHours: 24, autoCompact: true } }),
  })
  assert.match(footer.render(120)[1], /¥0 /)
})

test('peak marker appears inside a peak window', { skip }, () => {
  // Monday 02:00 UTC is a peak window.
  const entries = [{ ...offpeakEntries[0], timestamp: '2026-12-07T02:00:00Z' }]
  const footer = new CnyFooter({
    getCtx: () => makeCtx(entries),
    footerData,
    tui: { requestRender() {} },
    theme: plainTheme,
    pricing: () => ({ table, config: { holidays: [], refreshHours: 24, autoCompact: true } }),
  })
  assert.match(footer.render(120)[1], /¥0\.0032/)
})

test('repeats other extensions status lines', { skip }, () => {
  const footer = new CnyFooter({
    getCtx: () => makeCtx(offpeakEntries),
    footerData: { ...footerData, getExtensionStatuses: () => new Map([['b', 'beta'], ['a', 'alpha\nline2']]) },
    tui: { requestRender() {} },
    theme: plainTheme,
    pricing: () => ({ table, config: { holidays: [], refreshHours: 24, autoCompact: true } }),
  })
  const lines = footer.render(120)
  assert.equal(lines.length, 3)
  assert.equal(lines[2], 'alpha line2 beta')
})
