/**
 * Custom pi footer: identical to the built-in footer, except the session cost is
 * priced in CNY from DeepSeek's official price list instead of the USD figure
 * pi derives from its model catalogue.
 *
 * Everything else (cwd/git branch/session name, token counts, cache hit rate,
 * context usage, model + thinking level on the right, other extensions' status
 * lines) is rendered the same way pi renders it, so nothing else is lost.
 */

import type { ExtensionContext, ReadonlyFooterDataProvider, Theme } from '@earendil-works/pi-coding-agent'
import type { Component, TUI } from '@earendil-works/pi-tui'

import { truncateToWidth, visibleWidth } from '@earendil-works/pi-tui'

import { type CostConfig, type RateTable, formatCny, isPeak, sessionCostCny } from './deepseek.ts'

interface Stats {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  hitRate: number | undefined
  cost: number
  priced: boolean
}

/** Compact token counts, same thresholds pi's footer uses. */
function formatTokens(count: number): string {
  if (count < 1000) return count.toString()
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`
  if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`
  return `${Math.round(count / 1_000_000)}M`
}

function cwdForFooter(cwd: string, home: string | undefined): string {
  if (!home) return cwd
  const normalizedHome = home.replace(/\/+$/, '')
  if (cwd === normalizedHome) return '~'
  return cwd.startsWith(`${normalizedHome}/`) ? `~${cwd.slice(normalizedHome.length)}` : cwd
}

function sanitizeStatus(text: string): string {
  return text
    .replace(/[\r\n\t]/g, ' ')
    .replace(/ +/g, ' ')
    .trim()
}

export interface FooterDeps {
  /** Always the context of the *current* session (sessions can be swapped). */
  getCtx: () => ExtensionContext
  footerData: ReadonlyFooterDataProvider
  tui: TUI
  theme: Theme
  /** Latest price table + config, read on every render so refreshes show up. */
  pricing: () => { table: RateTable; config: CostConfig }
}

export class CnyFooter implements Component {
  private cache: { key: string; stats: Stats } | undefined
  private deps: FooterDeps

  constructor(deps: FooterDeps) {
    this.deps = deps
  }

  /** Drop the memoized usage scan (the session or the price table changed). */
  invalidate(): void {
    this.cache = undefined
  }

  private stats(key: string): Stats {
    if (this.cache?.key === key) return this.cache.stats
    const { pricing } = this.deps
    const entries = this.deps.getCtx().sessionManager.getEntries()
    const { table, config } = pricing()

    const stats: Stats = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      hitRate: undefined,
      cost: 0,
      priced: false,
    }

