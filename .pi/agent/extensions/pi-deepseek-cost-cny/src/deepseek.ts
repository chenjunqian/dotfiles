/**
 * DeepSeek CNY pricing: fetch the official price table, parse it, cache it,
 * and price session usage against it.
 *
 * Deliberately free of pi imports and of relative imports, so the whole thing
 * is plain Node and can be unit-tested without the host (`test/pricing.test.mjs`).
 *
 * Money is in CNY per 1M tokens, exactly as printed on the official page
 * https://api-docs.deepseek.com/zh-cn/quick_start/pricing (peak prices are
 * listed explicitly there — they are not derived by a multiplier here).
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** CNY per 1M tokens for one billing period. */
export interface PeriodRate {
  /** cache hit (缓存命中) input */
  hit: number
  /** cache miss (缓存未命中) input */
  miss: number
  /** output */
  out: number
}

export interface ModelRates {
  offpeak: PeriodRate
  peak: PeriodRate
}

/** Peak window in UTC hours, half-open [start, end). */
export interface PeakWindow {
  start: number
  end: number
}

export interface RateTable {
  models: Record<string, ModelRates>
  peakWindowsUtc: PeakWindow[]
  /** Official rule is "Monday–Friday (excluding Chinese public holidays)". */
  weekdayOnly: boolean
  /** ISO timestamp of when this table was retrieved from the docs. */
  fetchedAt: string
  source: string
}

/** Cache file schema version; bump when the shape changes. */
export const CACHE_VERSION = 2
export const PRICING_URL = 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing'

/**
 * Last-resort table, used only before the first successful fetch and when both
 * the network and the cache file are unavailable. Kept in sync with the docs
 * as of 2026-11 (deepseek-flash / deepseek-v4-pro, off-peak; peak = 2×).
 */
const fallback = (): RateTable => ({
  models: {
    'deepseek-flash': {
      offpeak: { hit: 0.02, miss: 1, out: 4 },
      peak: { hit: 0.04, miss: 2, out: 8 },
    },
    'deepseek-v4-pro': {
      offpeak: { hit: 0.15, miss: 4.5, out: 13.5 },
      peak: { hit: 0.3, miss: 9, out: 27 },
    },
  },
  peakWindowsUtc: [
    { start: 1, end: 4 },
    { start: 6, end: 10 },
  ],
  weekdayOnly: true,
  fetchedAt: '2026-11-01T00:00:00.000Z',
  source: 'built-in fallback',
})

export const FALLBACK_RATES: RateTable = fallback()

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface CostConfig {
  /** Extra off-peak dates (UTC/Beijing calendar dates, `YYYY-MM-DD`). */
  holidays: string[]
  /** Hours between automatic price refreshes. */
  refreshHours: number
  /** Mirror of `compaction.enabled`, used for the footer's "(auto)" marker. */
  autoCompact: boolean
}

const DEFAULT_CONFIG: CostConfig = { holidays: [], refreshHours: 24, autoCompact: true }

export const CONFIG_KEY = 'deepseekCostCny'

/** Merge `deepseekCostCny` from several settings files (later files win). */
export function loadConfig(settingsPaths: readonly string[]): CostConfig {
  let merged: Record<string, unknown> = {}
  let autoCompact = DEFAULT_CONFIG.autoCompact
  for (const path of settingsPaths) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
      const section = parsed?.[CONFIG_KEY]
      if (section && typeof section === 'object') {
        merged = { ...merged, ...(section as Record<string, unknown>) }
      }
      const compaction = parsed?.compaction
      if (compaction && typeof compaction === 'object' && 'enabled' in compaction) {
        autoCompact = (compaction as { enabled?: unknown }).enabled !== false
      }
    } catch {
      // Missing or unparsable settings file: skip it.
    }
  }
  const holidays = Array.isArray(merged.holidays)
    ? merged.holidays.filter((d): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d))
    : DEFAULT_CONFIG.holidays
  const refreshHours =
    typeof merged.refreshHours === 'number' && Number.isFinite(merged.refreshHours) && merged.refreshHours > 0
      ? merged.refreshHours
      : DEFAULT_CONFIG.refreshHours
  return { holidays, refreshHours, autoCompact }
}

// ---------------------------------------------------------------------------
// HTML parsing
// ---------------------------------------------------------------------------

function stripTags(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}

function cellsOf(rowHtml: string): string[] {
  return [...rowHtml.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) => stripTags(m[1] ?? ''))
}

function numbersIn(cells: readonly string[]): number[] {
  const out: number[] = []
  for (const cell of cells) {
    const m = /(\d+(?:\.\d+)?)\s*元/.exec(cell)
    if (m) out.push(Number(m[1]))
  }
  return out
}

