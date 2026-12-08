/**
 * Unit tests for the pure pricing layer. Run with `npm test` (node:test).
 */

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  FALLBACK_RATES,
  formatCny,
  isPeak,
  isStale,
  parsePricingHtml,
  readRateCache,
  resolveModelRates,
  sessionCostCny,
  writeRateCache,
} from '../src/deepseek.ts'

const fixture = readFileSync(new URL('./fixture-pricing-zh.html', import.meta.url), 'utf8')
const parsed = parsePricingHtml(fixture)
if (!parsed) throw new Error('fixture-pricing-zh.html should parse')

test('parses the official CNY price table', () => {
  assert.deepEqual(Object.keys(parsed.models).sort(), ['deepseek-flash', 'deepseek-v4-pro'])
  assert.deepEqual(parsed.models['deepseek-flash'], {
    offpeak: { hit: 0.02, miss: 1, out: 4 },
    peak: { hit: 0.04, miss: 2, out: 8 },
  })
  assert.deepEqual(parsed.models['deepseek-v4-pro'], {
    offpeak: { hit: 0.15, miss: 4.5, out: 13.5 },
    peak: { hit: 0.3, miss: 9, out: 27 },
  })
  assert.equal(parsed.weekdayOnly, true)
  assert.deepEqual(parsed.peakWindowsUtc, [
    { start: 1, end: 4 },
    { start: 6, end: 10 },
  ])
})

test('rejects a page without the price table', () => {
  assert.equal(parsePricingHtml('<html><body>nope</body></html>'), null)
  assert.equal(parsePricingHtml('<table><tr><td>hi</td></tr></table>'), null)
})

test('peak detection: UTC windows, weekdays only', () => {
  const table = parsed
  // 2026-12-07 is a Monday.
  assert.equal(isPeak(new Date('2026-12-07T02:00:00Z'), table), true)
  assert.equal(isPeak(new Date('2026-12-07T06:30:00Z'), table), true)
  assert.equal(isPeak(new Date('2026-12-07T05:00:00Z'), table), false)
  // Saturday / Sunday are always off-peak.
  assert.equal(isPeak(new Date('2026-12-12T02:00:00Z'), table), false)
  assert.equal(isPeak(new Date('2026-12-13T02:00:00Z'), table), false)
  // Configured holiday beats the weekday rule.
  assert.equal(isPeak(new Date('2026-12-07T02:00:00Z'), table, ['2026-12-07']), false)
})

test('prices a session per entry (peak vs off-peak split)', () => {
  const table = parsed
  // 1k cache-miss + 10k cache-hit + 100 output tokens, flash off-peak:
  // (1000*1 + 10000*0.02 + 100*4) / 1M = 0.0016
  const entries = [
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
  const offpeak = sessionCostCny(entries, table)
  assert.equal(offpeak.priced, true)
  assert.equal(offpeak.tokens, 11100)
  assert.ok(Math.abs(offpeak.total - 0.0016) < 1e-12)

  const peakEntry = [{ ...entries[0], timestamp: '2026-12-07T02:00:00Z' }]
  const peak = sessionCostCny(peakEntry, table)
  assert.ok(Math.abs(peak.total - 0.0032) < 1e-12)
})

test('tool results and compactions inherit the last known model', () => {
  const table = parsed
  const entries = [
    { type: 'message', timestamp: '2026-12-07T22:00:00Z', message: { role: 'assistant', model: 'deepseek-v4-pro', usage: { input: 0, cacheRead: 0, output: 0 } } },
    // subagent spend reported on a tool result
    { type: 'message', timestamp: '2026-12-07T22:01:00Z', message: { role: 'toolResult', toolName: 'Agent', usage: { input: 1000, cacheRead: 0, output: 0 } } },
    { type: 'compaction', timestamp: '2026-12-07T22:02:00Z', usage: { input: 1000, cacheRead: 0, output: 0 } },
  ]
  const cost = sessionCostCny(entries, table)
  // pro off-peak miss = ¥4.5/M → 2k tokens → 0.009
  assert.ok(Math.abs(cost.total - 0.009) < 1e-12)
})

test('unknown models are skipped, not guessed', () => {
  const table = parsed
  const entries = [
    { type: 'message', timestamp: '2026-12-07T22:00:00Z', message: { role: 'assistant', model: 'gpt-4o', usage: { input: 1000 } } },
  ]
  const cost = sessionCostCny(entries, table)
  assert.equal(cost.priced, false)
  assert.equal(cost.total, 0)
})

test('model aliases and rename heuristics resolve', () => {
  const table = parsed
  assert.equal(resolveModelRates(table, 'deepseek-flash')?.rates.offpeak.miss, 1)
  assert.equal(resolveModelRates(table, 'deepseek-v4-flash')?.rates.offpeak.miss, 1)
  assert.equal(resolveModelRates(table, 'deepseek-chat')?.rates.offpeak.miss, 1)
  assert.equal(resolveModelRates(table, 'deepseek-v4-pro')?.rates.offpeak.miss, 4.5)
  // Future renames keep working.
  assert.equal(resolveModelRates(table, 'deepseek-v5-flash')?.id, 'deepseek-flash')
  assert.equal(resolveModelRates(table, 'deepseek-v5-pro')?.id, 'deepseek-v4-pro')
  assert.equal(resolveModelRates(table, 'gpt-4o'), null)
})

test('cache survives a round trip and honours its version', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-rates-'))
  const path = join(dir, 'cache.json')
  assert.equal(readRateCache(path), null)
  writeRateCache(path, parsed)
  const back = readRateCache(path)
  assert.deepEqual(back?.models, parsed.models)
  writeFileSync(path, JSON.stringify({ version: -1, models: {} }))
  assert.equal(readRateCache(path), null)
})

test('staleness follows refreshHours', () => {
  const table = { ...parsed, fetchedAt: new Date('2026-12-01T00:00:00Z').toISOString() }
  const later = Date.parse('2026-12-02T00:00:01Z')
  assert.equal(isStale(table, 24, later), true)
  assert.equal(isStale(table, 48, later), false)
  assert.equal(isStale({ ...table, fetchedAt: 'garbage' }, 24, later), true)
})

test('fallback table is complete and formats CNY compactly', () => {
  for (const rates of Object.values(FALLBACK_RATES.models)) {
    for (const period of [rates.offpeak, rates.peak]) {
      assert.ok(period.miss > 0 && period.out > 0 && period.hit >= 0)
    }
  }
  assert.equal(formatCny(0), '¥0')
  assert.equal(formatCny(1.234), '¥1.23')
  assert.equal(formatCny(0.0123), '¥0.012')
  assert.equal(formatCny(0.00012), '¥0.0001')
  assert.equal(formatCny(0.0000009), '¥0.000001')
})