    for (const entry of entries) {
      let usage: { input?: number; cacheRead?: number; cacheWrite?: number; output?: number } | undefined
      let latestPrompt = 0
      if (entry.type === 'message') {
        const message = entry.message
        if (message.role === 'assistant') {
          usage = message.usage
          latestPrompt = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)
        } else if (message.role === 'toolResult' && message.usage) {
          usage = message.usage
        }
      } else if ((entry.type === 'compaction' || entry.type === 'branch_summary' || entry.type === 'usage') && entry.usage) {
        usage = entry.usage
      }
      if (!usage) continue
      stats.input += usage.input ?? 0
      stats.output += usage.output ?? 0
      stats.cacheRead += usage.cacheRead ?? 0
      stats.cacheWrite += usage.cacheWrite ?? 0
      if (latestPrompt > 0) stats.hitRate = ((usage.cacheRead ?? 0) / latestPrompt) * 100
    }

    const total = sessionCostCny(entries, table, config.holidays)
    stats.cost = total.total
    stats.priced = total.priced

    this.cache = { key, stats }
    return stats
  }

  render(width: number): string[] {
    const { footerData, theme, pricing } = this.deps
    const ctx = this.deps.getCtx()
    const { table, config } = pricing()
    const sessionManager = ctx.sessionManager
    const key = [
      sessionManager.getSessionId(),
      sessionManager.getLeafId() ?? '-',
      sessionManager.getEntries().length,
      ctx.model?.id ?? '-',
      table.fetchedAt,
      config.holidays.join(','),
    ].join('|')
    const stats = this.stats(key)

    const contextUsage = ctx.getContextUsage()
    const contextWindow = contextUsage?.contextWindow ?? ctx.model?.contextWindow ?? 0
    const contextPercentValue = contextUsage?.percent ?? 0
    const contextPercent = contextUsage?.percent != null ? contextUsage.percent.toFixed(1) : '?'

    // Line 1: cwd, git branch, session name.
    let pwd = cwdForFooter(sessionManager.getCwd(), process.env.HOME || process.env.USERPROFILE)
    const branch = footerData.getGitBranch()
    if (branch) pwd = `${pwd} (${branch})`
    const sessionName = sessionManager.getSessionName()
    if (sessionName) pwd = `${pwd} • ${sessionName}`

    // Line 2 left: token stats, cache hit rate, CNY cost, context usage.
    const parts: string[] = []
    if (stats.input) parts.push(`↑${formatTokens(stats.input)}`)
    if (stats.output) parts.push(`↓${formatTokens(stats.output)}`)
    if (stats.cacheRead) parts.push(`R${formatTokens(stats.cacheRead)}`)
    if (stats.cacheWrite) parts.push(`W${formatTokens(stats.cacheWrite)}`)
    if ((stats.cacheRead > 0 || stats.cacheWrite > 0) && stats.hitRate !== undefined) {
      parts.push(`CH${stats.hitRate.toFixed(1)}%`)
    }
    const beforeCost = parts.join(' ')

    // The reason this extension exists: the session cost in yuan.
    const peak = isPeak(new Date(), table, config.holidays)
    const costText = `${formatCny(stats.cost)}${peak ? ' ⚡' : ''}`

    const autoIndicator = config.autoCompact ? ' (auto)' : ''
    const contextDisplay =
      contextPercent === '?' ? `?/${formatTokens(contextWindow)}${autoIndicator}` : `${contextPercent}%/${formatTokens(contextWindow)}${autoIndicator}`
    const contextColor = contextPercentValue > 90 ? 'error' : contextPercentValue > 70 ? 'warning' : undefined
    const contextText = contextColor ? theme.fg(contextColor, contextDisplay) : contextDisplay

    const head = beforeCost ? theme.fg('dim', `${beforeCost} `) : ''
    const costColored = stats.priced ? theme.fg('success', costText) : theme.fg('dim', costText)

    let statsLeft = `${head}${costColored} ${contextText}`
    let statsLeftWidth = visibleWidth(statsLeft)
    if (statsLeftWidth > width) {
      statsLeft = truncateToWidth(statsLeft, width, '...')
      statsLeftWidth = visibleWidth(statsLeft)
    }

    // Line 2 right: model id, thinking level, provider when it disambiguates.
    let right = ctx.model?.id || 'no-model'
    if (ctx.model?.reasoning) {
      const level = ctx.thinkingLevel || 'off'
      right = level === 'off' ? `${right} • thinking off` : `${right} • ${level}`
    }
    if (footerData.getAvailableProviderCount() > 1 && ctx.model) {
      const withProvider = `(${ctx.model.provider}) ${right}`
      const minPadding = 2
      if (statsLeftWidth + minPadding + visibleWidth(withProvider) <= width) right = withProvider
    }

    const minPadding = 2
    const rightWidth = visibleWidth(right)
    let statsLine: string
    if (statsLeftWidth + minPadding + rightWidth <= width) {
      statsLine = statsLeft + ' '.repeat(Math.max(0, width - statsLeftWidth - rightWidth)) + theme.fg('dim', right)
    } else {
      const available = width - statsLeftWidth - minPadding
      if (available > 0) {
        const truncated = truncateToWidth(right, available, '')
        statsLine = statsLeft + ' '.repeat(Math.max(0, width - statsLeftWidth - visibleWidth(truncated))) + theme.fg('dim', truncated)
      } else {
        statsLine = statsLeft
      }
    }

    const lines = [truncateToWidth(theme.fg('dim', pwd), width, theme.fg('dim', '...')), statsLine]

    // Line 3: other extensions' status lines (we no longer contribute one).
    const statuses = footerData.getExtensionStatuses()
    if (statuses.size > 0) {
      const text = Array.from(statuses.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, value]) => sanitizeStatus(value))
        .join(' ')
      lines.push(truncateToWidth(text, width, theme.fg('dim', '...')))
    }
    return lines
  }
}