/** Beijing-time peak windows from the footnote, converted to UTC hours. */
function parsePeakWindows(text: string): PeakWindow[] | null {
  const m = /(\d{1,2}):00\s*[-–—]\s*(\d{1,2}):00\s*[、,，]\s*(\d{1,2}):00\s*[-–—]\s*(\d{1,2}):00/.exec(text)
  if (!m) return null
  const toUtc = (h: string): number => ((Number(h) - 8 + 24) % 24) | 0
  return [
    { start: toUtc(m[1]!), end: toUtc(m[2]!) },
    { start: toUtc(m[3]!), end: toUtc(m[4]!) },
  ].filter((w) => w.start !== w.end)
}

/**
 * Parse the model pricing table out of the zh-CN pricing page.
 * Returns null when the page no longer looks like what we expect, so callers
 * can keep the previously cached table instead of showing wrong numbers.
 */
export function parsePricingHtml(html: string): RateTable | null {
  const tables = [...html.matchAll(/<table\b[\s\S]*?<\/table>/gi)].map((m) => m[0])
  const tableHtml = tables.find((t) => t.includes('缓存未命中'))
  if (!tableHtml) return null

  const rows = [...tableHtml.matchAll(/<tr\b[\s\S]*?<\/tr>/gi)].map((m) => m[0])
  const modelRow = rows.map(cellsOf).find((cells) => cells.filter((c) => /^deepseek[-a-z0-9.]+/i.test(c)).length >= 1)
  const modelIds = (modelRow ?? [])
    .map((c) => /^(deepseek[-a-z0-9.]+)/i.exec(c)?.[1]?.toLowerCase())
    .filter((c): c is string => Boolean(c))
  if (modelIds.length === 0) return null

  const models: Record<string, ModelRates> = {}
  for (const id of modelIds) {
    models[id] = { offpeak: { hit: NaN, miss: NaN, out: NaN }, peak: { hit: NaN, miss: NaN, out: NaN } }
  }

  // The label cells of a peak/off-peak pair are vertically merged (rowspan),
  // so each row only carries its own period; the metric label comes from the
  // first row of the group and is remembered here.
  let metric: 'hit' | 'miss' | 'out' | null = null
  for (const row of rows) {
    const cells = cellsOf(row)
    const text = cells.join(' ')
    const detected = text.includes('缓存未命中')
      ? 'miss'
      : text.includes('缓存命中')
        ? 'hit'
        : text.includes('输出')
          ? 'out'
          : null
    if (detected) metric = detected
    const kind = detected ?? metric
    const period = text.includes('高峰时段') ? 'peak' : text.includes('空闲时段') ? 'offpeak' : null
    if (!kind || !period) continue
    const numbers = numbersIn(cells)
    if (numbers.length < modelIds.length) continue
    modelIds.forEach((id, i) => {
      const rate: PeriodRate = models[id]![period]
      rate[kind] = numbers[i]!
    })
  }

  // Every model needs all six official numbers, else the parse is untrustworthy.
  for (const [id, rates] of Object.entries(models)) {
    const values = [rates.offpeak, rates.peak].flatMap((r) => [r.hit, r.miss, r.out])
    if (values.some((v) => !Number.isFinite(v) || v < 0)) delete models[id]
  }
  if (Object.keys(models).length === 0) return null

  const text = stripTags(html)
  return {
    models,
    peakWindowsUtc: parsePeakWindows(text) ?? FALLBACK_RATES.peakWindowsUtc,
    weekdayOnly: /周一至周五/.test(text),
    fetchedAt: new Date().toISOString(),
    source: PRICING_URL,
  }
}

// ---------------------------------------------------------------------------
// Fetch + cache
// ---------------------------------------------------------------------------

/** Fetch and parse the official page. Throws on network/parse failure. */
export async function fetchRateTable(timeoutMs = 8000): Promise<RateTable> {
  const res = await fetch(PRICING_URL, {
    headers: { 'user-agent': 'pi-deepseek-cost-cny (+https://pi.dev)' },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`pricing page returned ${res.status}`)
  const table = parsePricingHtml(await res.text())
  if (!table) throw new Error('pricing page layout changed; keeping cached rates')
  return table
}

export function readRateCache(path: string): RateTable | null {
  try {
    const data = JSON.parse(readFileSync(path, 'utf8')) as RateTable & { version?: number }
    if (data.version !== CACHE_VERSION) return null
    if (!data.models || typeof data.models !== 'object') return null
    if (!Array.isArray(data.peakWindowsUtc) || data.peakWindowsUtc.length === 0) return null
    return data
  } catch {
    return null
  }
}

export function writeRateCache(path: string, table: RateTable): void {
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify({ version: CACHE_VERSION, ...table }, null, 2) + '\n')
  } catch {
    // Cache is an optimization only.
  }
}

export function isStale(table: RateTable, maxAgeHours: number, now = Date.now()): boolean {
  const at = Date.parse(table.fetchedAt)
  if (!Number.isFinite(at)) return true
  return now - at > maxAgeHours * 3_600_000
}

/** ISO date (`YYYY-MM-DD`) of a UTC instant. */
function isoDateUtc(date: Date): string {
  return date.toISOString().slice(0, 10)
}

