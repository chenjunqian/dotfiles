/**
 * Live check: fetch the official DeepSeek pricing page, parse it, and print the
 * table plus the cost of a small sample usage. Useful after any docs redesign.
 *
 *   node scripts/check-rates.mjs
 */

import { fetchRateTable, formatCny, sessionCostCny } from '../src/deepseek.ts'

const table = await fetchRateTable()
console.log(`source:     ${table.source}`)
console.log(`fetched at: ${table.fetchedAt}`)
console.log(`peak (UTC): ${table.peakWindowsUtc.map((w) => `${w.start}-${w.end}`).join(', ')}`)
console.log(`weekday only: ${table.weekdayOnly}`)
for (const [id, rates] of Object.entries(table.models)) {
  console.log(`${id}:`)
  console.log(`  off-peak  hit ¥${rates.offpeak.hit}  miss ¥${rates.offpeak.miss}  out ¥${rates.offpeak.out}  (per 1M tokens)`)
  console.log(`  peak      hit ¥${rates.peak.hit}  miss ¥${rates.peak.miss}  out ¥${rates.peak.out}  (per 1M tokens)`)
}

const sample = [
  {
    type: 'message',
    timestamp: new Date().toISOString(),
    message: { role: 'assistant', model: 'deepseek-flash', usage: { input: 20_000, cacheRead: 200_000, output: 4_000 } },
  },
]
const { total, tokens, priced } = sessionCostCny(sample, table)
console.log(`\nsample: ${tokens.toLocaleString('en-US')} tokens → ${priced ? formatCny(total) : 'unpriced'}`)
