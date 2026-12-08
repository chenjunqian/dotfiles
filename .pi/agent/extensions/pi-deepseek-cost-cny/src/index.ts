/**
 * DeepSeek cost footer for pi — replaces the built-in footer with the same
 * footer, but priced in CNY from DeepSeek's official price list.
 *
 * Behaviour:
 *  - DeepSeek (native `deepseek` provider) active → the built-in footer is
 *    replaced by `CnyFooter`, which shows `¥0.0123` where pi would show
 *    `$0.001`. Everything else in the footer stays the same.
 *  - Any other model → the built-in footer is restored untouched (USD figure
 *    and all), so nothing changes outside DeepSeek.
 *  - The price table is fetched from the official docs at most once every
 *    `deepseekCostCny.refreshHours` (default 24h), cached on disk, and reused
 *    when a refresh fails.
 *
 * Settings (`~/.pi/agent/settings.json`, project `.pi/settings.json` overrides):
 *
 *   {
 *     "deepseekCostCny": {
 *       "refreshHours": 24,
 *       "holidays": ["2026-10-01"]
 *     }
 *   }
 */

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'

import { CONFIG_DIR_NAME, getAgentDir } from '@earendil-works/pi-coding-agent'
import { join } from 'node:path'

import {
  type CostConfig,
  type RateTable,
  FALLBACK_RATES,
  fetchRateTable,
  isStale,
  loadConfig,
  readRateCache,
  writeRateCache,
} from './deepseek.ts'
import { CnyFooter } from './footer.ts'

/** Footer refresh interval; also drives the daily price check. */
const TICK_MS = 60_000

const cachePath = (): string => join(getAgentDir(), 'deepseek-cost-rates.json')

const settingsPaths = (ctx: ExtensionContext): string[] => [
  join(getAgentDir(), 'settings.json'),
  join(ctx.cwd, CONFIG_DIR_NAME, 'settings.json'),
]

// Module-level state shared with the footer component.
let table: RateTable = readRateCache(cachePath()) ?? FALLBACK_RATES
let config: CostConfig = { holidays: [], refreshHours: 24, autoCompact: true }
let refreshing = false
let timer: ReturnType<typeof setInterval> | undefined
let currentCtx: ExtensionContext | undefined
let footer: CnyFooter | undefined
let currentTui: { requestRender?: () => void } | undefined
let installed = false

/** Only the native DeepSeek provider is billed by DeepSeek itself. */
function isDeepSeekModel(ctx: ExtensionContext): boolean {
  return ctx.model?.provider === 'deepseek'
}

function pricing(): { table: RateTable; config: CostConfig } {
  return { table, config }
}

/** Swap the footer in (DeepSeek) or restore pi's built-in footer (anything else). */
function syncFooter(ctx: ExtensionContext): void {
  currentCtx = ctx
  if (ctx.mode !== 'tui') return
  if (isDeepSeekModel(ctx)) {
    if (installed) {
      footer?.invalidate()
      return
    }
    ctx.ui.setFooter((tui, theme, footerData) => {
      footer = new CnyFooter({
        getCtx: () => currentCtx ?? ctx,
        tui,
        theme,
        footerData,
        pricing,
      })
      currentTui = tui
      installed = true
      return {
        render: (width: number) => footer!.render(width),
        invalidate: () => footer?.invalidate(),
        dispose: () => {
          installed = false
          footer = undefined
          currentTui = undefined
        },
      }
    })
    return
  }
  if (installed) {
    ctx.ui.setFooter(undefined)
    installed = false
    footer = undefined
    currentTui = undefined
  }
}

/** Repaint after the session, the model, or the price table changed. */
function repaint(ctx: ExtensionContext): void {
  syncFooter(ctx)
  if (!footer) return
  footer.invalidate()
  // Ask the TUI for a frame so a fresh cost shows immediately.
  currentTui?.requestRender?.()
}

/** Refresh the price table when the cache is older than `refreshHours`. */
async function refreshIfStale(ctx: ExtensionContext, force = false): Promise<void> {
  if (refreshing || !isDeepSeekModel(ctx)) return
  config = loadConfig(settingsPaths(ctx))
  if (!force && !isStale(table, config.refreshHours)) return
  refreshing = true
  try {
    table = await fetchRateTable()
    writeRateCache(cachePath(), table)
    repaint(ctx)
  } catch {
    // Network down or page changed: keep the cached/fallback table.
  } finally {
    refreshing = false
  }
}

function startTimer(ctx: ExtensionContext): void {
  stopTimer()
  if (ctx.mode !== 'tui') return
  timer = setInterval(() => {
    config = loadConfig(settingsPaths(ctx))
    repaint(ctx)
    void refreshIfStale(ctx)
  }, TICK_MS)
}

function stopTimer(): void {
  if (timer) {
    clearInterval(timer)
    timer = undefined
  }
}

function describeRates(): string {
  const rows = Object.entries(table.models).map(([id, rates]) => {
    const line = (label: string, r: typeof rates.offpeak) => `${label} hit ¥${r.hit} / miss ¥${r.miss} / out ¥${r.out}`
    return `${id}: ${line('off-peak', rates.offpeak)} | ${line('peak', rates.peak)} (per 1M tokens)`
  })
  const fresh = new Date(table.fetchedAt).toISOString().replace('T', ' ').slice(0, 16)
  return [`Rates: ${table.source}`, `Fetched: ${fresh} UTC`, ...rows].join('\n')
}

export default function (pi: ExtensionAPI) {
  pi.on('session_start', (_event, ctx) => {
    config = loadConfig(settingsPaths(ctx))
    syncFooter(ctx)
    startTimer(ctx)
    // Never block startup on the network: refresh in the background.
    void refreshIfStale(ctx)
  })

  pi.on('session_shutdown', (_event, ctx) => {
    stopTimer()
    if (installed && ctx.mode === 'tui') {
      ctx.ui.setFooter(undefined)
      installed = false
      footer = undefined
      currentTui = undefined
    }
  })

  pi.on('model_select', (_event, ctx) => {
    repaint(ctx)
    void refreshIfStale(ctx)
  })

  pi.on('turn_end', (_event, ctx) => {
    repaint(ctx)
  })

  pi.on('agent_settled', (_event, ctx) => {
    repaint(ctx)
  })

  pi.registerCommand('ds-rates', {
    description: 'Show the DeepSeek CNY price table in use (pass "refresh" to re-fetch)',
    handler: async (args, ctx) => {
      if (args.trim() === 'refresh') {
        await refreshIfStale(ctx, true)
      }
      ctx.ui.notify(describeRates(), 'info')
    },
  })
}