/**
 * True when this instant is billed at peak rates.
 *
 * Official rule: Beijing time Mon–Fri, 09:00–12:00 and 14:00–18:00, excluding
 * Chinese public holidays (all other times, incl. weekends/holidays, off-peak).
 * Windows are stored in UTC; within them the Beijing and UTC calendar dates are
 * the same, so weekday and holiday checks use the UTC date.
 */
export function isPeak(instant: Date, table: RateTable, holidays: readonly string[] = []): boolean {
  const hour = instant.getUTCHours()
  const window = table.peakWindowsUtc.find((w) => (w.start < w.end ? hour >= w.start && hour < w.end : hour >= w.start || hour < w.end))
  if (!window) return false
  if (table.weekdayOnly) {
    const day = instant.getUTCDay()
    if (day === 0 || day === 6) return false
  }
  return !holidays.includes(isoDateUtc(instant))
}

// ---------------------------------------------------------------------------
// Model lookup
// ---------------------------------------------------------------------------

/** Legacy model ids that DeepSeek still accepts but bills as another model. */
const ALIASES: Record<string, string> = {
  'deepseek-v4-flash': 'deepseek-flash',
  'deepseek-v4-flash-vision-exp': 'deepseek-flash',
  'deepseek-chat': 'deepseek-flash',
  'deepseek-reasoner': 'deepseek-flash',
}

/** Find the rate entry for a persisted model id. */
export function resolveModelRates(table: RateTable, modelId: string | undefined): { id: string; rates: ModelRates } | null {
  if (!modelId) return null
  const id = modelId.toLowerCase()
  const direct = table.models[id] ?? table.models[ALIASES[id] ?? '']
  if (direct) return { id, rates: direct }
  // Heuristic: survives renames such as deepseek-flash → deepseek-v5-flash.
  for (const hint of ['flash', 'pro']) {
    if (!id.includes(hint)) continue
    const match = Object.keys(table.models).find((key) => key.includes(hint))
    if (match) return { id: match, rates: table.models[match]! }
  }
  return null
}

// ---------------------------------------------------------------------------
// Session usage → CNY
// ---------------------------------------------------------------------------

interface UsageLike {
  input?: number
  cacheRead?: number
  cacheWrite?: number
  output?: number
}

/** Structural subset of pi's persisted session entries that we read. */
export interface SessionEntryLike {
  type: string
  timestamp?: string
  /** Model attribution for `usage` entries. */
  model?: string
  usage?: UsageLike
  message?: {
    role?: string
    model?: string
    toolName?: string
    usage?: UsageLike
  }
}

export interface SessionCost {
  /** Total CNY across every priced entry. */
  total: number
  /** Total tokens across every priced entry. */
  tokens: number
  /** True when at least one entry matched a rate row. */
  priced: boolean
}

/**
 * Sum the cost of every persisted entry. Pricing is per entry: peak/off-peak is
 * decided by the entry's own timestamp, so mixed sessions split exactly.
 * Entries whose model has no rate row are skipped (they also cannot be priced
 * safely), and `priced` tells the caller whether anything was counted.
 */
export function sessionCostCny(
  entries: readonly SessionEntryLike[],
  table: RateTable,
  holidays: readonly string[] = [],
): SessionCost {
  let total = 0
  let tokens = 0
  let priced = false
  let lastModelId: string | undefined

  for (const entry of entries) {
    let usage: UsageLike | undefined
    let modelId: string | undefined

    if (entry.type === 'message') {
      const message = entry.message
      if (!message) continue
      if (message.role !== 'assistant' && message.role !== 'toolResult') continue
      usage = message.usage
      // Assistant messages name their model; tool results (incl. subagent
      // spend) and compactions inherit the last known one.
      if (message.role === 'assistant' && message.model) modelId = message.model
    } else if (entry.type === 'compaction' || entry.type === 'branch_summary' || entry.type === 'usage') {
      usage = entry.usage
      // `usage` entries (cache warming, extension-reported spend) name their own model.
      if (entry.type === 'usage') modelId = entry.model
    }
    if (!usage) continue

    if (modelId) lastModelId = modelId
    const resolved = resolveModelRates(table, modelId ?? lastModelId)
    if (!resolved) continue

    const miss = (usage.input ?? 0) + (usage.cacheWrite ?? 0)
    const hit = usage.cacheRead ?? 0
    const out = usage.output ?? 0
    if (miss + hit + out === 0) continue

    const rate = isPeak(new Date(entry.timestamp ?? Date.now()), table, holidays)
      ? resolved.rates.peak
      : resolved.rates.offpeak
    total += (miss * rate.miss + hit * rate.hit + out * rate.out) / 1_000_000
    tokens += miss + hit + out
    priced = true
  }

  return { total, tokens, priced }
}

/** Compact CNY rendering: more decimals the smaller the amount. */
export function formatCny(n: number): string {
  if (!Number.isFinite(n) || n === 0) return '¥0'
  if (n >= 1) return `¥${n.toFixed(2)}`
  if (n >= 0.01) return `¥${n.toFixed(3)}`
  if (n >= 0.0001) return `¥${n.toFixed(4)}`
  return `¥${n.toFixed(6)}`
}
